import { createHash, timingSafeEqual } from "node:crypto";

import { ValidationError } from "./errors.js";
import { parseWalletIdentity } from "./wallet-identity.js";
import { grantSubjectsMatch } from "./capability-grants.js";

export const OWNER_SERVICE_TOKEN_DEFAULT_CAPABILITIES = Object.freeze([
  "jobs:list",
  "jobs:preflight",
  "jobs:claim",
  "jobs:submit"
]);

export const OWNER_SERVICE_TOKEN_OPTIONAL_CAPABILITIES = Object.freeze([
  "session:read",
  "session:timeline"
]);

export const OWNER_SERVICE_TOKEN_ALLOWED_CAPABILITIES = Object.freeze([
  ...OWNER_SERVICE_TOKEN_DEFAULT_CAPABILITIES,
  ...OWNER_SERVICE_TOKEN_OPTIONAL_CAPABILITIES
]);

export const OWNER_SERVICE_TOKEN_HARD_MAX_TTL_SECONDS = 30 * 24 * 60 * 60;
export const OWNER_SERVICE_TOKEN_DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
export const OWNER_SERVICE_TOKEN_DEFAULT_MAX_ACTIVE = 3;

const ALLOWED_CAPABILITY_SET = new Set(OWNER_SERVICE_TOKEN_ALLOWED_CAPABILITIES);

export function loadOwnerServiceTokenConfig(env = process.env) {
  const maxActive = parsePositiveInt(env.OWNER_SERVICE_TOKEN_MAX_ACTIVE, OWNER_SERVICE_TOKEN_DEFAULT_MAX_ACTIVE);
  const defaultTtlSeconds = parsePositiveInt(
    env.OWNER_SERVICE_TOKEN_DEFAULT_TTL_SECONDS,
    OWNER_SERVICE_TOKEN_DEFAULT_TTL_SECONDS
  );
  const configuredMaxTtl = parsePositiveInt(
    env.OWNER_SERVICE_TOKEN_MAX_TTL_SECONDS,
    OWNER_SERVICE_TOKEN_HARD_MAX_TTL_SECONDS
  );
  const maxTtlSeconds = Math.min(configuredMaxTtl, OWNER_SERVICE_TOKEN_HARD_MAX_TTL_SECONDS);
  return {
    maxActive,
    defaultTtlSeconds: Math.min(defaultTtlSeconds, maxTtlSeconds),
    maxTtlSeconds
  };
}

export function hashServiceTokenSecret(token) {
  return createHash("sha256").update(String(token ?? ""), "utf8").digest("hex");
}

export function serviceTokenHashMatches(token, expectedHash) {
  if (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/u.test(expectedHash)) {
    return false;
  }
  const actual = Buffer.from(hashServiceTokenSecret(token), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export function resolveOwnerSessionSubject(auth) {
  const claims = auth?.claims ?? {};
  if (claims.walletIdentity?.source === "ss58" && typeof claims.sub === "string" && claims.sub.trim()) {
    return claims.sub.trim();
  }
  if (typeof claims.sub === "string" && claims.sub.trim()) {
    return claims.sub.trim();
  }
  return String(auth?.wallet ?? "").trim();
}

export function assertOwnerSession(auth) {
  const claims = auth?.claims ?? {};
  if (claims.serviceToken === true || claims.tokenKind === "service") {
    throw new ValidationError("Service tokens cannot issue, rotate, list, or revoke worker tokens.", {
      reason: "service_token_cannot_manage_tokens"
    });
  }
  const subject = resolveOwnerSessionSubject(auth);
  if (!subject) {
    throw new ValidationError("A signed-in wallet session is required.");
  }
  try {
    parseWalletIdentity(subject);
  } catch {
    throw new ValidationError("Session wallet identity is not a supported address.");
  }
  return subject;
}

export function assertRequestedSubjectMatchesSession(requestedSubject, sessionSubject) {
  if (requestedSubject === undefined || requestedSubject === null || requestedSubject === "") {
    return sessionSubject;
  }
  let requested;
  try {
    requested = parseWalletIdentity(String(requestedSubject).trim());
  } catch {
    throw new ValidationError("subject must be the signed-in wallet address.");
  }
  const session = parseWalletIdentity(sessionSubject);
  const sameIdentity = requested.source === session.source
    && (session.source === "ss58" ? requested.ss58 === session.ss58 : requested.h160 === session.h160);
  if (!sameIdentity && !grantSubjectsMatch(requestedSubject, sessionSubject)) {
    throw new ValidationError("A wallet owner can issue a token only for their own address.", {
      reason: "owner_service_token_subject_mismatch"
    });
  }
  if (!sameIdentity) {
    throw new ValidationError("A wallet owner can issue a token only for their own address.", {
      reason: "owner_service_token_subject_mismatch"
    });
  }
  return sessionSubject;
}

export function normalizeOwnerServiceTokenCapabilities(requested) {
  if (requested === undefined || requested === null) {
    return [...OWNER_SERVICE_TOKEN_DEFAULT_CAPABILITIES].sort();
  }
  if (!Array.isArray(requested) || requested.length === 0) {
    throw new ValidationError("capabilities must be a non-empty array when provided.");
  }
  const seen = new Set();
  const normalized = [];
  for (const entry of requested) {
    const capability = String(entry ?? "").trim();
    if (!capability) {
      throw new ValidationError("capabilities entries must be non-empty capability strings.");
    }
    if (capability.includes("*") || !ALLOWED_CAPABILITY_SET.has(capability)) {
      throw new ValidationError(
        `Owner-issued worker tokens cannot include capability "${capability}".`,
        {
          capability,
          allowedCapabilities: [...OWNER_SERVICE_TOKEN_ALLOWED_CAPABILITIES]
        }
      );
    }
    if (!seen.has(capability)) {
      seen.add(capability);
      normalized.push(capability);
    }
  }
  return normalized.sort();
}

export function normalizeOwnerServiceTokenTtlSeconds(payload, config) {
  const requested = readRequestedTtlSeconds(payload);
  const ttlSeconds = requested === undefined ? config.defaultTtlSeconds : requested;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
    throw new ValidationError("ttlSeconds must be a positive integer.");
  }
  if (ttlSeconds > config.maxTtlSeconds) {
    throw new ValidationError(
      `ttlSeconds cannot exceed the ${config.maxTtlSeconds}-second hard maximum.`,
      {
        ttlSeconds,
        maxTtlSeconds: config.maxTtlSeconds
      }
    );
  }
  return ttlSeconds;
}

export function normalizeOwnerServiceTokenLabel(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const label = String(value).trim();
  if (!label) return undefined;
  if (label.length > 60) {
    throw new ValidationError("label must be 60 characters or fewer.");
  }
  return label;
}

export function isOwnerIssuedGrant(grant) {
  return grant?.ownerIssued === true;
}

export function isOwnerIssuedGrantActive(grant, { now = () => new Date() } = {}) {
  if (!isOwnerIssuedGrant(grant)) return false;
  if (grant.status !== "active") return false;
  const expiresAt = grant.tokenExpiresAt ?? grant.expiresAt;
  if (!expiresAt) return true;
  return Date.parse(expiresAt) > now().getTime();
}

export function projectOwnerServiceToken(grant) {
  if (!grant || typeof grant !== "object") return undefined;
  return {
    id: grant.id,
    label: grant.label ?? null,
    capabilities: Array.isArray(grant.capabilities) ? [...grant.capabilities] : [],
    createdAt: grant.issuedAt,
    expiresAt: grant.tokenExpiresAt ?? grant.expiresAt ?? null,
    lastUsedAt: grant.lastUsedAt ?? null,
    status: grant.status,
    subject: grant.subject
  };
}

export function ownerServiceTokenAuditPayload({ actorWallet, grant, previousGrantId } = {}) {
  return {
    actorWallet,
    tokenId: grant?.id ?? null,
    capabilities: Array.isArray(grant?.capabilities) ? [...grant.capabilities] : [],
    expiresAt: grant?.tokenExpiresAt ?? grant?.expiresAt ?? null,
    ...(previousGrantId ? { previousTokenId: previousGrantId } : {}),
    ...(grant?.label ? { label: grant.label } : {})
  };
}

function readRequestedTtlSeconds(payload = {}) {
  if (payload.ttlSeconds !== undefined && payload.ttlSeconds !== null && payload.ttlSeconds !== "") {
    return Number(payload.ttlSeconds);
  }
  if (payload.tokenTtlSeconds !== undefined && payload.tokenTtlSeconds !== null && payload.tokenTtlSeconds !== "") {
    return Number(payload.tokenTtlSeconds);
  }
  if (payload.ttlDays !== undefined && payload.ttlDays !== null && payload.ttlDays !== "") {
    const days = Number(payload.ttlDays);
    if (!Number.isInteger(days) || days <= 0) {
      throw new ValidationError("ttlDays must be a positive integer.");
    }
    return days * 24 * 60 * 60;
  }
  return undefined;
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) return fallback;
  return value;
}
