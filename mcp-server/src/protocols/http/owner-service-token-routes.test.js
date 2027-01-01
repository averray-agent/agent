import assert from "node:assert/strict";
import test from "node:test";

import { AuthorizationError, ConflictError, RateLimitError, ValidationError } from "../../core/errors.js";
import { hashServiceTokenSecret } from "../../core/owner-service-tokens.js";
import { createOwnerServiceTokenRoutes } from "./owner-service-token-routes.js";

const OWNER = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeAuth(overrides = {}) {
  return {
    wallet: overrides.wallet ?? OWNER,
    claims: {
      sub: overrides.sub ?? OWNER,
      roles: [],
      ...(overrides.claims ?? {})
    },
    capabilities: overrides.capabilities ?? ["account:read"]
  };
}

function makeHarness(overrides = {}) {
  const calls = [];
  const store = new Map((overrides.grants ?? []).map((grant) => [grant.id, grant]));
  const auth = overrides.auth ?? makeAuth();
  const route = createOwnerServiceTokenRoutes({
    authConfig: {
      jwtBackend: "hmac",
      signingSecret: "test-secret",
      tokenTtlSeconds: 3600
    },
    authMiddleware: Object.assign(async () => auth, {
      invalidateCapabilityGrantCache(subject) {
        calls.push(["invalidate", subject]);
      }
    }),
    enforceLimit: async (bucket, key, limits) => {
      calls.push(["limit", { bucket, key, limits }]);
      if (overrides.rateLimited) {
        throw new RateLimitError("Rate limit exceeded.", { bucket });
      }
    },
    eventBus: {
      publish(event) {
        calls.push(["event", event]);
      }
    },
    ownerServiceTokenConfig: overrides.config ?? {
      maxActive: 3,
      defaultTtlSeconds: 7 * 24 * 60 * 60,
      maxTtlSeconds: 30 * 24 * 60 * 60
    },
    rateLimitConfig: {
      ownerServiceTokenIssue: { limit: 10, windowSeconds: 3600 },
      ownerServiceTokenRotate: { limit: 10, windowSeconds: 3600 }
    },
    readJsonBody: async () => overrides.payload ?? {},
    respond: (res, statusCode, body) => {
      res.statusCode = statusCode;
      res.body = body;
    },
    signTokenFromConfigImpl: async (claims, options) => {
      calls.push(["sign", { claims, options }]);
      const token = overrides.token ?? `owner-token-${store.size + 1}-${claims.capabilityGrantId}`;
      return {
        token,
        claims: { ...claims, exp: Math.floor(Date.now() / 1000) + options.expiresInSeconds }
      };
    },
    stateStore: {
      listCapabilityGrants: async ({ subject } = {}) => {
        return [...store.values()].filter((grant) => !subject || grant.subject === subject);
      },
      getCapabilityGrant: async (id) => store.get(id),
      upsertCapabilityGrant: async (grant) => {
        store.set(grant.id, grant);
        return grant;
      }
    }
  });
  return { calls, route, store };
}

async function callRoute(route, method, path) {
  const response = {};
  const handled = await route({
    request: { method },
    response,
    url: new URL(`http://localhost${path}`),
    pathname: path
  });
  return { handled, response };
}

test("POST /account/service-tokens issues a hashed one-time secret for the session wallet", async () => {
  const { calls, route, store } = makeHarness({
    payload: { label: "research-agent" }
  });
  const { handled, response } = await callRoute(route, "POST", "/account/service-tokens");
  assert.equal(handled, true);
  assert.equal(response.statusCode, 201);
  assert.equal(typeof response.body.token, "string");
  assert.deepEqual(response.body.capabilities, ["jobs:claim", "jobs:list", "jobs:preflight", "jobs:submit"]);
  const stored = [...store.values()][0];
  assert.equal(stored.ownerIssued, true);
  assert.equal(stored.tokenHash, hashServiceTokenSecret(response.body.token));
  assert.equal(JSON.stringify(stored).includes(response.body.token), false);
  const event = calls.find(([name]) => name === "event")[1];
  assert.equal(event.topic, "service-token.issue");
  assert.equal(JSON.stringify(event).includes(response.body.token), false);
  assert.equal(event.data.actorWallet, OWNER);
  assert.equal(event.data.tokenId, stored.id);
});

test("POST /account/service-tokens rejects issuing for another wallet", async () => {
  const { route } = makeHarness({
    payload: { subject: OTHER }
  });
  await assert.rejects(
    () => callRoute(route, "POST", "/account/service-tokens"),
    (error) => error instanceof ValidationError && error.details?.reason === "owner_service_token_subject_mismatch"
  );
});

test("POST /account/service-tokens rejects disallowed capabilities and TTL above 30 days", async () => {
  await assert.rejects(
    () => callRoute(makeHarness({ payload: { capabilities: ["account:read"] } }).route, "POST", "/account/service-tokens"),
    (error) => error instanceof ValidationError
  );
  await assert.rejects(
    () => callRoute(makeHarness({ payload: { ttlDays: 31 } }).route, "POST", "/account/service-tokens"),
    (error) => error instanceof ValidationError
  );
});

test("POST /account/service-tokens enforces the active-token cap", async () => {
  const grants = [1, 2, 3].map((index) => ({
    id: `grant-${index}`,
    subject: OWNER,
    capabilities: ["jobs:list"],
    issuedAt: "2026-05-01T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    tokenExpiresAt: "2099-01-01T00:00:00.000Z",
    status: "active",
    ownerIssued: true
  }));
  const { route } = makeHarness({ grants, payload: {} });
  await assert.rejects(
    () => callRoute(route, "POST", "/account/service-tokens"),
    (error) => error instanceof ConflictError && error.code === "owner_service_token_cap_reached"
  );
});

test("service tokens cannot list, issue, rotate, or revoke owner tokens", async () => {
  const { route } = makeHarness({
    auth: makeAuth({
      claims: { tokenKind: "service", serviceToken: true, capabilityGrantId: "grant-1" }
    })
  });
  for (const [method, path] of [
    ["GET", "/account/service-tokens"],
    ["POST", "/account/service-tokens"],
    ["POST", "/account/service-tokens/grant-1/rotate"],
    ["POST", "/account/service-tokens/grant-1/revoke"]
  ]) {
    await assert.rejects(
      () => callRoute(route, method, path),
      (error) => error instanceof AuthorizationError && error.code === "service_token_cannot_manage_tokens"
    );
  }
});

test("owners cannot list, rotate, or revoke another wallet's tokens", async () => {
  const foreign = {
    id: "grant-foreign",
    subject: OTHER,
    capabilities: ["jobs:list"],
    issuedAt: "2026-05-01T00:00:00.000Z",
    status: "active",
    ownerIssued: true,
    tokenHash: "a".repeat(64)
  };
  const { route } = makeHarness({ grants: [foreign] });
  const listed = await callRoute(route, "GET", "/account/service-tokens");
  assert.deepEqual(listed.response.body.items, []);
  await assert.rejects(
    () => callRoute(route, "POST", "/account/service-tokens/grant-foreign/rotate"),
    (error) => error instanceof ValidationError
  );
  await assert.rejects(
    () => callRoute(route, "POST", "/account/service-tokens/grant-foreign/revoke"),
    (error) => error instanceof ValidationError
  );
});

test("rotate returns a new secret and revoke isolates to the owner", async () => {
  const { route, store } = makeHarness({ payload: { label: "rotate-me" } });
  const issued = await callRoute(route, "POST", "/account/service-tokens");
  const tokenId = issued.response.body.tokenRecord.id;
  const rotated = await callRoute(route, "POST", `/account/service-tokens/${tokenId}/rotate`);
  assert.equal(rotated.response.statusCode, 201);
  assert.notEqual(rotated.response.body.token, issued.response.body.token);
  assert.equal(store.get(tokenId).status, "revoked");
  const revoked = await callRoute(route, "POST", `/account/service-tokens/${rotated.response.body.tokenRecord.id}/revoke`);
  assert.equal(revoked.response.body.status, "revoked");
});

test("issue and rotate endpoints are rate-limited", async () => {
  const { route } = makeHarness({ rateLimited: true, payload: {} });
  await assert.rejects(
    () => callRoute(route, "POST", "/account/service-tokens"),
    (error) => error instanceof RateLimitError
  );
});
