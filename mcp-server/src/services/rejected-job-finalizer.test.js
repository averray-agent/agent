import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { id } from "ethers";
import { BlockchainGateway } from "../blockchain/gateway.js";
import { MemoryStateStore } from "../core/state-store.js";
import { PlatformService } from "../core/platform-service.js";
import { createProductHealthSnapshotProvider } from "../core/health-capability.js";
import { RejectedJobFinalizer, loadRejectedJobFinalizerConfig } from "./rejected-job-finalizer.js";

async function fixture({ n = 1, job = {}, timestamp = 4701, paused = false, dryRun = false, race, fail, ...config } = {}) {
  const store = new MemoryStateStore();
  const jobs = new Map();
  const sends = [], simulations = [], receipts = [], logs = [];
  for (let i = 0; i < n; i++) {
    const key = id("job" + i);
    jobs.set(key, { state: 4, contractLayout: "rc1", escrowAddress: "current", poster: "BANK", asset: "usd",
      rejectedAt: 100, rewardRaw: "1100000", releasedRaw: "100000", claimStakeRaw: "22", claimFeeRaw: "33", ...job });
    await store.upsertSession({ sessionId: "session" + i, jobId: "logical" + i, chainJobId: key, status: "rejected",
      rejectedAt: "2020-01-01T00:00:00Z" });
  }
  const send = async key => {
    assert.equal(sends.length, receipts.length);
    assert.equal(simulations.at(-1), key);
    sends.push(key);
    if (race === "send") {
      jobs.get(key).state = 6;
      throw new Error("closed");
    }
    return { hash: "tx-" + key };
  };
  send.staticCall = async key => {
    simulations.push(key);
    if (race === "simulate") jobs.get(key).state = 6;
    if (race === "simulate" || (fail === "simulation" && simulations.length === 1)) throw new Error("reverted");
  };
  const gateway = Object.assign(Object.create(BlockchainGateway.prototype), {
    config: { escrowCoreAddress: "current", supportedAssets: [{ symbol: "USDC", address: "usd" }] },
    signer: { getAddress: async () => "bank" },
    provider: { getBlock: async tag => { assert.equal(tag, "latest"); return { timestamp }; } },
    policyContract: { paused: async () => {
      if (paused === "error") throw new Error("unavailable");
      return typeof paused === "function" ? paused() : paused;
    } },
    escrowContract: { DISPUTE_WINDOW: async () => 1000n, finalizeRejectedJob: send },
    readEscrowJob: async key => ({ ...jobs.get(key) }),
    waitForTransaction: async (tx, stage, key) => {
      receipts.push([tx.hash, stage, key]);
      if (fail !== "postcondition") jobs.get(key).state = 6;
    }
  });
  const service = new RejectedJobFinalizer(gateway, store, { enabled: true, dryRun, ...config,
    logger: { info: fields => logs.push(fields) } });
  return { service, store, jobs, sends, simulations, receipts, logs };
}

test("disabled by default, only explicit false enables writes, both deployment templates simulate", async () => {
  assert.deepEqual(loadRejectedJobFinalizerConfig(), { enabled: false, dryRun: true, intervalMs: 3600000,
    maxJobsPerRun: 5, graceSeconds: 3600 });
  assert.equal(loadRejectedJobFinalizerConfig({ REJECTED_JOB_FINALIZER_DRY_RUN: "0" }).dryRun, true);
  assert.deepEqual(loadRejectedJobFinalizerConfig({ REJECTED_JOB_FINALIZER_ENABLED: "true",
    REJECTED_JOB_FINALIZER_DRY_RUN: "false", REJECTED_JOB_FINALIZER_INTERVAL_MS: "20000",
    REJECTED_JOB_FINALIZER_MAX_JOBS_PER_RUN: "2", REJECTED_JOB_FINALIZER_GRACE_SECONDS: "12" }),
  { enabled: true, dryRun: false, intervalMs: 20000, maxJobsPerRun: 2, graceSeconds: 12 });
  for (const file of ["backend", "backend.mainnet"]) {
    const env = readFileSync(new URL("../../../deploy/" + file + ".env.template", import.meta.url), "utf8");
    for (const line of ["ENABLED=true", "DRY_RUN=true", "INTERVAL_MS=3600000", "MAX_JOBS_PER_RUN=5", "GRACE_SECONDS=3600"]) {
      assert.ok(env.split("\n").includes("REJECTED_JOB_FINALIZER_" + line));
    }
  }
  const f = await fixture({ enabled: false });
  await f.service.runOnce();
  assert.deepEqual(f.sends, []);
});

test("only current signer rejections beyond chain window plus grace may reach simulation", async () => {
  for (const [options, reason] of [
    ...[1000, 1100, 4699, 4700].map(timestamp => [{ timestamp }, "window_active"]),
    [{ timestamp: null }, "time_unreadable"],
    ...[3, 5, 1, 2, 7].map(state => [{ job: { state } }, "not_rejected"]),
    [{ job: { state: 6 } }, "already_closed"], [{ job: { poster: "other" } }, "external_poster"],
    [{ job: { escrowAddress: "older" } }, "legacy_escrow"], [{ job: { contractLayout: "v1" } }, "legacy_escrow"],
    [{ job: { rejectedAt: 0 } }, "missing_rejection"], [{ paused: true }, "paused"],
    [{ paused: null }, "policy_unreadable"], [{ paused: "error" }, "policy_unreadable"]
  ]) {
    const f = await fixture({ ...options, n: 2 });
    const run = await f.service.runOnce(new Date("2099-01-01"));
    assert.equal(run.counts[reason], options.paused !== undefined ? 1 : 2, JSON.stringify(options));
    assert.deepEqual(f.simulations, []);
    assert.deepEqual(f.sends, []);
  }
});

test("policy is read again for each transaction and stops the remaining run", async () => {
  let reads = 0;
  const f = await fixture({ n: 3, paused: () => ++reads > 1 });
  assert.equal((await f.service.runOnce()).counts.paused, 1);
  assert.equal(f.sends.length, 1);
});

test("dry run scans old pages, deduplicates, simulates beyond cap and exposes totals to admin", async () => {
  const f = await fixture({ n: 7, dryRun: true });
  const blocked = await fixture({ dryRun: true, paused: true });
  assert.equal((await blocked.service.runOnce()).counts.paused, 1);
  await f.store.upsertSession({ sessionId: "dup", chainJobId: id("job1"), status: "rejected" });
  for (let i = 0; i < 101; i++) {
    await f.store.upsertSession({ sessionId: "new" + i, jobId: "new" + i, status: "submitted" });
  }
  const run = await f.service.runOnce();
  assert.deepEqual(run.counts, { dry_run: 7 });
  assert.equal(run.eligibleCount, 7);
  assert.equal(run.eligibleUsdc, "7.0");
  assert.equal(new Set(f.simulations).size, 7);
  assert.deepEqual(f.sends, []);
  const platform = new PlatformService([], new Map(), new Map(), new Map(), undefined, f.store);
  platform.rejectedJobFinalizer = f.service;
  const admin = (await platform.getAdminStatus()).rejectedJobFinalizer;
  assert.equal(admin.enabled, true);
  assert.equal(admin.dryRun, true);
  assert.deepEqual(admin.lastRun, run);
});

test("cap counts actual attempts, waits for receipts and never adds a settlement", async () => {
  const f = await fixture({ n: 7 });
  const health = async () => (await createProductHealthSnapshotProvider({ stateStore: f.store, getRewardBankHealth: async () => ({}) })()).settlement;
  const before = await health();
  const run = await f.service.runOnce();
  assert.deepEqual(run.counts, { closed: 5, capped: 2 });
  assert.equal(f.sends.length, 5);
  assert.deepEqual(f.receipts, f.sends.map(key => ["tx-" + key, "finalizeRejectedJob", key]));
  assert.deepEqual(f.logs, f.sends.map(jobId => ({ jobId, txHash: "tx-" + jobId, asset: "usd",
    rewardReturnedRaw: "1000000", stakeSlashedRaw: "22", feeSlashedRaw: "33" })));
  const after = await health();
  for (const field of ["settled24h", "paidSettled24h"]) {
    assert.equal(before[field], 0);
    assert.equal(after[field], before[field]);
  }
  assert.ok((await f.store.listRecentSessions()).every(s => s.status === "rejected"));
});

test("simulation failure skips only that job and a receipt without Closed is an error", async () => {
  const f = await fixture({ n: 2, fail: "simulation" });
  assert.deepEqual((await f.service.runOnce()).counts, { simulation_failed: 1, closed: 1 });
  assert.deepEqual(f.sends, [f.simulations[1]]);
  const g = await fixture({ fail: "postcondition" });
  const run = await g.service.runOnce();
  assert.equal(run.errors[0].reason, "not_closed");
  assert.equal(run.closed, 0);
  assert.deepEqual(g.logs, []);
});

test("permissionless close during simulation or submission is benign and never retried", async () => {
  for (const race of ["simulate", "send"]) {
    const f = await fixture({ race });
    for (let i = 0; i < 2; i++) {
      const run = await f.service.runOnce();
      assert.deepEqual(run.counts, { already_closed: 1 });
      assert.deepEqual(run.errors, []);
    }
    assert.equal(f.simulations.length, 1);
    assert.equal(f.sends.length, Number(race === "send"));
  }
});
