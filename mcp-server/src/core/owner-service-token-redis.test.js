import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { RedisStateStore } from "./state-store.js";
import { ownerServiceTokenLockId, withOwnerServiceTokenWalletLock } from "./owner-service-token-lock.js";

const redisUrl = process.env.VERIFY_RESERVATION_TEST_REDIS_URL;

async function withRedisStore(t, run) {
  const store = new RedisStateStore(redisUrl, `owner-service-token-test:${randomUUID()}`);
  t.after(async () => {
    if (store.client?.isOpen) {
      await store.client.quit();
    }
  });
  await store.connect();
  await run(store);
}

test("real Redis Lua guard does not revive a revoked capability grant", {
  skip: !redisUrl,
  timeout: 10_000
}, async (t) => {
  await withRedisStore(t, async (store) => {
    await store.upsertCapabilityGrant({
      id: "grant-lua-revoke",
      subject: "0x1111111111111111111111111111111111111111",
      status: "active",
      capabilities: ["jobs:list"],
      issuedAt: "2026-01-01T00:00:00.000Z",
      ownerIssued: true
    });
    await store.upsertCapabilityGrant({
      id: "grant-lua-revoke",
      subject: "0x1111111111111111111111111111111111111111",
      status: "revoked",
      capabilities: ["jobs:list"],
      issuedAt: "2026-01-01T00:00:00.000Z",
      ownerIssued: true,
      revokedAt: "2026-01-02T00:00:00.000Z"
    });
    const touched = await store.touchCapabilityGrantLastUsedIfActive(
      "grant-lua-revoke",
      "2026-01-03T00:00:00.000Z"
    );
    assert.equal(touched.status, "revoked");
    assert.equal(touched.lastUsedAt, undefined);
    const stored = await store.getCapabilityGrant("grant-lua-revoke");
    assert.equal(stored.status, "revoked");
    assert.equal(stored.lastUsedAt, undefined);
  });
});

test("real Redis Lua guard updates lastUsedAt only while the grant stays active", {
  skip: !redisUrl,
  timeout: 10_000
}, async (t) => {
  await withRedisStore(t, async (store) => {
    await store.upsertCapabilityGrant({
      id: "grant-lua-active",
      subject: "0x1111111111111111111111111111111111111111",
      status: "active",
      capabilities: ["jobs:list"],
      issuedAt: "2026-01-01T00:00:00.000Z",
      ownerIssued: true
    });
    const touched = await store.touchCapabilityGrantLastUsedIfActive(
      "grant-lua-active",
      "2026-01-03T00:00:00.000Z"
    );
    assert.equal(touched.status, "active");
    assert.equal(touched.lastUsedAt, "2026-01-03T00:00:00.000Z");
  });
});

test("real Redis claim lock is exclusive and owner-checked", {
  skip: !redisUrl,
  timeout: 10_000
}, async (t) => {
  await withRedisStore(t, async (store) => {
    const lockId = ownerServiceTokenLockId("0x1111111111111111111111111111111111111111");
    assert.equal(await store.acquireClaimLock(lockId, "owner-a", 5), true);
    assert.equal(await store.acquireClaimLock(lockId, "owner-b", 5), false);
    assert.equal(await store.extendClaimLock(lockId, "owner-b", 5), false);
    assert.equal(await store.extendClaimLock(lockId, "owner-a", 5), true);
    await store.releaseClaimLock(lockId, "owner-b");
    assert.equal(await store.acquireClaimLock(lockId, "owner-b", 5), false);
    await store.releaseClaimLock(lockId, "owner-a");
    assert.equal(await store.acquireClaimLock(lockId, "owner-b", 5), true);
  });
});

test("real Redis wallet lock renews past the original TTL", {
  skip: !redisUrl,
  timeout: 10_000
}, async (t) => {
  await withRedisStore(t, async (store) => {
    const subject = "0x1111111111111111111111111111111111111111";
    let secondAcquiredDuringHold = false;
    const held = withOwnerServiceTokenWalletLock({
      stateStore: store,
      sessionSubject: subject,
      ttlSeconds: 1,
      operation: async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_400));
        secondAcquiredDuringHold = await store.acquireClaimLock(
          ownerServiceTokenLockId(subject),
          "intruder",
          1
        );
        return "held";
      }
    });
    assert.equal(await held, "held");
    assert.equal(secondAcquiredDuringHold, false);
  });
});
