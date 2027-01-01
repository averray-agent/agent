import { randomUUID } from "node:crypto";

import { signTokenFromConfig } from "../../auth/jwt.js";
import { listAllKnownCapabilities } from "../../auth/capabilities.js";
import {
  applyRevocation,
  buildCapabilityGrant,
  canonicalGrantSubjectKey,
  GRANT_STATUS,
  grantSubjectsMatch
} from "../../core/capability-grants.js";
import {
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  ValidationError
} from "../../core/errors.js";
import {
  assertOwnerSession,
  assertRequestedSubjectMatchesSession,
  hashServiceTokenSecret,
  isOwnerIssuedGrant,
  isOwnerIssuedGrantActive,
  loadOwnerServiceTokenConfig,
  normalizeOwnerServiceTokenCapabilities,
  normalizeOwnerServiceTokenLabel,
  normalizeOwnerServiceTokenTtlSeconds,
  ownerServiceTokenAuditPayload,
  projectOwnerServiceToken
} from "../../core/owner-service-tokens.js";

export function createOwnerServiceTokenRoutes({
  authConfig,
  authMiddleware,
  enforceLimit,
  eventBus,
  ownerServiceTokenConfig = loadOwnerServiceTokenConfig(),
  rateLimitConfig,
  readJsonBody,
  respond,
  signTokenFromConfigImpl = signTokenFromConfig,
  stateStore
}) {
  async function requireOwnerSession(request, url) {
    const auth = await authMiddleware(request, url);
    if (auth?.claims?.serviceToken === true || auth?.claims?.tokenKind === "service") {
      throw new AuthorizationError(
        "Service tokens cannot issue, rotate, list, or revoke worker tokens.",
        "service_token_cannot_manage_tokens"
      );
    }
    const sessionSubject = assertOwnerSession(auth);
    return { auth, sessionSubject };
  }

  async function listOwnerGrants(sessionSubject) {
    const pageSize = 200;
    const grants = [];
    for (let offset = 0; offset < 10_000; offset += pageSize) {
      const page = (await stateStore.listCapabilityGrants?.({
        subject: sessionSubject,
        limit: pageSize,
        offset
      })) ?? [];
      grants.push(...page);
      if (page.length < pageSize) break;
    }
    return grants.filter((grant) => isOwnerIssuedGrant(grant) && grantSubjectsMatch(grant.subject, sessionSubject));
  }

  async function withWalletLock(sessionSubject, operation) {
    const lockId = `owner-service-tokens:${canonicalGrantSubjectKey(sessionSubject)}`;
    const owner = randomUUID();
    if (typeof stateStore.acquireClaimLock === "function") {
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (await stateStore.acquireClaimLock(lockId, owner, 10)) {
          try {
            return await operation();
          } finally {
            await stateStore.releaseClaimLock?.(lockId, owner);
          }
        }
        await sleep(20);
      }
      throw new ConflictError(
        "Another worker-token change is already in progress for this wallet.",
        "owner_service_token_lock_busy"
      );
    }
    const previous = LOCAL_WALLET_LOCKS.get(lockId) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    LOCAL_WALLET_LOCKS.set(lockId, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (LOCAL_WALLET_LOCKS.get(lockId) === queued) {
        LOCAL_WALLET_LOCKS.delete(lockId);
      }
    }
  }

  async function loadOwnedGrant(grantId, sessionSubject) {
    const current = await stateStore.getCapabilityGrant?.(grantId);
    if (!current || !isOwnerIssuedGrant(current) || !grantSubjectsMatch(current.subject, sessionSubject)) {
      throw new ValidationError("Unknown token id.", { tokenId: grantId });
    }
    return current;
  }

  async function signOwnerServiceToken({ grant, ttlSeconds, sessionAuth }) {
    if (!authConfig.signingSecret && authConfig.jwtBackend === "hmac") {
      throw new AuthenticationError(
        "Auth not configured — set AUTH_JWT_SECRETS to issue service tokens.",
        "auth_not_configured"
      );
    }
    const walletIdentity = sessionAuth?.claims?.walletIdentity;
    return await signTokenFromConfigImpl(
      {
        sub: grant.subject,
        roles: ["service"],
        tokenKind: "service",
        serviceToken: true,
        capabilityGrantId: grant.id,
        ownerIssued: true,
        ...(walletIdentity?.source === "ss58" ? { walletIdentity } : {}),
        ...(grant.label ? { serviceScope: grant.label } : {})
      },
      { expiresInSeconds: ttlSeconds },
      authConfig
    );
  }

  function issueResponse({ grant, token, claims, rotatedFrom } = {}) {
    return {
      token,
      tokenType: "Bearer",
      tokenKind: "service",
      tokenAvailable: true,
      wallet: grant.subject,
      capabilities: [...grant.capabilities],
      expiresAt: new Date(claims.exp * 1000).toISOString(),
      tokenRecord: projectOwnerServiceToken(grant),
      ...(rotatedFrom ? { rotatedFrom: projectOwnerServiceToken(rotatedFrom) } : {}),
      usage: {
        header: "Authorization: Bearer <token>"
      },
      warning: "Copy this token now. You will not see it again."
    };
  }

  return async function handleOwnerServiceTokenRoute({ request, response, url, pathname }) {
    if (request.method === "GET" && pathname === "/account/service-tokens") {
      const { sessionSubject } = await requireOwnerSession(request, url);
      const grants = await listOwnerGrants(sessionSubject);
      respond(response, 200, {
        items: grants.map((grant) => projectOwnerServiceToken(grant)).filter(Boolean),
        maxActive: ownerServiceTokenConfig.maxActive,
        defaultTtlSeconds: ownerServiceTokenConfig.defaultTtlSeconds,
        maxTtlSeconds: ownerServiceTokenConfig.maxTtlSeconds
      });
      return true;
    }

    if (request.method === "POST" && pathname === "/account/service-tokens") {
      const { auth, sessionSubject } = await requireOwnerSession(request, url);
      await enforceLimit(
        "owner_service_token_issue",
        auth.wallet,
        rateLimitConfig.ownerServiceTokenIssue
      );
      const payload = (await readJsonBody(request).catch(() => undefined)) ?? {};
      assertRequestedSubjectMatchesSession(payload.subject, sessionSubject);
      const capabilities = normalizeOwnerServiceTokenCapabilities(payload.capabilities);
      const ttlSeconds = normalizeOwnerServiceTokenTtlSeconds(payload, ownerServiceTokenConfig);
      const label = normalizeOwnerServiceTokenLabel(payload.label);
      const issued = await withWalletLock(sessionSubject, async () => {
        const existing = await listOwnerGrants(sessionSubject);
        const activeCount = existing.filter((grant) => isOwnerIssuedGrantActive(grant)).length;
        if (activeCount >= ownerServiceTokenConfig.maxActive) {
          throw new ConflictError(
            `This wallet already has ${ownerServiceTokenConfig.maxActive} active worker tokens. Revoke or wait for one to expire before issuing another.`,
            "owner_service_token_cap_reached",
            {
              maxActive: ownerServiceTokenConfig.maxActive,
              activeCount
            }
          );
        }
        const issuedAt = new Date();
        const expiresAt = new Date(issuedAt.getTime() + ttlSeconds * 1000).toISOString();
        const grant = {
          ...buildCapabilityGrant({
            subject: sessionSubject,
            capabilities,
            scope: label,
            note: label,
            issuedAt: issuedAt.toISOString(),
            expiresAt
          }, {
            knownCapabilities: listAllKnownCapabilities(),
            issuerWallet: auth.wallet,
            allowSs58Subjects: true
          }),
          ownerIssued: true,
          ...(label ? { label } : {}),
          tokenExpiresAt: expiresAt
        };
        const { token, claims } = await signOwnerServiceToken({
          grant,
          ttlSeconds,
          sessionAuth: auth
        });
        grant.tokenHash = hashServiceTokenSecret(token);
        await stateStore.upsertCapabilityGrant?.(grant);
        authMiddleware.invalidateCapabilityGrantCache?.(grant.subject);
        return { grant, token, claims };
      });
      const body = issueResponse(issued);
      eventBus?.publish({
        id: `service-token-issue-${issued.grant.id}-${Date.now()}`,
        topic: "service-token.issue",
        wallet: auth.wallet,
        wallets: [auth.wallet, issued.grant.subject],
        timestamp: new Date().toISOString(),
        data: ownerServiceTokenAuditPayload({ actorWallet: auth.wallet, grant: issued.grant })
      });
      respond(response, 201, body, NO_STORE_HEADERS);
      return true;
    }

    if (request.method === "POST" && pathname.startsWith("/account/service-tokens/") && pathname.endsWith("/rotate")) {
      const { auth, sessionSubject } = await requireOwnerSession(request, url);
      await enforceLimit(
        "owner_service_token_rotate",
        auth.wallet,
        rateLimitConfig.ownerServiceTokenRotate ?? rateLimitConfig.ownerServiceTokenIssue
      );
      const grantId = decodeURIComponent(pathname.slice("/account/service-tokens/".length, -"/rotate".length));
      if (!grantId) {
        throw new ValidationError("token id is required.");
      }
      const payload = (await readJsonBody(request).catch(() => undefined)) ?? {};
      const rotated = await withWalletLock(sessionSubject, async () => {
        const current = await loadOwnedGrant(grantId, sessionSubject);
        if (current.status !== GRANT_STATUS.active) {
          throw new ConflictError("Cannot rotate a revoked worker token.", "owner_service_token_revoked", {
            tokenId: grantId
          });
        }
        const capabilities = normalizeOwnerServiceTokenCapabilities(current.capabilities);
        const ttlSeconds = payload.ttlSeconds === undefined && payload.tokenTtlSeconds === undefined && payload.ttlDays === undefined
          ? remainingOrDefaultTtl(current, ownerServiceTokenConfig)
          : normalizeOwnerServiceTokenTtlSeconds(payload, ownerServiceTokenConfig);
        const issuedAt = new Date();
        const expiresAt = new Date(issuedAt.getTime() + ttlSeconds * 1000).toISOString();
        const nextGrant = {
          ...buildCapabilityGrant({
            subject: current.subject,
            capabilities,
            scope: current.scope ?? current.label,
            note: current.note ?? current.label,
            issuedAt: issuedAt.toISOString(),
            expiresAt
          }, {
            knownCapabilities: listAllKnownCapabilities(),
            issuerWallet: auth.wallet,
            allowSs58Subjects: true
          }),
          ownerIssued: true,
          ...(current.label ? { label: current.label } : {}),
          tokenExpiresAt: expiresAt
        };
        const { record: revoked } = applyRevocation(current, {
          revokedBy: auth.wallet,
          revokeNote: "rotated owner service token"
        });
        await stateStore.upsertCapabilityGrant?.(revoked);
        const { token, claims } = await signOwnerServiceToken({
          grant: nextGrant,
          ttlSeconds,
          sessionAuth: auth
        });
        nextGrant.tokenHash = hashServiceTokenSecret(token);
        await stateStore.upsertCapabilityGrant?.(nextGrant);
        authMiddleware.invalidateCapabilityGrantCache?.(nextGrant.subject);
        return { grant: nextGrant, token, claims, rotatedFrom: revoked };
      });
      const body = issueResponse(rotated);
      eventBus?.publish({
        id: `service-token-rotate-${rotated.grant.id}-${Date.now()}`,
        topic: "service-token.rotate",
        wallet: auth.wallet,
        wallets: [auth.wallet, rotated.grant.subject],
        timestamp: new Date().toISOString(),
        data: ownerServiceTokenAuditPayload({
          actorWallet: auth.wallet,
          grant: rotated.grant,
          previousGrantId: grantId
        })
      });
      respond(response, 201, body, NO_STORE_HEADERS);
      return true;
    }

    if (request.method === "POST" && pathname.startsWith("/account/service-tokens/") && pathname.endsWith("/revoke")) {
      const { auth, sessionSubject } = await requireOwnerSession(request, url);
      const grantId = decodeURIComponent(pathname.slice("/account/service-tokens/".length, -"/revoke".length));
      if (!grantId) {
        throw new ValidationError("token id is required.");
      }
      const payload = (await readJsonBody(request).catch(() => undefined)) ?? {};
      const { record, alreadyRevoked } = await withWalletLock(sessionSubject, async () => {
        const current = await loadOwnedGrant(grantId, sessionSubject);
        const revoked = applyRevocation(current, {
          revokedBy: auth.wallet,
          revokeNote: payload?.note
        });
        if (!revoked.alreadyRevoked) {
          await stateStore.upsertCapabilityGrant?.(revoked.record);
          authMiddleware.invalidateCapabilityGrantCache?.(revoked.record.subject);
        }
        return revoked;
      });
      if (!alreadyRevoked) {
        eventBus?.publish({
          id: `service-token-revoke-${record.id}-${Date.now()}`,
          topic: "service-token.revoke",
          wallet: auth.wallet,
          wallets: [auth.wallet, record.subject],
          timestamp: new Date().toISOString(),
          data: ownerServiceTokenAuditPayload({ actorWallet: auth.wallet, grant: record })
        });
      }
      respond(response, 200, {
        tokenKind: "service",
        tokenAvailable: false,
        status: "revoked",
        alreadyRevoked,
        tokenRecord: projectOwnerServiceToken(record)
      });
      return true;
    }

    return false;
  };
}

const NO_STORE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  pragma: "no-cache"
});

const LOCAL_WALLET_LOCKS = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remainingOrDefaultTtl(grant, config) {
  const expiresAt = Date.parse(grant?.tokenExpiresAt ?? grant?.expiresAt ?? "");
  if (Number.isFinite(expiresAt)) {
    const remaining = Math.floor((expiresAt - Date.now()) / 1000);
    if (remaining > 0) {
      return Math.min(remaining, config.maxTtlSeconds);
    }
  }
  return config.defaultTtlSeconds;
}
