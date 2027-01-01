import assert from "node:assert/strict";
import test from "node:test";

import { ValidationError } from "./errors.js";
import {
  assertRequestedSubjectMatchesSession,
  hashServiceTokenSecret,
  loadOwnerServiceTokenConfig,
  normalizeOwnerServiceTokenCapabilities,
  normalizeOwnerServiceTokenTtlSeconds,
  OWNER_SERVICE_TOKEN_DEFAULT_CAPABILITIES,
  serviceTokenHashMatches
} from "./owner-service-tokens.js";

const OWNER = "0x3333333333333333333333333333333333333333";
const OTHER = "0x4444444444444444444444444444444444444444";

test("owner token capabilities default to the four jobs caps and reject everything else", () => {
  assert.deepEqual(
    normalizeOwnerServiceTokenCapabilities(undefined),
    [...OWNER_SERVICE_TOKEN_DEFAULT_CAPABILITIES].sort()
  );
  assert.deepEqual(
    normalizeOwnerServiceTokenCapabilities(["jobs:claim", "session:read", "jobs:list"]),
    ["jobs:claim", "jobs:list", "session:read"]
  );
  for (const capability of ["account:read", "payments:send", "admin:status", "jobs:*", "*"]) {
    assert.throws(
      () => normalizeOwnerServiceTokenCapabilities([capability]),
      (error) => error instanceof ValidationError
    );
  }
});

test("owner token TTL defaults to 7 days and rejects anything above 30 days", () => {
  const config = loadOwnerServiceTokenConfig({});
  assert.equal(config.defaultTtlSeconds, 7 * 24 * 60 * 60);
  assert.equal(config.maxTtlSeconds, 30 * 24 * 60 * 60);
  assert.equal(normalizeOwnerServiceTokenTtlSeconds({}, config), 7 * 24 * 60 * 60);
  assert.equal(normalizeOwnerServiceTokenTtlSeconds({ ttlDays: 30 }, config), 30 * 24 * 60 * 60);
  assert.throws(
    () => normalizeOwnerServiceTokenTtlSeconds({ ttlDays: 31 }, config),
    (error) => error instanceof ValidationError && /hard maximum/u.test(error.message)
  );
});

test("owner token subject must equal the session wallet after normalisation", () => {
  assert.equal(
    assertRequestedSubjectMatchesSession("0x3333333333333333333333333333333333333333", OWNER),
    OWNER
  );
  assert.equal(
    assertRequestedSubjectMatchesSession("0x3333333333333333333333333333333333333333".toUpperCase().replace("0X", "0x"), OWNER),
    OWNER
  );
  assert.throws(
    () => assertRequestedSubjectMatchesSession(OTHER, OWNER),
    (error) => error instanceof ValidationError && error.details?.reason === "owner_service_token_subject_mismatch"
  );
});

test("service token secrets are stored as hashes and compared in constant time", () => {
  const secret = "owner-service-token-secret";
  const hash = hashServiceTokenSecret(secret);
  assert.equal(hash.length, 64);
  assert.equal(serviceTokenHashMatches(secret, hash), true);
  assert.equal(serviceTokenHashMatches("other-secret", hash), false);
  assert.equal(hash.includes(secret), false);
});
