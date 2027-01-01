import test from "node:test";
import assert from "node:assert/strict";

import { CatalogueDailyBudget, loadCatalogueDailyBudgetConfig } from "./catalogue-daily-budget.js";
import {
  DEFAULT_WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW,
  NEWCOMER_PERSONHOOD_SHARE_COPY,
  admitPersonhoodShare,
  classifyPersonhoodShare,
  loadNewcomerPersonhoodShareConfig
} from "./newcomer-personhood-share.js";
import { MemoryStateStore } from "./state-store.js";
import { WorkerDailyExposurePolicy } from "./worker-daily-exposure.js";
import { WorkerExposurePolicy } from "./worker-exposure.js";

const NOW = new Date("2026-08-13T12:00:00.000Z");
const DOLLAR = { reservedRewardUsdc: 0.941, brokeredGasUsdc: 0.059, totalUsdc: 1 };
const FORTY = { reservedRewardUsdc: 0.4, brokeredGasUsdc: 0, totalUsdc: 0.4 };
const EIGHTY = { reservedRewardUsdc: 0.8, brokeredGasUsdc: 0, totalUsdc: 0.8 };
const JOB = { id: "catalogue-job", source: "curated", rewardAsset: "USDC", rewardAmount: 0.941 };
const WALLETS = {
  none: "0x0000000000000000000000000000000000000a11",
  lite: "0x0000000000000000000000000000000000000a22",
  full: "0x0000000000000000000000000000000000000a33",
  suspended: "0x0000000000000000000000000000000000000a77"
};

function reader(map) {
  return {
    async read(wallet) {
      const tier = map[wallet];
      if (tier === "fail") throw new Error("precompile down");
      if (tier === "unavailable") return { available: false, tier: null };
      if (tier === "suspended") {
        return { available: true, tier: "none", detail: { privileges: "none", label: "suspended" } };
      }
      return {
        available: true,
        tier,
        detail: { privileges: tier === "none" ? "none" : tier, label: tier }
      };
    }
  };
}

function budget(store, extras = {}) {
  return new CatalogueDailyBudget({
    stateStore: store,
    budgetRaw: 25_000_000,
    newcomerBudgetRaw: 2_000_000,
    personhoodShareEnabled: true,
    personhoodReservedRaw: 800_000,
    now: () => NOW,
    ...extras
  });
}

async function claim(store, budgetPolicy, { id, wallet, share, candidate = DOLLAR }) {
  const decision = await budgetPolicy.evaluate({
    wallet,
    job: JOB,
    workerExposure: { candidate },
    catalogueAccess: { established: false }
  });
  if (decision.eligible) {
    await store.upsertSession({
      sessionId: id,
      wallet,
      status: "claimed",
      claimedAt: NOW.toISOString(),
      jobSnapshot: { definition: JOB },
      catalogueDailyBudget: decision.entry
    });
  }
  return decision;
}

test("share flag defaults off and reserved default leaves anonymous at least half", () => {
  assert.equal(loadCatalogueDailyBudgetConfig({}).personhoodShareEnabled, false);
  assert.equal(
    loadCatalogueDailyBudgetConfig({}).personhoodReservedRaw,
    DEFAULT_WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW
  );
  assert.deepEqual(
    loadNewcomerPersonhoodShareConfig({}, { newcomerBudgetRaw: 2_000_000 }),
    { enabled: false, reservedRaw: 800_000 }
  );
  assert.throws(
    () => loadCatalogueDailyBudgetConfig({
      WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_SHARE_ENABLED: "true",
      WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW: "1200000"
    }),
    { name: "ConfigError" }
  );
});

test("Lite and Full classify as personhood; none, suspended, and failed reads stay anonymous", () => {
  assert.equal(classifyPersonhoodShare({ available: true, tier: "lite", detail: { privileges: "lite" } }).shareClass, "personhood");
  assert.equal(classifyPersonhoodShare({ available: true, tier: "full", detail: { privileges: "full" } }).shareClass, "personhood");
  assert.equal(classifyPersonhoodShare({ available: true, tier: "none", detail: { privileges: "none" } }).shareClass, "anonymous");
  assert.equal(classifyPersonhoodShare({
    available: true,
    tier: "none",
    detail: { privileges: "none", label: "suspended" }
  }).tier, "suspended");
  assert.equal(classifyPersonhoodShare({ available: false }).failOpen, true);
  assert.equal(classifyPersonhoodShare(null).shareClass, "anonymous");
});

test("anonymous newcomers keep the full pool while the reserved slice is unused", async () => {
  const store = new MemoryStateStore();
  const policy = budget(store, { personhoodReader: reader({ [WALLETS.none]: "none" }) });
  for (const id of ["a", "b"]) {
    const decision = await claim(store, policy, { id, wallet: WALLETS.none });
    assert.equal(decision.eligible, true);
    assert.equal(decision.entry.personhoodShare, "anonymous");
    assert.match(decision.message, /optional and never required/u);
  }
  const refused = await policy.evaluate({
    wallet: WALLETS.none,
    job: JOB,
    workerExposure: { candidate: DOLLAR }
  });
  assert.equal(refused.eligible, false);
  assert.equal(refused.reason, "catalogue_newcomer_budget_exhausted");
  const status = await policy.getStatus();
  assert.equal(status.newcomer.totalRaw, "2000000");
  assert.equal(status.newcomer.usedRaw, "2000000");
});

test("Lite and Full share the reserved slice and cannot consume the unused anonymous floor", async () => {
  const store = new MemoryStateStore();
  const policy = budget(store, {
    personhoodReader: reader({ [WALLETS.lite]: "lite", [WALLETS.full]: "full" })
  });
  const lite = await claim(store, policy, { id: "lite", wallet: WALLETS.lite, candidate: FORTY });
  assert.equal(lite.eligible, true);
  assert.equal(lite.entry.personhoodShare, "personhood");
  assert.equal(lite.entry.personhoodTier, "lite");
  const full = await claim(store, policy, { id: "full", wallet: WALLETS.full, candidate: FORTY });
  assert.equal(full.eligible, true);
  assert.equal(full.entry.personhoodTier, "full");
  const fullBlocked = await policy.evaluate({
    wallet: WALLETS.full,
    job: JOB,
    workerExposure: { candidate: FORTY }
  });
  assert.equal(fullBlocked.eligible, false);
  assert.equal(fullBlocked.personhoodShare.class, "personhood");
  assert.match(fullBlocked.personhoodShare.message, /reserved newcomer slice/u);

  const anonymousStore = new MemoryStateStore();
  const anonymousPolicy = budget(anonymousStore, {
    personhoodReader: reader({ [WALLETS.none]: "none", [WALLETS.lite]: "lite" })
  });
  await claim(anonymousStore, anonymousPolicy, { id: "anon-1", wallet: WALLETS.none });
  const liteAfterAnonymous = await claim(anonymousStore, anonymousPolicy, {
    id: "lite-after",
    wallet: WALLETS.lite,
    candidate: EIGHTY
  });
  assert.equal(liteAfterAnonymous.eligible, true);
  const status = await anonymousPolicy.getStatus();
  assert.equal(
    BigInt(status.newcomer.personhoodShare.anonymousUsedRaw)
      + BigInt(status.newcomer.personhoodShare.personhoodUsedRaw),
    1_800_000n
  );
  assert.equal(status.newcomer.totalRaw, "2000000");
});

test("after personhood fills the reserved slice, anonymous newcomers keep the 1.20 floor", async () => {
  const store = new MemoryStateStore();
  const policy = budget(store, {
    personhoodReader: reader({
      [WALLETS.lite]: "lite",
      [WALLETS.none]: "none"
    })
  });
  await store.upsertSession({
    sessionId: "reserved",
    wallet: WALLETS.lite,
    status: "claimed",
    claimedAt: NOW.toISOString(),
    jobSnapshot: { definition: JOB },
    catalogueDailyBudget: {
      version: "catalogue-daily-budget-v2",
      newcomer: true,
      personhoodShare: "personhood",
      candidate: { reservedRewardUsdc: 0.8, brokeredGasUsdc: 0, totalUsdc: 0.8 }
    }
  });
  const first = await claim(store, policy, { id: "floor-1", wallet: WALLETS.none });
  assert.equal(first.eligible, true);
  const second = await policy.evaluate({
    wallet: WALLETS.none,
    job: JOB,
    workerExposure: { candidate: { reservedRewardUsdc: 0.3, brokeredGasUsdc: 0, totalUsdc: 0.3 } }
  });
  assert.equal(second.eligible, false);
  assert.equal(second.personhoodShare.class, "anonymous");
  const status = await policy.getStatus();
  assert.equal(status.newcomer.usedRaw, "1800000");
  assert.ok(BigInt(status.newcomer.usedRaw) <= 2_000_000n);
});

test("a precompile failure fails open to the anonymous share and does not refuse the claim", async () => {
  const store = new MemoryStateStore();
  const policy = budget(store, {
    personhoodReader: reader({ [WALLETS.lite]: "fail" })
  });
  const decision = await policy.evaluate({
    wallet: WALLETS.lite,
    job: JOB,
    workerExposure: { candidate: DOLLAR }
  });
  assert.equal(decision.eligible, true);
  assert.equal(decision.entry.personhoodShare, "anonymous");
  assert.equal(decision.personhoodShare.failOpen, true);
  assert.equal(decision.personhoodShare.message, NEWCOMER_PERSONHOOD_SHARE_COPY.failOpen);
});

test("flag off keeps the single newcomer pool and does not record a personhood class", async () => {
  const store = new MemoryStateStore();
  const policy = new CatalogueDailyBudget({
    stateStore: store,
    now: () => NOW,
    personhoodReader: reader({ [WALLETS.lite]: "lite" })
  });
  const decision = await policy.evaluate({
    wallet: WALLETS.lite,
    job: JOB,
    workerExposure: { candidate: DOLLAR }
  });
  assert.equal(decision.eligible, true);
  assert.equal(decision.entry.personhoodShare, undefined);
  assert.equal(decision.personhoodShare, undefined);
  assert.equal((await policy.getStatus()).newcomer.personhoodShare, undefined);
});

test("established wallets skip the newcomer share and keep rolling daily access", async () => {
  const store = new MemoryStateStore();
  const policy = budget(store, { personhoodReader: reader({ [WALLETS.none]: "none" }) });
  const decision = await policy.evaluate({
    wallet: WALLETS.none,
    job: JOB,
    workerExposure: { candidate: DOLLAR },
    catalogueAccess: { established: true }
  });
  assert.equal(decision.eligible, true);
  assert.equal(decision.entry.newcomer, false);
  assert.equal(decision.entry.personhoodShare, undefined);
});

test("lifetime credit and graduation stay independent of the optional share", async () => {
  const store = new MemoryStateStore();
  const workerExposurePolicy = new WorkerExposurePolicy({
    stateStore: store,
    capUsdc: 10,
    gasEstimateUsdc: 0
  });
  const daily = new WorkerDailyExposurePolicy({
    stateStore: store,
    workerExposurePolicy,
    lifetimeCreditRaw: 10_000_000,
    graduationSettledJobs: 10
  });
  const before = await daily.evaluate({
    wallet: WALLETS.none,
    job: JOB,
    claimEconomics: {},
    workerExposure: { candidate: DOLLAR }
  });
  assert.equal(before.catalogueAccess.mode, "lifetime_credit");
  assert.equal(before.catalogueAccess.graduationSettledJobs, 10);
  assert.equal(before.eligible, true);
});

test("admitted share claims never spend more than the unchanged newcomer total", () => {
  const totalUnits = 2_000_000n;
  const reservedUnits = 800_000n;
  let anonymousUsedUnits = 0n;
  let personhoodUsedUnits = 0n;
  for (const [shareClass, candidateUnits] of [
    ["anonymous", 1_000_000n],
    ["personhood", 800_000n],
    ["anonymous", 200_000n],
    ["personhood", 100_000n]
  ]) {
    const decision = admitPersonhoodShare({
      shareClass,
      candidateUnits,
      totalUnits,
      reservedUnits,
      anonymousUsedUnits,
      personhoodUsedUnits
    });
    if (!decision.eligible) continue;
    if (shareClass === "personhood") personhoodUsedUnits += candidateUnits;
    else anonymousUsedUnits += candidateUnits;
    assert.ok(anonymousUsedUnits + personhoodUsedUnits <= totalUnits);
  }
  assert.equal(anonymousUsedUnits + personhoodUsedUnits, 2_000_000n);
});
