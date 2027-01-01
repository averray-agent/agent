import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { Wallet, hexlify } from "ethers";
import { loadAuthConfig } from "./config.js";
import { buildSiweMessage } from "./siwe.js";
import { createAuthRoutes } from "../protocols/http/auth-routes.js";
import { MemoryStateStore } from "../core/state-store.js";
import { buildBadgeFromSession } from "../core/badge-metadata.js";
import { buildRunReceipt } from "../core/run-receipt.js";
import { CreditBookDoorService } from "../services/credit-book-door.js";

const { ed25519PairFromSeed, ed25519Sign, encodeAddress } = createRequire(import.meta.url)("@polkadot/util-crypto");
const app = "https://app.averray.com";
const api = "api.averray.com";
const env = {
  JWT_BACKEND: "hmac", AUTH_JWT_SECRETS: randomBytes(32).toString("hex"),
  AUTH_DOMAIN: api, AUTH_CHAIN_ID: "420420419", CORS_ALLOWED_ORIGINS: "https://cors.test"
};

function harness(origins = app + ", http://localhost:3100") {
  const authConfig = loadAuthConfig({ ...env, AUTH_SIWE_APP_ORIGINS: origins });
  const route = createAuthRoutes({
    authConfig, stateStore: new MemoryStateStore(), authCapabilities: { resolveCapabilities: () => [] },
    rateLimitConfig: {}, clientIp: () => "local", enforceLimit: async () => {},
    readJsonBody: request => request.body,
    respond: (res, status, body) => { assert.equal(status, 200); res.body = body; }
  });
  async function post(pathname, body, origin) {
    const response = {};
    await route({ request: { method: "POST", headers: origin ? { origin } : {}, body }, response, pathname });
    return response.body;
  }
  return {
    authConfig,
    nonce: (wallet, origin) => post("/auth/nonce", { wallet }, origin),
    verify: async (message, signer) => post("/auth/verify", { message, signature: await signer.signMessage(message) })
  };
}

test("startup accepts only exact HTTPS origins or local HTTP, with no CORS inheritance", () => {
  assert.deepEqual(loadAuthConfig(env).siweAppOrigins, []);
  for (const value of ["*", "https://*.test", app + "/", app + "/login", app + "?x", app + "#x",
    "http://app.averray.com", "http://localhost.test", "ftp://localhost", app + ",bad"]) {
    assert.throws(() => harness(value), /AUTH_SIWE_APP_ORIGINS/);
  }
});

test("only exact configured Origins change any nonce response fields", async () => {
  const { nonce } = harness();
  const { address } = Wallet.createRandom();
  for (const origin of [undefined, "https://unknown.test", "https://cors.test", app + ".evil.test",
    "http://app.averray.com", app + ":8443", app + "/", app.toUpperCase(), "null"]) {
    const result = await nonce(address, origin);
    assert.equal(result.domain, api);
    assert.equal(result.message, buildSiweMessage({ ...result, address, domain: api,
      uri: "https://" + api, expirationTime: result.expiresAt }));
  }
  assert.equal((await harness("").nonce(address, app)).domain, api);
  const local = await nonce(address, "http://localhost:3100");
  assert.equal(local.domain, "localhost:3100");
  assert.ok(local.message.includes("URI: http://localhost:3100\n"));
});

test("app nonce and verification round-trip for both EVM and SS58, including replay protection", async () => {
  const { nonce, verify } = harness();
  const pair = ed25519PairFromSeed(randomBytes(32));
  const native = { address: encodeAddress(pair.publicKey, 0),
    signMessage: message => hexlify(ed25519Sign(new TextEncoder().encode(message), pair)) };
  for (const signer of [Wallet.createRandom(), native]) {
    const result = await nonce(signer.address, app);
    assert.equal(result.domain, "app.averray.com");
    assert.ok(result.message.startsWith("app.averray.com wants you to sign in"));
    assert.ok(result.message.includes("URI: " + app + "\n"));
    const signed = await verify(result.message, signer);
    assert.equal(signed.wallet, signer === native ? signer.address : signer.address.toLowerCase());
    await assert.rejects(verify(result.message, signer), { code: "invalid_nonce" });
  }
});

test("app domain and URI must be an allowed pair, with chain, time and nonce owner enforced", async () => {
  const { nonce, verify } = harness();
  const signer = Wallet.createRandom();
  const { message, expiresAt } = await nonce(signer.address, app);
  for (const changed of [
    message.replace("app.averray.com", "other.test"),
    message.replace(app, app + "/login"), message.replace(app, "http://localhost:3100"),
    message.replace(app, "https://" + api)
  ]) await assert.rejects(verify(changed, signer), { code: "siwe_domain_mismatch" });
  await assert.rejects(verify(message.replace("Chain ID: 420420419", "Chain ID: 1"), signer), { code: "siwe_chain_mismatch" });
  await assert.rejects(verify(message.replace(expiresAt, new Date(0).toISOString()), signer), { code: "siwe_expired" });
  const other = Wallet.createRandom();
  await assert.rejects(verify(message.replace(signer.address, other.address), other), { code: "nonce_wallet_mismatch" });
  const legacy = await nonce(signer.address);
  assert.ok((await verify(legacy.message.replace("https://" + api, "https://agent.test/custom"), signer)).token);
});

test("app issuance leaves badge, receipt and credit consent on the API host in both profiles", async () => {
  for (const profile of ["backend", "backend.mainnet"]) {
    const config = readFileSync(new URL("../../../deploy/" + profile + ".env.template", import.meta.url), "utf8");
    const { authConfig, nonce } = harness(config.match(/^AUTH_SIWE_APP_ORIGINS=(.+)$/m)?.[1] ?? "");
    const { address } = Wallet.createRandom();
    assert.equal((await nonce(address, app)).domain, "app.averray.com");
    assert.equal(authConfig.domain, api);
    const publicBaseUrl = config.match(/^PUBLIC_BASE_URL=(.+)$/m)[1];
    const time = new Date().toISOString();
    const input = { context: { publicBaseUrl },
      session: { sessionId: "example", jobId: "task", wallet: address.toLowerCase(),
        claimedAt: time, submittedAt: time, resolvedAt: time, category: "coding", rewardAmount: 1 },
      verification: { outcome: "approved", handler: "github_pr", handlerVersion: 1, reasonCode: "OK" } };
    assert.equal(buildBadgeFromSession(input).averray.metadataURI, "https://" + api + "/badges/example");
    assert.equal(buildRunReceipt(input).canonicalUrl, "https://" + api + "/badges/example/run");
    const credit = new CreditBookDoorService({ siweDomain: authConfig.domain, publicBaseUrl });
    assert.equal(credit.siweDomain, api);
    assert.equal(credit.consentUri, "https://" + api + "/credit/consent");
  }
});
