import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { CatalogueDailyBudget } from "./catalogue-daily-budget.js";
import {
  CATALOGUE_NEWCOMER_QUEUE_HOLD_ACTIVE_REASON,
  CatalogueNewcomerQueue,
  loadCatalogueNewcomerQueueConfig
} from "./catalogue-newcomer-queue.js";
import { JobExecutionService } from "./job-execution-service.js";
import { MemoryStateStore, RedisStateStore } from "./state-store.js";
import { WorkerDailyExposurePolicy } from "./worker-daily-exposure.js";
import { WorkerExposurePolicy } from "./worker-exposure.js";

const WALLET_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const WALLET_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const WALLET_C = "0xcccccccccccccccccccccccccccccccccccccccc";
const START = new Date("2026-08-13T12:00:00.000Z");

function clock(start = START) {
  let now = new Date(start.getTime());
  return {
    now: () => new Date(now.getTime()),
    advance(ms) { now = new Date(now.getTime() + ms); },
    set(value) { now = new Date(value); }
  };
}

function job(id) {
  return { id, source: "curated", rewardAsset: "USDC", rewardAmount: 1, lifecycle: { status: "open", state: "open" } };
}

function exhausted(exposureRaw = "1000000") {
  return {
    eligible: false,
    applies: true,
    status: "exceeded",
    reason: "catalogue_newcomer_budget_exhausted",
    retryAfter: "2026-08-14T12:00:00.000Z",
    candidateExposureRaw: exposureRaw,
    message: "This claim exceeds the shared rolling 24-hour allowance for newcomers."
  };
}

function available(exposureRaw = "1000000") {
  return {
    eligible: true,
    applies: true,
    status: "within_budget",
    reason: "catalogue_daily_budget_within_budget",
    candidateExposureRaw: exposureRaw,
    entry: { version: "catalogue-daily-budget-v2", newcomer: true }
  };
}

function queueFor(store, {
  time = clock(),
  remainingRaw = "0",
  holdSeconds = 1_800,
  entryTtlSeconds = 86_400,
  openJobs = new Set(["job-a", "job-b", "job-c", "race-a", "race-b"])
} = {}) {
  const budget = {
    remainingRaw,
    async getStatus() {
      return { newcomer: { remainingRaw: this.remainingRaw, totalRaw: "2000000" } };
    }
  };
  const queue = new CatalogueNewcomerQueue({
    stateStore: store,
    catalogueDailyBudget: budget,
    enabled: true,
    holdSeconds,
    entryTtlSeconds,
    now: time.now,
    logger: { info() {} },
    isJobOpen: (jobId) => openJobs.has(jobId)
  });
  return { queue, budget, time, openJobs };
}

async function enqueue(queue, wallet, jobId) {
  return queue.apply({
    wallet,
    job: job(jobId),
    budgetDecision: exhausted(),
    catalogueAccess: { established: false },
    workerExposure: { candidate: { totalUsdc: 1 } }
  });
}

test("queue flag defaults off and hold defaults to 30 minutes", () => {
  assert.deepEqual(loadCatalogueNewcomerQueueConfig({}), {
    enabled: false,
    holdSeconds: 1_800,
    entryTtlSeconds: 86_400,
    graduationSettledJobs: 10
  });
  assert.equal(loadCatalogueNewcomerQueueConfig({ WORKER_CATALOGUE_NEWCOMER_QUEUE_ENABLED: "1" }).enabled, true);
  assert.equal(loadCatalogueNewcomerQueueConfig({ WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW: "2000000" }).enabled, false);
});

test("FCFS order is preserved and a wallet keeps a single entry", async () => {
  const { queue } = queueFor(new MemoryStateStore());
  const first = await enqueue(queue, WALLET_A, "job-a");
  const second = await enqueue(queue, WALLET_B, "job-b");
  const again = await enqueue(queue, WALLET_A, "job-c");
  assert.equal(first.catalogueNewcomerQueue.position, 1);
  assert.equal(second.catalogueNewcomerQueue.position, 2);
  assert.equal(again.catalogueNewcomerQueue.position, 1);
  assert.equal(again.catalogueNewcomerQueue.jobId, "job-a");
  assert.equal((await queue.inspect(WALLET_B)).position, 2);
});

test("capacity grant gives the head a hold and refuses everyone else", async () => {
  const ctx = queueFor(new MemoryStateStore());
  await enqueue(ctx.queue, WALLET_A, "job-a");
  await enqueue(ctx.queue, WALLET_B, "job-b");
  ctx.budget.remainingRaw = "1000000";
  const holder = await ctx.queue.apply({
    wallet: WALLET_A,
    job: job("job-a"),
    budgetDecision: available(),
    catalogueAccess: { established: false },
    workerExposure: { candidate: { totalUsdc: 1 } }
  });
  assert.equal(holder.eligible, true);
  assert.equal(holder.catalogueNewcomerQueue.holding, true);
  assert.equal(holder.catalogueNewcomerQueue.position, 1);
  const blocked = await ctx.queue.apply({
    wallet: WALLET_B,
    job: job("job-b"),
    budgetDecision: available(),
    catalogueAccess: { established: false },
    workerExposure: { candidate: { totalUsdc: 1 } }
  });
  assert.equal(blocked.eligible, false);
  assert.equal(blocked.reason, CATALOGUE_NEWCOMER_QUEUE_HOLD_ACTIVE_REASON);
  const outsider = await ctx.queue.apply({
    wallet: WALLET_C,
    job: job("job-c"),
    budgetDecision: available(),
    catalogueAccess: { established: false },
    workerExposure: { candidate: { totalUsdc: 1 } }
  });
  assert.equal(outsider.reason, CATALOGUE_NEWCOMER_QUEUE_HOLD_ACTIVE_REASON);
  assert.equal(outsider.catalogueNewcomerQueue.position, 3);
});

test("hold expiry drops the unused holder and grants the next entry", async () => {
  const ctx = queueFor(new MemoryStateStore(), { holdSeconds: 1_800 });
  await enqueue(ctx.queue, WALLET_A, "job-a");
  await enqueue(ctx.queue, WALLET_B, "job-b");
  ctx.budget.remainingRaw = "1000000";
  await ctx.queue.inspect(WALLET_A);
  assert.equal((await ctx.queue.inspect(WALLET_A)).holding, true);
  ctx.time.advance(1_800_000);
  const next = await ctx.queue.inspect(WALLET_B);
  assert.equal(next.holding, true);
  assert.equal(next.position, 1);
  assert.equal((await ctx.queue.inspect(WALLET_A)).position, null);
});

test("entries expire after the configured TTL", async () => {
  const ctx = queueFor(new MemoryStateStore(), { entryTtlSeconds: 60 });
  await enqueue(ctx.queue, WALLET_A, "job-a");
  ctx.time.advance(60_000);
  assert.equal((await ctx.queue.inspect(WALLET_A)).position, null);
});

test("closed jobs and graduated wallets leave the queue", async () => {
  const store = new MemoryStateStore();
  const ctx = queueFor(store);
  await enqueue(ctx.queue, WALLET_A, "job-a");
  await enqueue(ctx.queue, WALLET_B, "job-b");
  ctx.openJobs.delete("job-a");
  assert.equal((await ctx.queue.inspect(WALLET_A)).position, null);
  assert.equal((await ctx.queue.inspect(WALLET_B)).position, 1);

  for (let index = 0; index < 10; index += 1) {
    await store.upsertSession({
      sessionId: `grad-${index}`,
      jobId: `old-${index}`,
      wallet: WALLET_B,
      status: "resolved",
      claimedAt: "2026-01-01T00:00:00Z",
      verificationSummary: { outcome: "approved" }
    });
  }
  assert.equal((await ctx.queue.inspect(WALLET_B)).position, null);
});

test("holds are single-use and a successful claim frees the next waiter", async () => {
  const ctx = queueFor(new MemoryStateStore());
  await enqueue(ctx.queue, WALLET_A, "job-a");
  await enqueue(ctx.queue, WALLET_B, "job-b");
  ctx.budget.remainingRaw = "1000000";
  await ctx.queue.inspect(WALLET_A);
  await ctx.queue.noteClaimed({ wallet: WALLET_A, jobId: "job-a" });
  ctx.openJobs.delete("job-a");
  ctx.budget.remainingRaw = "0";
  assert.equal((await ctx.queue.inspect(WALLET_A)).holding, false);
  ctx.budget.remainingRaw = "1000000";
  const next = await ctx.queue.inspect(WALLET_B);
  assert.equal(next.holding, true);
});

function executionHarness({ store = new MemoryStateStore(), time = clock(), queueEnabled = true } = {}) {
  const jobs = new Map();
  const getJob = (id) => {
    if (!jobs.has(id)) jobs.set(id, job(id));
    return jobs.get(id);
  };
  const workerExposurePolicy = new WorkerExposurePolicy({ stateStore: store, capUsdc: 10, gasEstimateUsdc: 0 });
  const workerDailyExposurePolicy = new WorkerDailyExposurePolicy({
    stateStore: store,
    workerExposurePolicy,
    budgetRaw: 5_000_000
  });
  const catalogueDailyBudget = new CatalogueDailyBudget({
    stateStore: store,
    budgetRaw: 5_000_000,
    newcomerBudgetRaw: 2_000_000,
    now: time.now
  });
  const queue = new CatalogueNewcomerQueue({
    stateStore: store,
    catalogueDailyBudget,
    enabled: queueEnabled,
    holdSeconds: 1_800,
    entryTtlSeconds: 172_800,
    now: time.now,
    logger: { info() {} },
    getJob,
    isJobOpen: () => true
  });
  const service = new JobExecutionService(
    store,
    undefined,
    getJob,
    undefined,
    undefined,
    undefined,
    getJob,
    undefined,
    { workerExposurePolicy, workerDailyExposurePolicy, catalogueDailyBudget, catalogueNewcomerQueue: queue }
  );
  return {
    store,
    time,
    queue,
    catalogueDailyBudget,
    jobs,
    claim: (wallet, id) => service.claimJob(wallet, id, "http", `${wallet}:${id}:${randomUUID()}`)
  };
}

async function claimAndStamp(h, wallet, id) {
  const session = await h.claim(wallet, id);
  await h.store.upsertSession({ ...session, claimedAt: h.time.now().toISOString() });
  return session;
}

test("the rolling 2 USDC newcomer total stays conserved while the queue is active", async () => {
  const h = executionHarness();
  await claimAndStamp(h, WALLET_A, "fill-a");
  await claimAndStamp(h, WALLET_B, "fill-b");
  assert.equal((await h.catalogueDailyBudget.getStatus()).newcomer.usedRaw, "2000000");
  await assert.rejects(() => h.claim(WALLET_C, "queued-c"), { code: "catalogue_newcomer_budget_exhausted" });
  const queued = await h.queue.inspect(WALLET_C);
  assert.equal(queued.position, 1);
  assert.equal((await h.catalogueDailyBudget.getStatus()).newcomer.totalRaw, "2000000");
  assert.equal((await h.catalogueDailyBudget.getStatus()).newcomer.usedRaw, "2000000");

  h.time.advance(24 * 60 * 60 * 1_000 + 1);
  const holder = await h.queue.apply({
    wallet: WALLET_C,
    job: job("queued-c"),
    budgetDecision: available(),
    catalogueAccess: { established: false },
    workerExposure: { candidate: { totalUsdc: 1 } }
  });
  assert.equal(holder.eligible, true);
  await assert.rejects(() => h.claim(WALLET_A, "skip-a"), { code: CATALOGUE_NEWCOMER_QUEUE_HOLD_ACTIVE_REASON });
  const claimed = await claimAndStamp(h, WALLET_C, "queued-c");
  assert.equal(claimed.wallet, WALLET_C);
  const status = await h.catalogueDailyBudget.getStatus();
  assert.equal(status.newcomer.totalRaw, "2000000");
  assert.equal(status.newcomer.usedRaw, "1000000");
  assert.ok(BigInt(status.newcomer.usedRaw) <= 2_000_000n);
});

test("two claims at a hold boundary cannot both consume the same capacity", async () => {
  const h = executionHarness();
  await claimAndStamp(h, WALLET_A, "fill-a");
  await claimAndStamp(h, WALLET_B, "fill-b");
  await assert.rejects(() => h.claim(WALLET_C, "hold-c"), { code: "catalogue_newcomer_budget_exhausted" });
  await assert.rejects(() => h.claim(WALLET_A, "hold-a"), { code: "catalogue_newcomer_budget_exhausted" });
  h.time.advance(24 * 60 * 60 * 1_000 + 1);
  await h.queue.inspect(WALLET_C);
  assert.equal((await h.queue.inspect(WALLET_C)).holding, true);
  h.time.advance(1_800_000);

  const outcomes = await Promise.allSettled([
    h.claim(WALLET_C, "hold-c"),
    h.claim(WALLET_A, "hold-a")
  ]);
  const successes = outcomes.filter((outcome) => outcome.status === "fulfilled");
  assert.ok(successes.length <= 1);
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status !== "rejected") continue;
    if (outcome.reason?.code !== "catalogue_daily_budget_check_in_progress") continue;
    const wallet = index === 0 ? WALLET_C : WALLET_A;
    const jobId = index === 0 ? "hold-c" : "hold-a";
    try {
      successes.push({ status: "fulfilled", value: await h.claim(wallet, jobId) });
    } catch (error) {
      assert.notEqual(error.code, undefined);
    }
  }
  assert.equal(successes.length, 1);
  assert.equal(successes[0].value.wallet, WALLET_A);
  const status = await h.catalogueDailyBudget.getStatus();
  assert.equal(status.newcomer.usedRaw, "1000000");
  assert.equal(status.newcomer.totalRaw, "2000000");
});

test("disabled queue leaves newcomer refusals unchanged", async () => {
  const h = executionHarness({ queueEnabled: false });
  await claimAndStamp(h, WALLET_A, "fill-a");
  await claimAndStamp(h, WALLET_B, "fill-b");
  await assert.rejects(() => h.claim(WALLET_C, "no-queue"), (error) => {
    assert.equal(error.code, "catalogue_newcomer_budget_exhausted");
    assert.equal(error.details.catalogueNewcomerQueue, undefined);
    return true;
  });
});

const redisUrl = process.env.CATALOGUE_QUEUE_TEST_REDIS_URL
  ?? process.env.VERIFY_RESERVATION_TEST_REDIS_URL;

test("Redis queue document round-trips through a stub client", async () => {
  const redis = new RedisStateStore("redis://unused", "newcomer-queue-stub");
  const values = new Map();
  redis.connect = async () => {};
  redis.client = {
    async get(key) { return values.get(key) ?? null; },
    async set(key, value) { values.set(key, value); }
  };
  const memory = new MemoryStateStore();
  const record = {
    version: 1,
    entries: [{ wallet: WALLET_A, jobId: "job-a", exposureRaw: "1000000", enqueuedAt: START.toISOString(), expiresAt: "2026-08-14T12:00:00.000Z" }],
    hold: null
  };
  for (const store of [memory, redis]) {
    await store.putCatalogueNewcomerQueue(record);
    const loaded = await store.getCatalogueNewcomerQueue();
    assert.equal(loaded.entries[0].wallet, WALLET_A);
    loaded.entries[0].wallet = WALLET_B;
    assert.equal((await store.getCatalogueNewcomerQueue()).entries[0].wallet, WALLET_A);
  }
});

test("Redis queue grant and consume stay atomic with memory parity", {
  skip: redisUrl ? false : "set CATALOGUE_QUEUE_TEST_REDIS_URL or VERIFY_RESERVATION_TEST_REDIS_URL",
  timeout: 15_000
}, async (t) => {
  const store = new RedisStateStore(redisUrl, `newcomer-queue-test:${randomUUID()}`);
  t.after(async () => {
    await store.client?.quit?.().catch(() => {});
  });
  await store.getCatalogueNewcomerQueue();

  const memory = queueFor(new MemoryStateStore());
  const redis = queueFor(store);
  for (const ctx of [memory, redis]) {
    await enqueue(ctx.queue, WALLET_A, "job-a");
    await enqueue(ctx.queue, WALLET_B, "job-b");
    ctx.budget.remainingRaw = "1000000";
  }

  const grants = await Promise.all([
    redis.queue.inspect(WALLET_A),
    redis.queue.inspect(WALLET_B)
  ]);
  const holders = grants.filter((snapshot) => snapshot.holding);
  assert.equal(holders.length, 1);
  assert.equal(holders[0].position, 1);

  const memoryHead = await memory.queue.inspect(WALLET_A);
  const redisHead = await redis.queue.inspect(WALLET_A);
  assert.equal(memoryHead.holding, redisHead.holding);
  assert.equal(memoryHead.position, redisHead.position);

  await redis.queue.noteClaimed({ wallet: WALLET_A, jobId: "job-a" });
  redis.openJobs.delete("job-a");
  const after = await redis.queue.inspect(WALLET_B);
  assert.equal(after.holding, true);
});
