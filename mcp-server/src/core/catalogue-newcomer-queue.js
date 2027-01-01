import { randomUUID } from "node:crypto";

import { ConfigError } from "./errors.js";
import { isExternalJob } from "./external-job-lifecycle.js";
import { decimalToBaseUnits } from "./platform-service-helpers.js";
import {
  attachStoredVerificationResults,
  isApprovedCatalogueSettlement
} from "./session-settlement.js";
import { DEFAULT_WORKER_GRADUATION_SETTLED_JOBS } from "./worker-daily-exposure.js";

export const CATALOGUE_NEWCOMER_QUEUE_HOLD_ACTIVE_REASON = "catalogue_newcomer_queue_hold_active";
export const CATALOGUE_NEWCOMER_QUEUE_WAITING_REASON = "catalogue_newcomer_queue_waiting";
export const CATALOGUE_NEWCOMER_QUEUE_UNAVAILABLE_REASON = "catalogue_newcomer_queue_unavailable";

export const DEFAULT_WORKER_CATALOGUE_NEWCOMER_QUEUE_HOLD_SECONDS = 1_800;
export const DEFAULT_WORKER_CATALOGUE_NEWCOMER_QUEUE_ENTRY_TTL_SECONDS = 86_400;

const QUEUE_LOCK_ID = "catalogue-newcomer-queue:global";
const QUEUE_LOCK_TTL_SECONDS = 60;
const QUEUE_LOCK_ATTEMPTS = 8;
const USDC_DECIMALS = 6;
const EMPTY_QUEUE = Object.freeze({ version: 1, entries: [], hold: null });

export function loadCatalogueNewcomerQueueConfig(env = process.env) {
  return {
    enabled: env.WORKER_CATALOGUE_NEWCOMER_QUEUE_ENABLED === "1",
    holdSeconds: positiveIntegerConfig(
      env.WORKER_CATALOGUE_NEWCOMER_QUEUE_HOLD_SECONDS,
      DEFAULT_WORKER_CATALOGUE_NEWCOMER_QUEUE_HOLD_SECONDS,
      "WORKER_CATALOGUE_NEWCOMER_QUEUE_HOLD_SECONDS"
    ),
    entryTtlSeconds: positiveIntegerConfig(
      env.WORKER_CATALOGUE_NEWCOMER_QUEUE_ENTRY_TTL_SECONDS,
      DEFAULT_WORKER_CATALOGUE_NEWCOMER_QUEUE_ENTRY_TTL_SECONDS,
      "WORKER_CATALOGUE_NEWCOMER_QUEUE_ENTRY_TTL_SECONDS"
    ),
    graduationSettledJobs: positiveIntegerConfig(
      env.WORKER_GRADUATION_SETTLED_JOBS,
      DEFAULT_WORKER_GRADUATION_SETTLED_JOBS,
      "WORKER_GRADUATION_SETTLED_JOBS"
    )
  };
}

export function createCatalogueNewcomerQueue({
  stateStore,
  catalogueDailyBudget,
  env = process.env,
  config = loadCatalogueNewcomerQueueConfig(env),
  now = () => new Date(),
  logger = console,
  getJob = undefined,
  isJobOpen = undefined
} = {}) {
  return new CatalogueNewcomerQueue({
    stateStore,
    catalogueDailyBudget,
    ...config,
    now,
    logger,
    getJob,
    isJobOpen
  });
}

export class CatalogueNewcomerQueue {
  constructor({
    stateStore,
    catalogueDailyBudget,
    enabled = false,
    holdSeconds = DEFAULT_WORKER_CATALOGUE_NEWCOMER_QUEUE_HOLD_SECONDS,
    entryTtlSeconds = DEFAULT_WORKER_CATALOGUE_NEWCOMER_QUEUE_ENTRY_TTL_SECONDS,
    graduationSettledJobs = DEFAULT_WORKER_GRADUATION_SETTLED_JOBS,
    now = () => new Date(),
    logger = console,
    getJob,
    isJobOpen
  } = {}) {
    if (typeof stateStore?.getCatalogueNewcomerQueue !== "function"
      || typeof stateStore?.putCatalogueNewcomerQueue !== "function"
      || typeof stateStore?.acquireClaimLock !== "function"
      || typeof stateStore?.releaseClaimLock !== "function") {
      throw new ConfigError("The catalogue newcomer queue requires a durable store with claim locks.");
    }
    this.stateStore = stateStore;
    this.catalogueDailyBudget = catalogueDailyBudget;
    this.enabled = enabled === true;
    this.holdSeconds = holdSeconds;
    this.entryTtlSeconds = entryTtlSeconds;
    this.graduationSettledJobs = graduationSettledJobs;
    this.now = now;
    this.logger = logger;
    this.getJob = getJob;
    this.isJobOpen = isJobOpen;
  }

  async apply({
    wallet,
    job,
    budgetDecision,
    catalogueAccess,
    workerExposure
  } = {}) {
    if (!this.enabled || isExternalJob(job) || !budgetDecision || budgetDecision.applies === false) {
      return budgetDecision;
    }
    const normalizedWallet = normalizeWallet(wallet);
    if (!normalizedWallet) return budgetDecision;

    try {
      return await this.withLock(async () => {
        const evaluatedAt = asDate(this.now(), "catalogue newcomer queue clock");
        const state = await this.loadSweptState(evaluatedAt);
        const established = catalogueAccess?.established === true;
        if (established) {
          this.dropWallet(state, normalizedWallet, "graduated", evaluatedAt);
          await this.save(state);
          return budgetDecision;
        }

        await this.maybeGrantHold(state, evaluatedAt);
        const snapshot = this.publicSnapshot(state, normalizedWallet, evaluatedAt);
        const exposureRaw = candidateExposureRaw(workerExposure, budgetDecision);
        const jobId = String(job?.id ?? "");

        if (state.hold && state.hold.wallet === normalizedWallet) {
          if (state.hold.jobId !== jobId) {
            await this.save(state);
            return refuse(budgetDecision, {
              reason: CATALOGUE_NEWCOMER_QUEUE_WAITING_REASON,
              message: "This wallet holds the newcomer claim window for a different job. Claim that job before the hold expires.",
              retryAfter: state.hold.expiresAt,
              evaluatedAt,
              queue: snapshot
            });
          }
          if (budgetDecision.eligible === true) {
            await this.save(state);
            return {
              ...budgetDecision,
              catalogueNewcomerQueue: snapshot
            };
          }
          await this.save(state);
          return withQueue(budgetDecision, snapshot);
        }

        if (state.hold && state.hold.wallet !== normalizedWallet) {
          this.enqueue(state, {
            wallet: normalizedWallet,
            jobId,
            exposureRaw,
            now: evaluatedAt
          });
          const queued = this.publicSnapshot(state, normalizedWallet, evaluatedAt);
          await this.save(state);
          return refuse(budgetDecision, {
            reason: CATALOGUE_NEWCOMER_QUEUE_HOLD_ACTIVE_REASON,
            message: "Another newcomer holds the exclusive claim window for the shared rolling allowance. Retry after that hold expires.",
            retryAfter: state.hold.expiresAt,
            evaluatedAt,
            queue: queued
          });
        }

        if (budgetDecision.eligible !== true && budgetDecision.reason === "catalogue_newcomer_budget_exhausted") {
          this.enqueue(state, {
            wallet: normalizedWallet,
            jobId,
            exposureRaw,
            now: evaluatedAt
          });
          const queued = this.publicSnapshot(state, normalizedWallet, evaluatedAt);
          await this.save(state);
          return withQueue({
            ...budgetDecision,
            message: `${budgetDecision.message} You are in the newcomer claim queue at position ${queued.position} of ${queued.length}.`
          }, queued);
        }

        if (state.entries.length > 0) {
          this.enqueue(state, {
            wallet: normalizedWallet,
            jobId,
            exposureRaw,
            now: evaluatedAt
          });
          await this.maybeGrantHold(state, evaluatedAt);
          const queued = this.publicSnapshot(state, normalizedWallet, evaluatedAt);
          if (state.hold?.wallet === normalizedWallet && budgetDecision.eligible === true) {
            await this.save(state);
            return {
              ...budgetDecision,
              catalogueNewcomerQueue: queued
            };
          }
          await this.save(state);
          return refuse(budgetDecision, {
            reason: CATALOGUE_NEWCOMER_QUEUE_WAITING_REASON,
            message: `The newcomer claim queue is serving earlier wallets first. You are at position ${queued.position} of ${queued.length}.`,
            retryAfter: budgetDecision.retryAfter ?? state.hold?.expiresAt ?? null,
            evaluatedAt,
            queue: queued
          });
        }

        await this.save(state);
        return budgetDecision;
      });
    } catch (error) {
      this.log("queue_apply_failed", { wallet: normalizedWallet, jobId: job?.id, error: error?.message });
      return {
        eligible: false,
        applies: true,
        status: "unknown",
        reason: CATALOGUE_NEWCOMER_QUEUE_UNAVAILABLE_REASON,
        message: "The newcomer claim queue could not be proven. Retry after durable queue reads recover."
      };
    }
  }

  async noteClaimed({ wallet, jobId } = {}) {
    if (!this.enabled) return;
    const normalizedWallet = normalizeWallet(wallet);
    const normalizedJobId = String(jobId ?? "");
    if (!normalizedWallet || !normalizedJobId) return;
    try {
      await this.withLock(async () => {
        const evaluatedAt = asDate(this.now(), "catalogue newcomer queue clock");
        const state = await this.loadSweptState(evaluatedAt);
        if (state.hold?.wallet === normalizedWallet && state.hold?.jobId === normalizedJobId) {
          this.log("hold_consumed", {
            wallet: normalizedWallet,
            jobId: normalizedJobId,
            holdId: state.hold.holdId
          });
          state.hold = null;
        }
        this.dropJob(state, normalizedJobId, "job_claimed", evaluatedAt);
        this.dropWallet(state, normalizedWallet, "claimed", evaluatedAt);
        await this.maybeGrantHold(state, evaluatedAt);
        await this.save(state);
      });
    } catch (error) {
      this.log("queue_claim_cleanup_failed", {
        wallet: normalizedWallet,
        jobId: normalizedJobId,
        error: error?.message
      });
    }
  }

  async inspect(wallet) {
    if (!this.enabled) return { enabled: false };
    return this.withLock(async () => {
      const evaluatedAt = asDate(this.now(), "catalogue newcomer queue clock");
      const state = await this.loadSweptState(evaluatedAt);
      await this.maybeGrantHold(state, evaluatedAt);
      await this.save(state);
      return this.publicSnapshot(state, normalizeWallet(wallet), evaluatedAt);
    });
  }

  async loadSweptState(now) {
    const state = normalizeState(await this.stateStore.getCatalogueNewcomerQueue());
    const kept = [];
    for (const entry of state.entries) {
      if (Date.parse(entry.expiresAt) <= now.getTime()) {
        this.log("entry_expired", { wallet: entry.wallet, jobId: entry.jobId });
        continue;
      }
      if (await this.walletGraduated(entry.wallet)) {
        this.log("entry_dropped", { wallet: entry.wallet, jobId: entry.jobId, reason: "graduated" });
        continue;
      }
      if (!await this.jobStillOpen(entry.jobId)) {
        this.log("entry_dropped", { wallet: entry.wallet, jobId: entry.jobId, reason: "job_closed" });
        continue;
      }
      kept.push(entry);
    }
    state.entries = kept;
    if (state.hold) {
      const holderStillQueued = state.entries.some((entry) => entry.wallet === state.hold.wallet);
      if (!holderStillQueued || Date.parse(state.hold.expiresAt) <= now.getTime()) {
        this.log(Date.parse(state.hold.expiresAt) <= now.getTime() ? "hold_expired" : "hold_dropped", {
          wallet: state.hold.wallet,
          jobId: state.hold.jobId,
          holdId: state.hold.holdId
        });
        if (Date.parse(state.hold.expiresAt) <= now.getTime()) {
          state.entries = state.entries.filter((entry) => entry.wallet !== state.hold.wallet);
        }
        state.hold = null;
      }
    }
    return state;
  }

  async maybeGrantHold(state, now) {
    if (state.hold || state.entries.length === 0) return;
    const remainingRaw = await this.remainingNewcomerRaw();
    while (state.entries.length > 0) {
      const head = state.entries[0];
      if (!await this.jobStillOpen(head.jobId) || await this.walletGraduated(head.wallet)) {
        this.dropWallet(state, head.wallet, "ineligible_head", now);
        continue;
      }
      if (remainingRaw === null || BigInt(head.exposureRaw) > remainingRaw) return;
      state.hold = {
        holdId: randomUUID(),
        wallet: head.wallet,
        jobId: head.jobId,
        grantedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + this.holdSeconds * 1_000).toISOString()
      };
      this.log("hold_granted", {
        wallet: head.wallet,
        jobId: head.jobId,
        holdId: state.hold.holdId,
        expiresAt: state.hold.expiresAt
      });
      return;
    }
  }

  enqueue(state, { wallet, jobId, exposureRaw, now }) {
    if (!wallet || !jobId || exposureRaw == null) return;
    const existing = state.entries.find((entry) => entry.wallet === wallet);
    if (existing) return;
    const entry = {
      wallet,
      jobId,
      exposureRaw: String(exposureRaw),
      enqueuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.entryTtlSeconds * 1_000).toISOString()
    };
    state.entries.push(entry);
    this.log("enqueued", { wallet, jobId, position: state.entries.length });
  }

  dropWallet(state, wallet, reason, now) {
    const before = state.entries.length;
    state.entries = state.entries.filter((entry) => entry.wallet !== wallet);
    if (state.hold?.wallet === wallet) state.hold = null;
    if (state.entries.length !== before) {
      this.log("entry_dropped", { wallet, reason, at: now.toISOString() });
    }
  }

  dropJob(state, jobId, reason, now) {
    const dropped = state.entries.filter((entry) => entry.jobId === jobId);
    state.entries = state.entries.filter((entry) => entry.jobId !== jobId);
    if (state.hold?.jobId === jobId) state.hold = null;
    for (const entry of dropped) {
      this.log("entry_dropped", { wallet: entry.wallet, jobId, reason, at: now.toISOString() });
    }
  }

  publicSnapshot(state, wallet, now) {
    const index = wallet ? state.entries.findIndex((entry) => entry.wallet === wallet) : -1;
    const holding = Boolean(wallet && state.hold?.wallet === wallet);
    return {
      enabled: true,
      length: state.entries.length,
      position: index >= 0 ? index + 1 : null,
      jobId: index >= 0 ? state.entries[index].jobId : (holding ? state.hold.jobId : null),
      holding,
      holdExpiresAt: holding ? state.hold.expiresAt : (state.hold?.expiresAt ?? null),
      holdActive: Boolean(state.hold),
      evaluatedAt: now.toISOString()
    };
  }

  async remainingNewcomerRaw() {
    if (typeof this.catalogueDailyBudget?.getStatus !== "function") return null;
    const status = await this.catalogueDailyBudget.getStatus();
    const remaining = status?.newcomer?.remainingRaw;
    return remaining == null ? null : BigInt(remaining);
  }

  async walletGraduated(wallet) {
    if (typeof this.stateStore.listSessionsByWallet !== "function") return false;
    const sessions = [];
    for (let offset = 0; offset < 10_000; offset += 64) {
      const page = await this.stateStore.listSessionsByWallet(wallet, 64, offset);
      if (!Array.isArray(page) || page.length === 0) break;
      sessions.push(...await attachStoredVerificationResults(this.stateStore, page));
      if (page.length < 64) break;
    }
    return sessions.filter(isApprovedCatalogueSettlement).length >= this.graduationSettledJobs;
  }

  async jobStillOpen(jobId) {
    if (typeof this.isJobOpen === "function") {
      if (this.isJobOpen(jobId) !== true) return false;
    } else if (typeof this.getJob === "function") {
      const job = this.getJob(jobId);
      if (!job) return false;
      const status = job?.lifecycle?.status ?? "open";
      const state = job?.lifecycle?.state ?? "open";
      if (status !== "open" || (state !== "open" && state !== undefined)) return false;
    }
    if (typeof this.stateStore.listSessionsByJob === "function") {
      const sessions = await this.stateStore.listSessionsByJob(jobId, 8, 0);
      if (Array.isArray(sessions) && sessions.some((session) => session && session.status !== "cancelled")) {
        return false;
      }
    }
    return true;
  }

  async save(state) {
    await this.stateStore.putCatalogueNewcomerQueue({
      version: 1,
      entries: state.entries,
      hold: state.hold
    });
  }

  async withLock(fn) {
    const owner = randomUUID();
    for (let attempt = 0; attempt < QUEUE_LOCK_ATTEMPTS; attempt += 1) {
      const acquired = await this.stateStore.acquireClaimLock(QUEUE_LOCK_ID, owner, QUEUE_LOCK_TTL_SECONDS);
      if (acquired !== false) {
        try {
          return await fn();
        } finally {
          await this.stateStore.releaseClaimLock(QUEUE_LOCK_ID, owner);
        }
      }
      await sleep(15 * (attempt + 1));
    }
    throw new Error("catalogue newcomer queue lock unavailable");
  }

  log(action, fields) {
    this.logger?.info?.(
      {
        event: "catalogue_newcomer_queue",
        action,
        ...fields
      },
      "catalogue_newcomer_queue"
    );
  }
}

function refuse(budgetDecision, { reason, message, retryAfter, evaluatedAt, queue }) {
  const retryAfterSeconds = retryAfter
    ? Math.max(0, Math.ceil((Date.parse(retryAfter) - evaluatedAt.getTime()) / 1_000))
    : undefined;
  return {
    ...budgetDecision,
    eligible: false,
    applies: true,
    status: "queued",
    reason,
    message,
    retryAfter: retryAfter ?? budgetDecision.retryAfter ?? null,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    catalogueNewcomerQueue: queue
  };
}

function withQueue(decision, queue) {
  return { ...decision, catalogueNewcomerQueue: queue };
}

function candidateExposureRaw(workerExposure, budgetDecision) {
  if (budgetDecision?.candidateExposureRaw) return String(budgetDecision.candidateExposureRaw);
  const total = workerExposure?.candidate?.totalUsdc;
  if (total == null) return null;
  return decimalToBaseUnits(total, USDC_DECIMALS, "candidate catalogue exposure").toString();
}

function normalizeState(value) {
  const entries = Array.isArray(value?.entries) ? value.entries.map(normalizeEntry).filter(Boolean) : [];
  const hold = value?.hold && typeof value.hold === "object" ? {
    holdId: String(value.hold.holdId ?? ""),
    wallet: normalizeWallet(value.hold.wallet),
    jobId: String(value.hold.jobId ?? ""),
    grantedAt: value.hold.grantedAt,
    expiresAt: value.hold.expiresAt
  } : null;
  return {
    version: 1,
    entries,
    hold: hold?.wallet && hold.jobId && hold.expiresAt ? hold : null
  };
}

function normalizeEntry(entry) {
  const wallet = normalizeWallet(entry?.wallet);
  const jobId = String(entry?.jobId ?? "");
  if (!wallet || !jobId || !entry?.expiresAt) return null;
  return {
    wallet,
    jobId,
    exposureRaw: String(entry.exposureRaw ?? "0"),
    enqueuedAt: entry.enqueuedAt,
    expiresAt: entry.expiresAt
  };
}

function normalizeWallet(wallet) {
  const value = String(wallet ?? "").trim().toLowerCase();
  return value || null;
}

function positiveIntegerConfig(value, fallback, field) {
  const candidate = value === undefined || value === null || value === "" ? fallback : value;
  const parsed = Number(candidate);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${field} must be a positive integer.`, { field, value: candidate });
  }
  return parsed;
}

function asDate(value, field) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${field} is not a valid timestamp`);
  return date;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function emptyCatalogueNewcomerQueue() {
  return { version: 1, entries: [], hold: null };
}

export { EMPTY_QUEUE };
