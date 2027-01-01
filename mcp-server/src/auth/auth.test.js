import test from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "ethers";

import { loadAuthConfig, resolveRoles, hasRole } from "./config.js";
import { signToken, verifyToken } from "./jwt.js";
import { buildSiweMessage, parseSiweMessage, verifySiweMessage } from "./siwe.js";
import { createAuthMiddleware } from "./middleware.js";
import { MemoryStateStore } from "../core/state-store.js";
import { hashServiceTokenSecret } from "../core/owner-service-tokens.js";
import { AuthenticationError, AuthorizationError, ConfigError } from "../core/errors.js";

const LONG_SECRET = "x".repeat(40);
const OTHER_SECRET = "y".repeat(40);

function silentLogger() {
  return { warn() {}, error() {}, info() {}, log() {} };
}

test("loadAuthConfig strict mode requires secrets", () => {
  assert.throws(
    () => loadAuthConfig({ JWT_BACKEND: "hmac", NODE_ENV: "production" }),
    ConfigError
  );
});

test("loadAuthConfig permissive mode tolerates missing secrets", () => {
  const config = loadAuthConfig({ JWT_BACKEND: "hmac", NODE_ENV: "development", AUTH_MODE: "permissive" });
  assert.equal(config.mode, "permissive");
  assert.equal(config.permissive, true);
  assert.deepEqual(config.secrets, []);
});

test("loadAuthConfig rejects short secrets", () => {
  assert.throws(
    () => loadAuthConfig({ JWT_BACKEND: "hmac", AUTH_MODE: "strict", AUTH_JWT_SECRETS: "short" }),
    ConfigError
  );
});

test("loadAuthConfig parses rotation secrets", () => {
  const config = loadAuthConfig({
    JWT_BACKEND: "hmac",
    AUTH_MODE: "strict",
    AUTH_JWT_SECRETS: `${LONG_SECRET},${OTHER_SECRET}`,
    AUTH_DOMAIN: "example.com",
    AUTH_CHAIN_ID: "1"
  });
  assert.deepEqual(config.secrets, [LONG_SECRET, OTHER_SECRET]);
  assert.equal(config.signingSecret, LONG_SECRET);
  assert.equal(config.domain, "example.com");
  assert.equal(config.chainId, 1);
});

test("signToken/verifyToken round-trip", () => {
  const { token, claims } = signToken({ sub: "0xabc" }, { secret: LONG_SECRET, expiresInSeconds: 60 });
  const verified = verifyToken(token, { secrets: [LONG_SECRET] });
  assert.equal(verified.sub, "0xabc");
  assert.equal(verified.jti, claims.jti);
});

test("verifyToken rejects tampered payload", () => {
  const { token } = signToken({ sub: "0xabc" }, { secret: LONG_SECRET, expiresInSeconds: 60 });
  const parts = token.split(".");
  const tamperedPayload = Buffer.from(JSON.stringify({ sub: "0xattacker", iat: 0, exp: 9_999_999_999 }))
    .toString("base64")
    .replace(/=+$/u, "")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_");
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
  assert.throws(
    () => verifyToken(tamperedToken, { secrets: [LONG_SECRET] }),
    AuthenticationError
  );
});

test("verifyToken rejects expired token", () => {
  const { token } = signToken({ sub: "0xabc" }, { secret: LONG_SECRET, expiresInSeconds: 1 });
  const [header, payloadPart, signature] = token.split(".");
  const decoded = JSON.parse(Buffer.from(payloadPart.replace(/-/gu, "+").replace(/_/gu, "/"), "base64").toString("utf8"));
  decoded.exp = Math.floor(Date.now() / 1000) - 120;
  const reencoded = Buffer.from(JSON.stringify(decoded))
    .toString("base64")
    .replace(/=+$/u, "")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_");
  const expired = `${header}.${reencoded}.${signature}`;
  assert.throws(
    () => verifyToken(expired, { secrets: [LONG_SECRET] }),
    (error) => error instanceof AuthenticationError && error.code === "bad_signature"
  );
});

test("verifyToken supports key rotation", () => {
  const { token } = signToken({ sub: "0xabc" }, { secret: LONG_SECRET, expiresInSeconds: 60 });
  const verified = verifyToken(token, { secrets: [OTHER_SECRET, LONG_SECRET] });
  assert.equal(verified.sub, "0xabc");
});

test("parseSiweMessage round-trip", () => {
  const wallet = Wallet.createRandom();
  const message = buildSiweMessage({
    domain: "example.com",
    address: wallet.address,
    statement: "Sign in to Agent Platform.",
    uri: "https://example.com",
    chainId: 1,
    nonce: "abc123",
    issuedAt: new Date().toISOString(),
    expirationTime: new Date(Date.now() + 300_000).toISOString()
  });
  const parsed = parseSiweMessage(message);
  assert.equal(parsed.domain, "example.com");
  assert.equal(parsed.address, wallet.address);
  assert.equal(parsed.statement, "Sign in to Agent Platform.");
  assert.equal(parsed.chainId, 1);
  assert.equal(parsed.nonce, "abc123");
});

test("verifySiweMessage recovers signer and validates fields", async () => {
  const wallet = Wallet.createRandom();
  const message = buildSiweMessage({
    domain: "example.com",
    address: wallet.address,
    statement: "Sign in.",
    uri: "https://example.com",
    chainId: 1,
    nonce: "nonce-xyz",
    issuedAt: new Date().toISOString()
  });
  const signature = await wallet.signMessage(message);

  const verified = verifySiweMessage(message, signature, { expectedDomain: "example.com", expectedChainId: 1 });
  assert.equal(verified.recoveredAddress, wallet.address);
  assert.equal(verified.nonce, "nonce-xyz");
});

test("verifySiweMessage rejects domain mismatch", async () => {
  const wallet = Wallet.createRandom();
  const message = buildSiweMessage({
    domain: "evil.com",
    address: wallet.address,
    statement: "Sign in.",
    uri: "https://evil.com",
    chainId: 1,
    nonce: "nonce-xyz",
    issuedAt: new Date().toISOString()
  });
  const signature = await wallet.signMessage(message);
  assert.throws(
    () => verifySiweMessage(message, signature, { expectedDomain: "example.com", expectedChainId: 1 }),
    (error) => error instanceof AuthenticationError && error.code === "siwe_domain_mismatch"
  );
});

test("verifySiweMessage rejects wrong signer", async () => {
  const signerA = Wallet.createRandom();
  const signerB = Wallet.createRandom();
  const message = buildSiweMessage({
    domain: "example.com",
    address: signerA.address,
    statement: "Sign in.",
    uri: "https://example.com",
    chainId: 1,
    nonce: "nonce-xyz",
    issuedAt: new Date().toISOString()
  });
  const signature = await signerB.signMessage(message);
  assert.throws(
    () => verifySiweMessage(message, signature, { expectedDomain: "example.com", expectedChainId: 1 }),
    (error) => error instanceof AuthenticationError && error.code === "siwe_signature_mismatch"
  );
});

test("MemoryStateStore nonce store/consume round-trip", async () => {
  const store = new MemoryStateStore();
  const stored = await store.storeNonce("nonce-1", "0xabc", 60);
  assert.equal(stored, true);
  const double = await store.storeNonce("nonce-1", "0xdef", 60);
  assert.equal(double, false);

  const wallet = await store.consumeNonce("nonce-1");
  assert.equal(wallet, "0xabc");

  const again = await store.consumeNonce("nonce-1");
  assert.equal(again, undefined);
});

test("MemoryStateStore nonce expires after TTL", async () => {
  const store = new MemoryStateStore();
  await store.storeNonce("nonce-x", "0xabc", 0.001);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const wallet = await store.consumeNonce("nonce-x");
  assert.equal(wallet, undefined);
});

test("requireAuth accepts valid bearer token", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken({ sub: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });

  const request = {
    method: "GET",
    headers: {
      authorization: `Bearer ${token}`,
      "x-averray-api-key-id": "grant-qa-engineer"
    }
  };
  const url = new URL("http://localhost/api/account");
  const result = await middleware(request, url);
  assert.equal(result.wallet.toLowerCase(), "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(request._arrivalWallet, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(request._arrivalApiKeyId, undefined);
  assert.equal(result.via, "header");
});

test("arrival canary markers cannot be replayed as bearer access tokens", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken({
    sub: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    tokenKind: "arrival_canary_marker",
    markerVersion: 1
  }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });

  await assert.rejects(
    () => middleware(
      { method: "GET", headers: { authorization: `Bearer ${token}` } },
      new URL("http://localhost/account")
    ),
    (error) => error instanceof AuthenticationError && error.code === "invalid_token_kind"
  );
});

test("requireAuth rejects missing token in strict mode", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const request = { method: "GET", headers: {} };
  const url = new URL("http://localhost/api/account?wallet=0xabc");
  await assert.rejects(
    () => middleware(request, url),
    (error) => {
      assert.ok(error instanceof AuthenticationError);
      assert.equal(error.code, "missing_token");
      assert.equal(error.details.requiresAuth, true);
      assert.equal(error.details.requiredAction, "wallet_sign_in");
      assert.equal(error.details.authScheme, "SIWE_JWT");
      assert.deepEqual(error.details.authEntrypoints, ["/auth/nonce", "/auth/verify", "/auth/refresh", "/auth/logout"]);
      return true;
    }
  );
});

test("requireAuth permissive mode falls back to ?wallet=", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [],
    signingSecret: undefined,
    permissive: true,
    strict: false
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const request = { method: "GET", headers: {} };
  const url = new URL("http://localhost/api/account?wallet=0xdef");
  const result = await middleware(request, url);
  assert.equal(result.wallet, "0xdef");
  assert.equal(result.via, "permissive_query");
});

test("requireAuth accepts ?token= when allowQueryToken is true", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken({ sub: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  const request = { method: "GET", headers: {} };
  const url = new URL(`http://localhost/api/events?token=${encodeURIComponent(token)}`);
  const result = await middleware(request, url, { allowQueryToken: true });
  assert.equal(result.wallet.toLowerCase(), "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal(result.via, "query_token");
});

test("loadAuthConfig parses admin, verifier, and operator-viewer wallet lists", () => {
  const config = loadAuthConfig({ JWT_BACKEND: "hmac",
    AUTH_MODE: "strict",
    AUTH_JWT_SECRETS: LONG_SECRET,
    AUTH_DOMAIN: "example.com",
    AUTH_CHAIN_ID: "1",
    AUTH_ADMIN_WALLETS: "0x1111111111111111111111111111111111111111,0x2222222222222222222222222222222222222222",
    AUTH_VERIFIER_WALLETS: "0x3333333333333333333333333333333333333333",
    OPERATOR_VIEWER_WALLETS: "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa"
  });
  assert.equal(config.adminWallets.size, 2);
  assert.equal(config.verifierWallets.size, 1);
  assert.equal(config.viewerWallets.size, 1);
  assert.deepEqual(config.resolveRoles("0x1111111111111111111111111111111111111111"), ["admin"]);
  assert.deepEqual(config.resolveRoles("0x3333333333333333333333333333333333333333"), ["verifier"]);
  assert.deepEqual(config.resolveRoles("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), ["viewer"]);
  assert.deepEqual(config.resolveRoles("0x4444444444444444444444444444444444444444"), []);
});

test("loadAuthConfig rejects malformed admin wallet entries", () => {
  assert.throws(
    () =>
      loadAuthConfig({ JWT_BACKEND: "hmac",
        AUTH_MODE: "strict",
        AUTH_JWT_SECRETS: LONG_SECRET,
        AUTH_ADMIN_WALLETS: "not-an-address"
      }),
    ConfigError
  );
});

test("resolveRoles is case-insensitive and deduplicates via set membership", () => {
  const roles = resolveRoles("0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", {
    adminWallets: new Set(["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
    verifierWallets: new Set(["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]),
    viewerWallets: new Set(["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"])
  });
  assert.deepEqual(roles, ["admin", "verifier", "viewer"]);
});

test("viewer JWT denies POST-shaped requests with the standard capability envelope", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true,
    adminWallets: new Set(),
    verifierWallets: new Set(),
    viewerWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken(
    { sub: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", roles: ["viewer"] },
    { secret: LONG_SECRET, expiresInSeconds: 60 }
  );

  const headers = { authorization: `Bearer ${token}` };
  const read = await middleware(
    { method: "GET", headers },
    new URL("http://localhost/admin/status")
  );
  assert.ok(read.capabilities.includes("admin:status"));

  await assert.rejects(
    () => middleware(
      { method: "POST", headers },
      new URL("http://localhost/admin/arrivals/canary-marker")
    ),
    (error) => {
      assert.ok(error instanceof AuthorizationError);
      assert.equal(error.code, "missing_capability");
      assert.equal(error.details.denialReason, "viewer_read_only");
      return true;
    }
  );
});

test("hasRole returns false for invalid role names", () => {
  assert.equal(hasRole({ roles: ["admin"] }, "superuser"), false);
  assert.equal(hasRole({ roles: ["admin"] }, "admin"), true);
  assert.equal(hasRole({}, "admin"), false);
  assert.equal(hasRole(undefined, "admin"), false);
});

test("requireAuth accepts token with required role", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true,
    adminWallets: new Set(),
    verifierWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken(
    { sub: "0xcccccccccccccccccccccccccccccccccccccccc", roles: ["admin"] },
    { secret: LONG_SECRET, expiresInSeconds: 60 }
  );
  const request = { method: "POST", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/api/admin/jobs");
  const result = await middleware(request, url, { requireRole: "admin" });
  assert.deepEqual(result.claims.roles, ["admin"]);
});

test("requireAuth rejects token missing required role", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true,
    adminWallets: new Set(),
    verifierWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken(
    { sub: "0xcccccccccccccccccccccccccccccccccccccccc", roles: [] },
    { secret: LONG_SECRET, expiresInSeconds: 60 }
  );
  const request = { method: "POST", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/api/admin/jobs");
  await assert.rejects(
    () => middleware(request, url, { requireRole: "admin" }),
    (error) => {
      assert.ok(error instanceof AuthorizationError);
      assert.equal(error.code, "missing_role");
      assert.equal(error.details.requiresAuth, true);
      assert.equal(error.details.requiredRole, "admin");
      assert.equal(error.details.requiredAction, "admin_wallet_sign_in");
      return true;
    }
  );
});

test("requireAuth rejects token missing route capability", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true,
    adminWallets: new Set(),
    verifierWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken(
    { sub: "0xcccccccccccccccccccccccccccccccccccccccc", roles: [] },
    { secret: LONG_SECRET, expiresInSeconds: 60 }
  );
  const request = { method: "GET", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/admin/status");
  await assert.rejects(
    () => middleware(request, url),
    (error) => {
      assert.ok(error instanceof AuthorizationError);
      assert.equal(error.code, "missing_capability");
      assert.deepEqual(error.details.requiredCapabilities, ["admin:status", "ops:view"]);
      assert.deepEqual(error.details.missingCapabilities, ["admin:status", "ops:view"]);
      return true;
    }
  );
});

test("requireAuth accepts explicit capability scopes without a role", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true,
    adminWallets: new Set(),
    verifierWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const { token } = signToken(
    {
      sub: "0xcccccccccccccccccccccccccccccccccccccccc",
      roles: [],
      capabilities: ["ops:view"]
    },
    { secret: LONG_SECRET, expiresInSeconds: 60 }
  );
  const request = { method: "GET", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/admin/jobs");
  const result = await middleware(request, url);
  assert.deepEqual(result.capabilityRequirements, ["ops:view"]);
  assert.ok(result.capabilities.includes("ops:view"));
});

test("requireAuth in permissive mode resolves roles from env wallet lists", async () => {
  const adminWallet = "0xdddddddddddddddddddddddddddddddddddddddd";
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [],
    signingSecret: undefined,
    permissive: true,
    strict: false,
    adminWallets: new Set([adminWallet]),
    verifierWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const request = { method: "POST", headers: {} };
  const url = new URL(`http://localhost/api/admin/jobs?wallet=${adminWallet}`);
  const result = await middleware(request, url, { requireRole: "admin" });
  assert.equal(result.via, "permissive_query");
  assert.deepEqual(result.claims.roles, ["admin"]);
});

test("requireAuth in permissive mode rejects unauthorized wallets for role-gated routes", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [],
    signingSecret: undefined,
    permissive: true,
    strict: false,
    adminWallets: new Set(),
    verifierWallets: new Set()
  };
  const middleware = createAuthMiddleware({ authConfig, logger: silentLogger() });
  const request = { method: "POST", headers: {} };
  const url = new URL("http://localhost/api/admin/jobs?wallet=0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
  await assert.rejects(
    () => middleware(request, url, { requireRole: "admin" }),
    (error) => error instanceof AuthorizationError && error.code === "missing_role"
  );
});

test("requireAuth rejects a token whose jti has been revoked", async () => {
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true,
    adminWallets: new Set(),
    verifierWallets: new Set()
  };
  const store = new MemoryStateStore();
  const middleware = createAuthMiddleware({ authConfig, stateStore: store, logger: silentLogger() });
  const { token, claims } = signToken(
    { sub: "0xffffffffffffffffffffffffffffffffffffffff", roles: [] },
    { secret: LONG_SECRET, expiresInSeconds: 60 }
  );
  await store.revokeToken(claims.jti, 60);
  const request = { method: "GET", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/api/account");
  await assert.rejects(
    () => middleware(request, url),
    (error) => error instanceof AuthenticationError && error.code === "token_revoked"
  );
});

test("MemoryStateStore revokeToken expires after its TTL", async (t) => {
  // The memory backend reads Date.now() directly (no injectable clock), so
  // drive expiry through a mocked Date rather than a real sleep: with a 10 ms
  // TTL and wall-clock time, a loaded full-suite run could burn the whole TTL
  // before the first assertion and report the token as already expired.
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const store = new MemoryStateStore();
  await store.revokeToken("jti-x", 0.01);
  assert.equal(await store.isTokenRevoked("jti-x"), true);
  t.mock.timers.tick(5);
  assert.equal(await store.isTokenRevoked("jti-x"), true, "still revoked inside the TTL");
  t.mock.timers.tick(15);
  assert.equal(await store.isTokenRevoked("jti-x"), false, "expired once the TTL has elapsed");
});

test("MemoryStateStore isTokenRevoked is false for unknown jti", async () => {
  const store = new MemoryStateStore();
  assert.equal(await store.isTokenRevoked("never-seen"), false);
});

test("MemoryStateStore capability grants round-trip + filter by subject and status", async () => {
  const store = new MemoryStateStore();
  const subjectA = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const subjectB = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  await store.upsertCapabilityGrant({ id: "g-a1", subject: subjectA, status: "active", capabilities: ["jobs:lifecycle"], issuedAt: "2026-01-01T00:00:00.000Z" });
  await store.upsertCapabilityGrant({ id: "g-a2", subject: subjectA, status: "revoked", capabilities: ["jobs:lifecycle"], issuedAt: "2026-01-02T00:00:00.000Z" });
  await store.upsertCapabilityGrant({ id: "g-b1", subject: subjectB, status: "active", capabilities: ["policies:propose"], issuedAt: "2026-01-03T00:00:00.000Z" });

  const all = await store.listCapabilityGrants({});
  assert.equal(all.length, 3);
  // Newest-first ordering.
  assert.deepEqual(all.map((g) => g.id), ["g-b1", "g-a2", "g-a1"]);

  const onlyA = await store.listCapabilityGrants({ subject: subjectA });
  assert.deepEqual(onlyA.map((g) => g.id).sort(), ["g-a1", "g-a2"]);

  const onlyActive = await store.listCapabilityGrants({ status: "active" });
  assert.deepEqual(onlyActive.map((g) => g.id).sort(), ["g-a1", "g-b1"]);

  const aActive = await store.listCapabilityGrants({ subject: subjectA, status: "active" });
  assert.deepEqual(aActive.map((g) => g.id), ["g-a1"]);
});

test("requireAuth merges active capability grants for the subject", async () => {
  const subject = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const stateStore = new MemoryStateStore();
  await stateStore.upsertCapabilityGrant({
    id: "grant-x",
    subject,
    status: "active",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    issuedBy: "0x1111111111111111111111111111111111111111"
  });
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, stateStore, logger: silentLogger() });
  const { token } = signToken({ sub: subject, roles: [] }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  const request = { method: "POST", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/admin/jobs/lifecycle");
  // Without the grant the request would fail capability enforcement
  // because base capabilities do not include jobs:lifecycle. The
  // grant promotes the subject above the route requirement.
  const result = await middleware(request, url);
  assert.ok(result.capabilities.includes("jobs:lifecycle"));
});

test("requireAuth ignores revoked grants when expanding capabilities", async () => {
  const subject = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const stateStore = new MemoryStateStore();
  await stateStore.upsertCapabilityGrant({
    id: "grant-y",
    subject,
    status: "revoked",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    revokedAt: new Date().toISOString(),
    issuedBy: "0x1111111111111111111111111111111111111111"
  });
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, stateStore, logger: silentLogger() });
  const { token } = signToken({ sub: subject, roles: [] }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  const request = { method: "POST", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/admin/jobs/lifecycle");
  await assert.rejects(
    () => middleware(request, url),
    (error) => error instanceof AuthorizationError && error.code === "missing_capability"
  );
});

test("requireAuth exposes grant-cache invalidation for immediate operator revokes", async () => {
  const subject = "0xcccccccccccccccccccccccccccccccccccccccc";
  const issuedBy = "0x1111111111111111111111111111111111111111";
  const stateStore = new MemoryStateStore();
  await stateStore.upsertCapabilityGrant({
    id: "grant-cache",
    subject,
    status: "active",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    issuedBy
  });
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, stateStore, logger: silentLogger() });
  const { token } = signToken({ sub: subject, roles: [] }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  const request = { method: "POST", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/admin/jobs/lifecycle");

  assert.ok((await middleware(request, url)).capabilities.includes("jobs:lifecycle"));

  await stateStore.upsertCapabilityGrant({
    id: "grant-cache",
    subject,
    status: "revoked",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    issuedBy,
    revokedAt: new Date().toISOString(),
    revokedBy: issuedBy
  });
  middleware.invalidateCapabilityGrantCache(subject);

  await assert.rejects(
    () => middleware(request, url),
    (error) => error instanceof AuthorizationError && error.code === "missing_capability"
  );
});

test("requireAuth binds service tokens to exactly one active grant without base capabilities", async () => {
  const subject = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const stateStore = new MemoryStateStore();
  await stateStore.upsertCapabilityGrant({
    id: "grant-service",
    subject,
    status: "active",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    issuedBy: "0x1111111111111111111111111111111111111111"
  });
  await stateStore.upsertCapabilityGrant({
    id: "grant-other",
    subject,
    status: "active",
    capabilities: ["policies:propose"],
    issuedAt: new Date().toISOString(),
    issuedBy: "0x1111111111111111111111111111111111111111"
  });
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, stateStore, logger: silentLogger() });
  const { token } = signToken({
    sub: subject,
    roles: [],
    tokenKind: "service",
    serviceToken: true,
    capabilityGrantId: "grant-service"
  }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  const request = { method: "POST", headers: { authorization: `Bearer ${token}` } };

  const lifecycle = await middleware(request, new URL("http://localhost/admin/jobs/lifecycle"));
  assert.equal(request._arrivalApiKeyId, "grant-service");
  assert.deepEqual(lifecycle.claims.roles, []);
  assert.ok(lifecycle.capabilities.includes("jobs:lifecycle"));
  assert.equal(lifecycle.capabilities.includes("account:read"), false);
  assert.equal(lifecycle.capabilities.includes("policies:propose"), false);

  await assert.rejects(
    () => middleware({ method: "GET", headers: request.headers }, new URL("http://localhost/account")),
    (error) => {
      assert.ok(error instanceof AuthorizationError);
      assert.equal(error.code, "missing_capability");
      assert.deepEqual(error.details.missingCapabilities, ["account:read"]);
      return true;
    }
  );

  await assert.rejects(
    () => middleware({ method: "POST", headers: request.headers }, new URL("http://localhost/policies")),
    (error) => {
      assert.ok(error instanceof AuthorizationError);
      assert.equal(error.code, "missing_capability");
      assert.deepEqual(error.details.missingCapabilities, ["policies:propose"]);
      return true;
    }
  );

  await stateStore.upsertCapabilityGrant({
    id: "grant-service",
    subject,
    status: "revoked",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    revokedAt: new Date().toISOString(),
    issuedBy: "0x1111111111111111111111111111111111111111"
  });
  await assert.rejects(
    () => middleware(request, new URL("http://localhost/admin/jobs/lifecycle")),
    (error) => error instanceof AuthorizationError && error.code === "missing_capability"
  );
});

// ─── B-03: mutations use a tighter grant-cache freshness bound than reads ──

test("B-03: a mutation re-checks the grant within ~2s even without explicit cache invalidation (cross-process revoke)", async () => {
  const subject = "0xdddddddddddddddddddddddddddddddddddddddd";
  const issuedBy = "0x1111111111111111111111111111111111111111";
  const stateStore = new MemoryStateStore();
  await stateStore.upsertCapabilityGrant({
    id: "grant-mut",
    subject,
    status: "active",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    issuedBy
  });
  const authConfig = { jwtBackend: "hmac", secrets: [LONG_SECRET], signingSecret: LONG_SECRET, permissive: false, strict: true };
  let clockMs = 1_000_000;
  const middleware = createAuthMiddleware({
    authConfig,
    stateStore,
    logger: silentLogger(),
    now: () => new Date(clockMs)
  });
  const { token } = signToken({ sub: subject, roles: [] }, { secret: LONG_SECRET, expiresInSeconds: 3600 });
  const postReq = { method: "POST", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/admin/jobs/lifecycle");

  // First mutation → grant honored and cached at t=0.
  assert.ok((await middleware(postReq, url)).capabilities.includes("jobs:lifecycle"));

  // Revoke in the store WITHOUT invalidating the in-process cache — the
  // cross-process case (another node revoked; this node's cache is stale).
  await stateStore.upsertCapabilityGrant({
    id: "grant-mut",
    subject,
    status: "revoked",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    revokedAt: new Date().toISOString(),
    issuedBy,
    revokedBy: issuedBy
  });

  // Past the 2s mutation TTL (but within the 15s read backstop).
  clockMs += 2_500;

  // The next mutation re-fetches, sees the revoke, and is rejected.
  await assert.rejects(
    () => middleware(postReq, url),
    (error) => error instanceof AuthorizationError && error.code === "missing_capability"
  );
});

test("B-03: reads keep the 15s cache — a GET still serves the grant in that same window (tightening is mutation-only)", async () => {
  const subject = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const issuedBy = "0x1111111111111111111111111111111111111111";
  const stateStore = new MemoryStateStore();
  await stateStore.upsertCapabilityGrant({
    id: "grant-read",
    subject,
    status: "active",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    issuedBy
  });
  const authConfig = { jwtBackend: "hmac", secrets: [LONG_SECRET], signingSecret: LONG_SECRET, permissive: false, strict: true };
  let clockMs = 1_000_000;
  const middleware = createAuthMiddleware({
    authConfig,
    stateStore,
    logger: silentLogger(),
    now: () => new Date(clockMs)
  });
  const { token } = signToken({ sub: subject, roles: [] }, { secret: LONG_SECRET, expiresInSeconds: 3600 });
  const getReq = { method: "GET", headers: { authorization: `Bearer ${token}` } };
  const url = new URL("http://localhost/some/read");
  const opts = { requireCapability: "jobs:lifecycle" };

  // First read → grant honored and cached at t=0.
  assert.ok((await middleware(getReq, url, opts)).capabilities.includes("jobs:lifecycle"));

  // Same cross-process revoke, no explicit invalidation.
  await stateStore.upsertCapabilityGrant({
    id: "grant-read",
    subject,
    status: "revoked",
    capabilities: ["jobs:lifecycle"],
    issuedAt: new Date().toISOString(),
    revokedAt: new Date().toISOString(),
    issuedBy,
    revokedBy: issuedBy
  });

  // The +2.5s window that fails a mutation is still inside the read's 15s
  // backstop, so the read keeps serving the (stale) grant — mutation-only.
  clockMs += 2_500;
  const res = await middleware(getReq, url, opts);
  assert.ok(res.capabilities.includes("jobs:lifecycle"));
});

test("owner-issued service tokens are rejected after revoke, expiry, or hash mismatch", async () => {
  const subject = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const stateStore = new MemoryStateStore();
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const middleware = createAuthMiddleware({ authConfig, stateStore, logger: silentLogger() });
  const { token } = signToken({
    sub: subject,
    roles: ["service"],
    tokenKind: "service",
    serviceToken: true,
    ownerIssued: true,
    capabilityGrantId: "grant-owner"
  }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  await stateStore.upsertCapabilityGrant({
    id: "grant-owner",
    subject,
    status: "active",
    ownerIssued: true,
    capabilities: ["jobs:claim", "jobs:list", "jobs:preflight", "jobs:submit"],
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokenHash: hashServiceTokenSecret(token),
    issuedBy: subject
  });
  const request = { method: "GET", headers: { authorization: `Bearer ${token}` } };
  const session = await middleware(request, new URL("http://localhost/jobs/preflight"));
  assert.equal(session.wallet.toLowerCase(), subject);
  assert.deepEqual(session.capabilities, ["jobs:claim", "jobs:list", "jobs:preflight", "jobs:submit"]);

  await stateStore.upsertCapabilityGrant({
    ...(await stateStore.getCapabilityGrant("grant-owner")),
    status: "revoked"
  });
  await assert.rejects(
    () => middleware(request, new URL("http://localhost/jobs/preflight")),
    (error) => error instanceof AuthenticationError && error.code === "service_token_revoked"
  );

  await stateStore.upsertCapabilityGrant({
    ...(await stateStore.getCapabilityGrant("grant-owner")),
    status: "active",
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    tokenExpiresAt: new Date(Date.now() - 1000).toISOString()
  });
  await assert.rejects(
    () => middleware(request, new URL("http://localhost/jobs/preflight")),
    (error) => error instanceof AuthenticationError && error.code === "service_token_expired"
  );

  await stateStore.upsertCapabilityGrant({
    ...(await stateStore.getCapabilityGrant("grant-owner")),
    status: "active",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokenHash: hashServiceTokenSecret("different-secret")
  });
  await assert.rejects(
    () => middleware(request, new URL("http://localhost/jobs/preflight")),
    (error) => error instanceof AuthenticationError && error.code === "service_token_invalid"
  );
});

test("lastUsedAt touch cannot undo an owner or admin revoke", async () => {
  const subject = "0xffffffffffffffffffffffffffffffffffffffff";
  const stateStore = new MemoryStateStore();
  const authConfig = {
    jwtBackend: "hmac",
    secrets: [LONG_SECRET],
    signingSecret: LONG_SECRET,
    permissive: false,
    strict: true
  };
  const { token } = signToken({
    sub: subject,
    roles: ["service"],
    tokenKind: "service",
    serviceToken: true,
    ownerIssued: true,
    capabilityGrantId: "grant-race"
  }, {
    secret: LONG_SECRET,
    expiresInSeconds: 60
  });
  const activeGrant = {
    id: "grant-race",
    subject,
    status: "active",
    ownerIssued: true,
    capabilities: ["jobs:claim", "jobs:list", "jobs:preflight", "jobs:submit"],
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    tokenHash: hashServiceTokenSecret(token),
    issuedBy: subject
  };

  for (const revokedBy of [subject, "0x1111111111111111111111111111111111111111"]) {
    await stateStore.upsertCapabilityGrant(activeGrant);
    const stale = await stateStore.getCapabilityGrant("grant-race");
    await stateStore.upsertCapabilityGrant({
      ...stale,
      status: "revoked",
      revokedAt: new Date().toISOString(),
      revokedBy
    });
    await stateStore.touchCapabilityGrantLastUsedIfActive("grant-race", new Date().toISOString());
    const afterTouch = await stateStore.getCapabilityGrant("grant-race");
    assert.equal(afterTouch.status, "revoked");
    assert.equal(afterTouch.revokedBy, revokedBy);

    const middleware = createAuthMiddleware({ authConfig, stateStore, logger: silentLogger() });
    await assert.rejects(
      () => middleware(
        { method: "GET", headers: { authorization: `Bearer ${token}` } },
        new URL("http://localhost/jobs/preflight")
      ),
      (error) => error instanceof AuthenticationError && error.code === "service_token_revoked"
    );
  }
});
