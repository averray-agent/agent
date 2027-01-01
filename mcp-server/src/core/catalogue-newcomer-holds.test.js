import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { CatalogueDailyBudget } from "./catalogue-daily-budget.js";
import { CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON } from "./catalogue-newcomer-holds.js";
import { JobExecutionService } from "./job-execution-service.js";
import { PlatformService } from "./platform-service.js";
import { MemoryStateStore, RedisStateStore } from "./state-store.js";
import { WorkerDailyExposurePolicy } from "./worker-daily-exposure.js";
import { WorkerExposurePolicy } from "./worker-exposure.js";
import { EventBus } from "./event-bus.js";

const HOLDER = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const OTHER = "0x2222222222222222222222222222222222222222";
const FILLER = "0x3333333333333333333333333333333333333333";
const ADMIN = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
const HOLDER_LOWER = HOLDER.toLowerCase();

function makeJob(overrides = {}) {
  return {
    id: "held-job",
    category: "review",
    tier: "starter",
    rewardAsset: "USDC",
    rewardAmount: 1,
    verifierMode: "benchmark",
    verifierConfig: {
      version: 1,
      handler: "benchmark",
      requiredKeywords: ["summary", "findings", "risk_level"],
      minimumMatches: 2
    },
    outputSchemaRef: "schema://jobs/pr-review-findings-output",
    claimTtlSeconds: 3600,
    requiresSponsoredGas: true,
    onboardingWaiverEligible: true,
    lifecycle: { status: "open" },
    ...overrides
  };
}

function profile(wallet) {
  return {
    wallet,
    preferredCategories: ["review"],
    verifierCompatibility: ["benchmark"],
    preferredRiskLevel: "low",
    capabilities: ["claim_job", "submit_work"],
    supportedProtocols: ["http"],
    minLiquidReserve: 0,
    autoUnwindStrategies: false
  };
}

function account(wallet) {
  return {
    wallet,
    liquid: { USDC: 10 },
    reserved: {},
    strategyAllocated: {},
    collateralLocked: {},
    jobStakeLocked: {},
    debtOutstanding: {}
  };
}

function harness({
  stateStore = new MemoryStateStore(),
  now = () => new Date("2026-08-13T12:00:00.000Z"),
  jobs = [makeJob(), makeJob({ id: "other-job" }), makeJob({ id: "fill-job" })],
  gasEstimateUsdc = 0,
  newcomerBudgetRaw = 2_000_000
} = {}) {
  const jobMap = new Map(jobs.map((job) => [job.id, job]));
  const getJob = (id) => {
    const job = jobMap.get(id);
    if (!job) {
      const error = new Error(`Unknown job: ${id}`);
      error.code = "job_not_found";
      error.statusCode = 404;
      throw error;
    }
    return job;
  };
  const workerExposurePolicy = new WorkerExposurePolicy({
    stateStore,
    capUsdc: 10,
    gasEstimateUsdc
  });
  const workerDailyExposurePolicy = new WorkerDailyExposurePolicy({
    stateStore,
    workerExposurePolicy,
    budgetRaw: 5_000_000
  });
  const catalogueDailyBudget = new CatalogueDailyBudget({
    stateStore,
    budgetRaw: 5_000_000,
    newcomerBudgetRaw,
    now
  });
  const eventBus = new EventBus({ eventStore: stateStore });
  const wallets = [HOLDER, OTHER, FILLER, ADMIN];
  const service = new PlatformService(
    jobs,
    new Map(wallets.map((wallet) => [wallet, profile(wallet)])),
    new Map(wallets.map((wallet) => [wallet, account(wallet)])),
    new Map(wallets.map((wallet) => [wallet, { skill: 50, reliability: 50, economic: 50, tier: "starter" }])),
    undefined,
    stateStore,
    eventBus,
    undefined,
    undefined,
    workerExposurePolicy,
    workerDailyExposurePolicy,
    catalogueDailyBudget
  );
  const execution = new JobExecutionService(
    stateStore,
    undefined,
    getJob,
    eventBus,
    undefined,
    undefined,
    getJob,
    undefined,
    { workerExposurePolicy, workerDailyExposurePolicy, catalogueDailyBudget }
  );
  return {
    stateStore,
    service,
    execution,
    catalogueDailyBudget,
    eventBus,
    claim: (wallet, jobId) => execution.claimJob(wallet, jobId, "http", `${wallet}:${jobId}:${randomUUID()}`)
  };
}

async function fillNewcomerSlot(h) {
  await h.claim(FILLER, "fill-job");
}

test("create validates ttl, duplicate, job shape, and EIP-55 wallet", async () => {
  const h = harness();
  await assert.rejects(
    () => h.service.createCatalogueNewcomerHold({
      wallet: HOLDER,
      jobId: "held-job",
      ttlSeconds: 172_801,
      reason: "too long"
    }, ADMIN),
    (error) => error.statusCode === 400 && /172800/u.test(error.message)
  );
  await assert.rejects(
    () => h.service.createCatalogueNewcomerHold({
      wallet: HOLDER,
      jobId: "missing-job",
      ttlSeconds: 60,
      reason: "missing"
    }, ADMIN),
    (error) => error.statusCode === 404
  );
  await assert.rejects(
    () => h.service.createCatalogueNewcomerHold({
      wallet: HOLDER,
      jobId: "held-job",
      ttlSeconds: 60,
      reason: "   "
    }, ADMIN),
    (error) => error.statusCode === 400
  );

  const created = await h.service.createCatalogueNewcomerHold({
    wallet: HOLDER_LOWER,
    jobId: "held-job",
    ttlSeconds: 60,
    reason: "reserve next slot"
  }, ADMIN);
  assert.equal(created.wallet, HOLDER);
  assert.equal(created.jobId, "held-job");
  assert.equal(created.status, "active");
  assert.ok(created.holdId);
  assert.ok(created.expiresAt);

  await assert.rejects(
    () => h.service.createCatalogueNewcomerHold({
      wallet: HOLDER,
      jobId: "held-job",
      ttlSeconds: 60,
      reason: "duplicate"
    }, ADMIN),
    (error) => error.statusCode === 409 && error.code === "catalogue_newcomer_hold_exists"
  );
});

test("reservation blocks other newcomers while the holder can claim, then the hold is single-use", async () => {
  const h = harness();
  await fillNewcomerSlot(h);
  const hold = await h.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 3600,
    reason: "pascal hold"
  }, ADMIN);

  const otherPreflight = await h.service.preflightJob(OTHER, "other-job");
  assert.equal(otherPreflight.eligible, false);
  assert.equal(otherPreflight.reason, CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON);
  await assert.rejects(
    () => h.claim(OTHER, "other-job"),
    (error) => error.code === CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON
  );

  const holderPreflight = await h.service.preflightJob(HOLDER, "held-job");
  assert.equal(holderPreflight.eligible, true);
  assert.equal(holderPreflight.newcomerHold.holdId, hold.holdId);
  assert.equal(holderPreflight.newcomerHold.expiresAt, hold.expiresAt);
  const stillActive = await h.service.listCatalogueNewcomerHolds();
  assert.equal(stillActive.holds.length, 1);

  const claimed = await h.claim(HOLDER, "held-job");
  assert.equal(claimed.wallet, HOLDER);
  assert.equal(claimed.claimEconomicsWaived, true);
  assert.equal(claimed.jobSnapshot.definition.requiresSponsoredGas, true);
  assert.equal(claimed.jobSnapshot.definition.onboardingWaiverEligible, true);
  assert.equal((await h.catalogueDailyBudget.getStatus()).newcomer.usedRaw, "2000000");
  assert.equal((await h.service.listCatalogueNewcomerHolds()).holds.length, 0);

  await assert.rejects(
    () => h.claim(OTHER, "other-job"),
    (error) => error.code === "catalogue_newcomer_budget_exhausted"
  );
});

test("holder can claim immediately when capacity already exists and budget stays within 2 USDC", async () => {
  const h = harness();
  await h.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 3600,
    reason: "capacity already free"
  }, ADMIN);
  const claimed = await h.claim(HOLDER, "held-job");
  assert.equal(claimed.status, "claimed");
  const status = await h.catalogueDailyBudget.getStatus();
  assert.equal(status.newcomer.usedRaw, "1000000");
  assert.ok(BigInt(status.newcomer.usedRaw) <= 2_000_000n);
});

test("expiry and revoke release the reservation", async () => {
  let nowMs = Date.parse("2026-08-13T12:00:00.000Z");
  const h = harness({ now: () => new Date(nowMs) });
  await fillNewcomerSlot(h);
  const hold = await h.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 1,
    reason: "short ttl"
  }, ADMIN);
  nowMs += 2_000;
  const afterExpiry = await h.service.preflightJob(OTHER, "other-job");
  assert.equal(afterExpiry.eligible, true);
  const listed = await h.service.listCatalogueNewcomerHolds();
  assert.equal(listed.holds.length, 0);

  const second = harness();
  await fillNewcomerSlot(second);
  const live = await second.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 3600,
    reason: "revoke me"
  }, ADMIN);
  await second.service.revokeCatalogueNewcomerHold(live.holdId, { reason: "no longer needed" }, ADMIN);
  const afterRevoke = await second.service.preflightJob(OTHER, "other-job");
  assert.equal(afterRevoke.eligible, true);
  assert.equal(hold.status, "active");
});

test("create, use, expiry, and revoke write audit events", async () => {
  let nowMs = Date.parse("2026-08-13T12:00:00.000Z");
  const h = harness({ now: () => new Date(nowMs) });
  const created = await h.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 1,
    reason: "audit create"
  }, ADMIN);
  await h.claim(HOLDER, "held-job");

  const expiryHarness = harness({ now: () => new Date(nowMs) });
  await expiryHarness.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 1,
    reason: "audit expiry"
  }, ADMIN);
  nowMs += 2_000;
  await expiryHarness.service.listCatalogueNewcomerHolds();

  const revokeHarness = harness();
  const revoked = await revokeHarness.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 60,
    reason: "audit revoke"
  }, ADMIN);
  await revokeHarness.service.revokeCatalogueNewcomerHold(revoked.holdId, { reason: "done" }, ADMIN);

  await h.eventBus.flush();
  await expiryHarness.eventBus.flush();
  await revokeHarness.eventBus.flush();
  const topics = [
    ...(await h.stateStore.listEventLog({ limit: 100 })).events,
    ...(await expiryHarness.stateStore.listEventLog({ limit: 100 })).events,
    ...(await revokeHarness.stateStore.listEventLog({ limit: 100 })).events
  ].map((event) => event.topic);
  for (const topic of [
    "catalogue.newcomer_hold_created",
    "catalogue.newcomer_hold_used",
    "catalogue.newcomer_hold_expired",
    "catalogue.newcomer_hold_revoked"
  ]) {
    assert.ok(topics.includes(topic), topic);
  }
  const createdEvent = (await h.stateStore.listEventLog({ limit: 100 })).events
    .find((event) => event.topic === "catalogue.newcomer_hold_created");
  assert.equal(createdEvent.data.holdId, created.holdId);
  assert.equal(createdEvent.data.targetWallet, created.wallet);
  assert.equal(createdEvent.data.jobId, "held-job");
  assert.equal(createdEvent.data.reason, "audit create");
  assert.equal(createdEvent.data.expiresAt, created.expiresAt);
  assert.ok(createdEvent.data.adminWallet);
});

test("holder and another claimant racing the last reserved slot cannot exceed 2 USDC", async () => {
  const h = harness();
  await fillNewcomerSlot(h);
  await h.service.createCatalogueNewcomerHold({
    wallet: HOLDER,
    jobId: "held-job",
    ttlSeconds: 3600,
    reason: "race"
  }, ADMIN);

  const outcomes = await Promise.allSettled([
    h.claim(HOLDER, "held-job"),
    h.claim(OTHER, "other-job")
  ]);
  const holder = outcomes[0];
  const other = outcomes[1];
  if (holder.status === "rejected" && holder.reason.code === "catalogue_daily_budget_check_in_progress") {
    await h.claim(HOLDER, "held-job");
  } else {
    assert.equal(holder.status, "fulfilled");
  }
  if (other.status === "fulfilled") {
    assert.fail("the other claimant must not consume reserved newcomer capacity");
  }
  if (other.reason.code === "catalogue_daily_budget_check_in_progress") {
    await assert.rejects(
      () => h.claim(OTHER, "other-job"),
      (error) => error.code === "catalogue_newcomer_budget_exhausted"
        || error.code === CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON
    );
  } else {
    assert.equal(other.reason.code, CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON);
  }
  const status = await h.catalogueDailyBudget.getStatus();
  assert.equal(status.newcomer.usedRaw, "2000000");
  assert.ok(BigInt(status.newcomer.usedRaw) <= 2_000_000n);
});

test("paused, designated, and external jobs cannot be held", async () => {
  const h = harness({
    jobs: [
      makeJob({ id: "paused-job", lifecycle: { status: "paused" } }),
      makeJob({ id: "designated-job", designatedClaimants: [HOLDER] }),
      makeJob({ id: "external-job", source: "external" })
    ]
  });
  for (const jobId of ["paused-job", "designated-job", "external-job"]) {
    await assert.rejects(
      () => h.service.createCatalogueNewcomerHold({
        wallet: HOLDER,
        jobId,
        ttlSeconds: 60,
        reason: "bad job"
      }, ADMIN),
      (error) => error.statusCode === 400
    );
  }
});

test("hold persistence uses the same service-state API on memory and redis stores", async () => {
  const stores = [new MemoryStateStore()];
  const redisUrl = process.env.VERIFY_RESERVATION_TEST_REDIS_URL;
  if (redisUrl) {
    stores.push(new RedisStateStore(redisUrl, `newcomer-holds-test:${randomUUID()}`));
  }
  for (const stateStore of stores) {
    const h = harness({ stateStore });
    const created = await h.service.createCatalogueNewcomerHold({
      wallet: HOLDER,
      jobId: "held-job",
      ttlSeconds: 60,
      reason: "parity"
    }, ADMIN);
    const listed = await h.service.listCatalogueNewcomerHolds({ wallet: HOLDER_LOWER, jobId: "held-job" });
    assert.equal(listed.holds[0].holdId, created.holdId);
    await h.service.revokeCatalogueNewcomerHold(created.holdId, { reason: "parity revoke" }, ADMIN);
    assert.equal((await h.service.listCatalogueNewcomerHolds()).holds.length, 0);
    await stateStore.client?.quit?.();
  }
});
