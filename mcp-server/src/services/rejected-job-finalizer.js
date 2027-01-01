import { formatUnits } from "ethers";
import { GuardedSchedulerLoop, schedulerRunTimeoutMs, summaryErrorsOutcome } from "./guarded-scheduler-loop.js";

const REJECTED = 4;
const CLOSED = 6;

export function loadRejectedJobFinalizerConfig(env = {}) {
  const positive = (value, fallback) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
  return {
    enabled: env.REJECTED_JOB_FINALIZER_ENABLED === "true",
    dryRun: env.REJECTED_JOB_FINALIZER_DRY_RUN !== "false",
    intervalMs: positive(env.REJECTED_JOB_FINALIZER_INTERVAL_MS, 3600000),
    maxJobsPerRun: positive(env.REJECTED_JOB_FINALIZER_MAX_JOBS_PER_RUN, 5),
    graceSeconds: positive(env.REJECTED_JOB_FINALIZER_GRACE_SECONDS, 3600)
  };
}

export class RejectedJobFinalizer {
  constructor(gateway, stateStore, options = {}) {
    this.gateway = gateway;
    this.stateStore = stateStore;
    const { enabled, dryRun, intervalMs, maxJobsPerRun, graceSeconds, logger = console } =
      { ...loadRejectedJobFinalizerConfig(), ...options };
    this.config = { enabled, dryRun, intervalMs, maxJobsPerRun, graceSeconds };
    this.enabled = enabled;
    this.running = false;
    this.logger = logger;
    this.loop = new GuardedSchedulerLoop({
      host: this, name: "rejected-job-finalizer", intervalMs, logger,
      runTimeoutMs: schedulerRunTimeoutMs(intervalMs),
      runOnce: now => this.runOnce(now),
      evaluateOutcome: summary => summaryErrorsOutcome(summary, "finalization_errors")
    });
  }

  start() {
    if (!this.enabled || this.running) return;
    this.running = true;
    void this.loop.runOnceAndSchedule();
  }

  stop() {
    this.running = false;
    this.loop.stop();
  }

  getStatus() {
    return { ...this.config, running: this.running, lastRun: this.lastRun, ...this.loop.getStatus() };
  }

  async *candidates() {
    const seen = new Set();
    for (let offset = 0; ; offset += 100) {
      const page = await this.stateStore.listRecentSessions(100, offset);
      for (const session of page) {
        if (session.status !== "rejected") continue;
        const id = this.gateway.toJobId(session.chainJobId ?? session.jobId).toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        yield id;
      }
      if (page.length < 100) break;
    }
  }

  current(job) {
    const address = this.gateway.config.escrowCoreAddress;
    return Boolean(address && job.contractLayout === "rc1" && job.escrowAddress?.toLowerCase() === address.toLowerCase());
  }

  async runOnce(now = new Date()) {
    const run = { startedAt: now.toISOString(), counts: {}, eligibleCount: 0, eligibleUsdcRaw: "0",
      sent: 0, closed: 0, errors: [] };
    const count = reason => { run.counts[reason] = (run.counts[reason] ?? 0) + 1; };
    if (!this.enabled) count("disabled");
    else {
      for await (const id of this.candidates()) {
        let reason;
        try {
          reason = await this.processJob(id, run);
        } catch {
          reason = "read_failed";
          run.errors.push({ jobId: id, reason });
        }
        count(reason);
        if (reason === "paused" || reason === "policy_unreadable") break;
      }
    }
    run.eligibleUsdc = formatUnits(run.eligibleUsdcRaw, 6);
    run.finishedAt = new Date().toISOString();
    this.lastRun = run;
    return run;
  }

  async processJob(id, run) {
    const g = this.gateway;
    const job = await g.readEscrowJob(id);
    if (!this.current(job)) return "legacy_escrow";
    if (job.state === CLOSED) return "already_closed";
    if (job.state !== REJECTED) return "not_rejected";
    const signer = await g.signer.getAddress();
    if (!signer || job.poster?.toLowerCase() !== signer.toLowerCase()) return "external_poster";
    if (!Number.isSafeInteger(job.rejectedAt) || job.rejectedAt <= 0) return "missing_rejection";
    const window = await g.getDisputeWindowSeconds();
    const block = await g.provider.getBlock("latest");
    if (!Number.isSafeInteger(window) || window <= 0 || !Number.isSafeInteger(block?.timestamp)) return "time_unreadable";
    if (block.timestamp <= job.rejectedAt + window + this.config.graceSeconds) return "window_active";
    let paused;
    try { paused = await g.policyContract.paused(); } catch { return "policy_unreadable"; }
    if (paused !== false) return paused === true ? "paused" : "policy_unreadable";
    const reward = BigInt(job.rewardRaw) - BigInt(job.releasedRaw);
    try {
      await g.escrowContract.finalizeRejectedJob.staticCall(id);
    } catch {
      return this.checkRace(id, run, "simulation_failed");
    }
    run.eligibleCount++;
    if (g.resolveAssetSymbol(job.asset) === "USDC") {
      run.eligibleUsdcRaw = String(BigInt(run.eligibleUsdcRaw) + reward);
    }
    if (this.config.dryRun) return "dry_run";
    // Charge attempts, including uncertain broadcasts, against the send cap.
    if (run.sent >= this.config.maxJobsPerRun) return "capped";
    run.sent++;
    let txHash;
    try {
      txHash = await g.finalizeRejectedJob(id);
    } catch {
      return this.checkRace(id, run, "transaction_failed");
    }
    const after = await g.readEscrowJob(id);
    if (!this.current(after) || after.state !== CLOSED) {
      run.errors.push({ jobId: id, txHash, reason: "not_closed" });
      return "not_closed";
    }
    run.closed++;
    this.logger.info({ jobId: id, txHash, asset: job.asset, rewardReturnedRaw: String(reward),
      stakeSlashedRaw: job.claimStakeRaw, feeSlashedRaw: job.claimFeeRaw }, "rejected_job.closed");
    return "closed";
  }

  async checkRace(id, run, reason) {
    const after = await this.gateway.readEscrowJob(id);
    if (this.current(after) && after.state === CLOSED) return "already_closed";
    run.errors.push({ jobId: id, reason });
    return reason;
  }
}
