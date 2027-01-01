import { randomUUID } from "node:crypto";
import { getAddress, isAddress } from "ethers";

import { ConflictError, NotFoundError, ValidationError } from "./errors.js";
import { isExternalJob } from "./external-job-lifecycle.js";
import { isDesignatedJob } from "./designated-claimants.js";
import { decimalToBaseUnits, formatBaseUnits } from "./platform-service-helpers.js";

export const CATALOGUE_NEWCOMER_HOLD_INDEX_SCOPE = "catalogue-newcomer-holds";
export const CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON = "catalogue_newcomer_capacity_reserved";
export const CATALOGUE_NEWCOMER_HOLD_TTL_MAX_SECONDS = 172_800;
export const CATALOGUE_DAILY_BUDGET_LOCK_ID = "catalogue-daily-budget:global";
const CATALOGUE_DAILY_BUDGET_LOCK_TTL_SECONDS = 15 * 60;
const USDC_DECIMALS = 6;
const DEFAULT_GAS_ESTIMATE_USDC = 0.059;

export function catalogueNewcomerHoldScope(holdId) {
  return `catalogue-newcomer-hold:${String(holdId ?? "").trim()}`;
}

export function createCatalogueNewcomerHolds({
  stateStore,
  now = () => new Date(),
  eventBus = undefined,
  workerExposurePolicy = undefined,
  getJobDefinition = undefined,
  newcomerBudgetRaw = 2_000_000
} = {}) {
  return new CatalogueNewcomerHolds({
    stateStore,
    now,
    eventBus,
    workerExposurePolicy,
    getJobDefinition,
    newcomerBudgetRaw
  });
}

export class CatalogueNewcomerHolds {
  constructor({
    stateStore,
    now = () => new Date(),
    eventBus = undefined,
    workerExposurePolicy = undefined,
    getJobDefinition = undefined,
    newcomerBudgetRaw = 2_000_000
  } = {}) {
    if (typeof stateStore?.getServiceState !== "function"
      || typeof stateStore?.upsertServiceState !== "function") {
      throw new ValidationError("Catalogue newcomer holds require durable service-state storage.");
    }
    this.stateStore = stateStore;
    this.now = now;
    this.eventBus = eventBus;
    this.workerExposurePolicy = workerExposurePolicy;
    this.getJobDefinition = getJobDefinition;
    this.newcomerBudgetUnits = BigInt(newcomerBudgetRaw);
  }

  attachRuntime({ eventBus, workerExposurePolicy, getJobDefinition, newcomerBudgetRaw } = {}) {
    if (eventBus) this.eventBus = eventBus;
    if (workerExposurePolicy) this.workerExposurePolicy = workerExposurePolicy;
    if (getJobDefinition) this.getJobDefinition = getJobDefinition;
    if (newcomerBudgetRaw !== undefined) this.newcomerBudgetUnits = BigInt(newcomerBudgetRaw);
  }

  async createHold({ wallet, jobId, ttlSeconds, reason, adminWallet }) {
    return this.withCatalogueLock(async () => {
      const evaluatedAt = asDate(this.now(), "catalogue newcomer hold clock");
      await this.expireDueHolds(evaluatedAt);
      const normalizedWallet = normalizeHoldWallet(wallet);
      const normalizedJobId = requiredText(jobId, "jobId");
      const ttl = normalizeTtlSeconds(ttlSeconds);
      const normalizedReason = requiredText(reason, "reason");
      const job = this.requireOpenCatalogueNewcomerJob(normalizedJobId);
      const reserved = this.reservedExposureForJob(job);
      if (reserved.totalUnits > this.newcomerBudgetUnits) {
        throw new ValidationError(
          "The job's reward plus gas estimate exceeds the rolling 2 USDC newcomer catalogue budget.",
          { jobId: normalizedJobId, reservedTotalRaw: reserved.totalUnits.toString() }
        );
      }
      const existing = await this.findActiveHold(normalizedWallet, normalizedJobId, evaluatedAt);
      if (existing) {
        throw new ConflictError(
          "An active newcomer catalogue hold already exists for this wallet and job.",
          "catalogue_newcomer_hold_exists",
          { holdId: existing.holdId, wallet: existing.wallet, jobId: existing.jobId, expiresAt: existing.expiresAt }
        );
      }
      const hold = {
        holdId: randomUUID(),
        wallet: normalizedWallet,
        jobId: normalizedJobId,
        reservedRewardRaw: reserved.rewardUnits.toString(),
        reservedGasRaw: reserved.gasUnits.toString(),
        reservedTotalRaw: reserved.totalUnits.toString(),
        reservedRewardUsdc: usdcAmount(reserved.rewardUnits),
        reservedGasUsdc: usdcAmount(reserved.gasUnits),
        reservedTotalUsdc: usdcAmount(reserved.totalUnits),
        reason: normalizedReason,
        createdAt: evaluatedAt.toISOString(),
        expiresAt: new Date(evaluatedAt.getTime() + ttl * 1_000).toISOString(),
        createdBy: adminWallet ? normalizeHoldWallet(adminWallet) : undefined,
        status: "active",
        ttlSeconds: ttl
      };
      await this.writeHold(hold);
      await this.addToIndex(hold);
      await this.audit("catalogue.newcomer_hold_created", hold, {
        adminWallet: hold.createdBy,
        reason: hold.reason
      });
      return publicHold(hold);
    });
  }

  async revokeHold(holdId, { reason, adminWallet } = {}) {
    return this.withCatalogueLock(async () => {
      const evaluatedAt = asDate(this.now(), "catalogue newcomer hold clock");
      await this.expireDueHolds(evaluatedAt);
      const normalizedReason = requiredText(reason, "reason");
      const hold = await this.readHold(holdId);
      if (!hold) {
        throw new NotFoundError(`Unknown newcomer catalogue hold: ${holdId}`, "catalogue_newcomer_hold_not_found");
      }
      if (hold.status !== "active") {
        throw new ConflictError(
          `Newcomer catalogue hold ${hold.holdId} is ${hold.status} and cannot be revoked.`,
          "catalogue_newcomer_hold_not_active",
          { holdId: hold.holdId, status: hold.status }
        );
      }
      const revoked = {
        ...hold,
        status: "revoked",
        revokedAt: evaluatedAt.toISOString(),
        revokeReason: normalizedReason,
        revokedBy: adminWallet ? normalizeHoldWallet(adminWallet) : undefined
      };
      await this.writeHold(revoked);
      await this.removeFromIndex(revoked);
      await this.audit("catalogue.newcomer_hold_revoked", revoked, {
        adminWallet: revoked.revokedBy,
        reason: normalizedReason
      });
      return publicHold(revoked);
    });
  }

  async listActiveHolds({ wallet, jobId } = {}) {
    return this.withCatalogueLock(async () => {
      const evaluatedAt = asDate(this.now(), "catalogue newcomer hold clock");
      await this.expireDueHolds(evaluatedAt);
      const holds = await this.readActiveHolds(evaluatedAt);
      const walletFilter = wallet ? normalizeHoldWallet(wallet).toLowerCase() : undefined;
      const jobFilter = typeof jobId === "string" && jobId.trim() ? jobId.trim() : undefined;
      return {
        holds: holds
          .filter((hold) => (!walletFilter || hold.wallet.toLowerCase() === walletFilter)
            && (!jobFilter || hold.jobId === jobFilter))
          .map(publicHold)
      };
    });
  }

  async listActiveHoldsUnlocked(now = asDate(this.now(), "catalogue newcomer hold clock")) {
    await this.expireDueHolds(now);
    return this.readActiveHolds(now);
  }

  async consumeHoldForClaim({ wallet, jobId, sessionId } = {}) {
    const evaluatedAt = asDate(this.now(), "catalogue newcomer hold clock");
    await this.expireDueHolds(evaluatedAt);
    const hold = await this.findActiveHold(normalizeHoldWallet(wallet), requiredText(jobId, "jobId"), evaluatedAt);
    if (!hold) return undefined;
    const used = {
      ...hold,
      status: "used",
      usedAt: evaluatedAt.toISOString(),
      usedBySessionId: sessionId
    };
    await this.writeHold(used);
    await this.removeFromIndex(used);
    await this.audit("catalogue.newcomer_hold_used", used, {
      adminWallet: used.createdBy,
      reason: used.reason,
      sessionId
    });
    return publicHold(used);
  }

  reservationForClaim({ holds, wallet, jobId }) {
    return reservationForClaim({ holds, wallet, jobId });
  }

  requireOpenCatalogueNewcomerJob(jobId) {
    if (typeof this.getJobDefinition !== "function") {
      throw new ValidationError("Catalogue newcomer holds require a job lookup.");
    }
    let job;
    try {
      job = this.getJobDefinition(jobId);
    } catch (error) {
      if (error?.code === "job_not_found" || error?.statusCode === 404) {
        throw new NotFoundError(`Unknown job: ${jobId}`, "job_not_found");
      }
      throw error;
    }
    if (!job) {
      throw new NotFoundError(`Unknown job: ${jobId}`, "job_not_found");
    }
    const lifecycle = job.lifecycle ?? { status: job.lifecycleStatus ?? "open", state: "open" };
    const status = lifecycle.status ?? "open";
    const state = lifecycle.state ?? status;
    if (status !== "open" || state !== "open") {
      throw new ValidationError("Newcomer catalogue holds require an open catalogue job.", {
        jobId,
        lifecycle
      });
    }
    if (isExternalJob(job) || isDesignatedJob(job)) {
      throw new ValidationError(
        "Newcomer catalogue holds apply only to open catalogue jobs that use the shared newcomer budget.",
        { jobId, external: isExternalJob(job), designated: isDesignatedJob(job) }
      );
    }
    return job;
  }

  reservedExposureForJob(job) {
    if (typeof this.workerExposurePolicy?.exposureForDefinition === "function") {
      return this.workerExposurePolicy.exposureForDefinition(job, {
        claimEconomicsWaived: true,
        claimFeeRetainedOnSuccess: false
      });
    }
    const rewardUnits = decimalToBaseUnits(Number(job?.rewardAmount) || 0, USDC_DECIMALS, "reserved reward exposure");
    const gasUnits = decimalToBaseUnits(DEFAULT_GAS_ESTIMATE_USDC, USDC_DECIMALS, "brokered gas estimate");
    return { rewardUnits, gasUnits, totalUnits: rewardUnits + gasUnits };
  }

  async withCatalogueLock(fn) {
    if (typeof this.stateStore.acquireClaimLock !== "function"
      || typeof this.stateStore.releaseClaimLock !== "function") {
      return fn();
    }
    const owner = randomUUID();
    const acquired = await this.stateStore.acquireClaimLock(
      CATALOGUE_DAILY_BUDGET_LOCK_ID,
      owner,
      CATALOGUE_DAILY_BUDGET_LOCK_TTL_SECONDS
    );
    if (acquired === false) {
      throw new ConflictError(
        "Another catalogue claim is updating the operator-wide daily budget. Retry after it finishes.",
        "catalogue_daily_budget_check_in_progress"
      );
    }
    try {
      return await fn();
    } finally {
      await this.stateStore.releaseClaimLock(CATALOGUE_DAILY_BUDGET_LOCK_ID, owner);
    }
  }

  async expireDueHolds(now) {
    const index = await this.readIndex();
    for (const holdId of index.holdIds) {
      const hold = await this.readHold(holdId);
      if (!hold || hold.status !== "active") continue;
      if (Date.parse(hold.expiresAt) > now.getTime()) continue;
      const expired = {
        ...hold,
        status: "expired",
        expiredAt: now.toISOString()
      };
      await this.writeHold(expired);
      await this.removeFromIndex(expired);
      await this.audit("catalogue.newcomer_hold_expired", expired, {
        adminWallet: expired.createdBy,
        reason: expired.reason
      });
    }
  }

  async findActiveHold(wallet, jobId, now) {
    const holds = await this.readActiveHolds(now);
    const keyWallet = wallet.toLowerCase();
    return holds.find((hold) => hold.wallet.toLowerCase() === keyWallet && hold.jobId === jobId);
  }

  async readActiveHolds(now) {
    const index = await this.readIndex();
    const holds = [];
    for (const holdId of index.holdIds) {
      const hold = await this.readHold(holdId);
      if (hold?.status === "active" && Date.parse(hold.expiresAt) > now.getTime()) {
        holds.push(hold);
      }
    }
    return holds;
  }

  async readIndex() {
    const stored = await this.stateStore.getServiceState(CATALOGUE_NEWCOMER_HOLD_INDEX_SCOPE);
    return {
      holdIds: Array.isArray(stored?.holdIds) ? stored.holdIds.map(String) : [],
      activePairs: stored?.activePairs && typeof stored.activePairs === "object" ? { ...stored.activePairs } : {}
    };
  }

  async writeIndex(index) {
    await this.stateStore.upsertServiceState(CATALOGUE_NEWCOMER_HOLD_INDEX_SCOPE, {
      holdIds: [...index.holdIds],
      activePairs: { ...index.activePairs }
    });
  }

  async addToIndex(hold) {
    const index = await this.readIndex();
    if (!index.holdIds.includes(hold.holdId)) index.holdIds.push(hold.holdId);
    index.activePairs[pairKey(hold.wallet, hold.jobId)] = hold.holdId;
    await this.writeIndex(index);
  }

  async removeFromIndex(hold) {
    const index = await this.readIndex();
    index.holdIds = index.holdIds.filter((id) => id !== hold.holdId);
    const key = pairKey(hold.wallet, hold.jobId);
    if (index.activePairs[key] === hold.holdId) delete index.activePairs[key];
    await this.writeIndex(index);
  }

  async readHold(holdId) {
    const id = String(holdId ?? "").trim();
    if (!id) return undefined;
    return this.stateStore.getServiceState(catalogueNewcomerHoldScope(id));
  }

  async writeHold(hold) {
    if (typeof this.stateStore.deleteServiceState === "function") {
      await this.stateStore.deleteServiceState(catalogueNewcomerHoldScope(hold.holdId));
    }
    await this.stateStore.upsertServiceState(catalogueNewcomerHoldScope(hold.holdId), hold);
  }

  async audit(topic, hold, extra = {}) {
    const event = {
      id: `platform-${topic}-${hold.holdId}-${Date.now()}`,
      topic,
      wallet: extra.adminWallet ?? hold.wallet,
      wallets: [extra.adminWallet, hold.wallet].filter(Boolean),
      jobId: hold.jobId,
      timestamp: new Date().toISOString(),
      correlationId: hold.holdId,
      data: {
        adminWallet: extra.adminWallet ?? hold.createdBy ?? null,
        targetWallet: hold.wallet,
        jobId: hold.jobId,
        holdId: hold.holdId,
        reason: extra.reason ?? hold.reason,
        expiresAt: hold.expiresAt,
        status: hold.status,
        ...(extra.sessionId ? { sessionId: extra.sessionId } : {})
      }
    };
    if (this.eventBus?.publish) {
      this.eventBus.publish(event);
      return;
    }
    await this.stateStore.appendEventLog?.(event);
  }
}

export function publicHold(hold) {
  return {
    holdId: hold.holdId,
    wallet: hold.wallet,
    jobId: hold.jobId,
    expiresAt: hold.expiresAt,
    status: hold.status,
    reservedTotalRaw: hold.reservedTotalRaw,
    reservedTotalUsdc: hold.reservedTotalUsdc,
    reason: hold.reason,
    createdAt: hold.createdAt
  };
}

export function reservationForClaim({ holds, wallet, jobId }) {
  const claimant = String(wallet ?? "").trim().toLowerCase();
  const claimedJobId = String(jobId ?? "").trim();
  let reservedUnits = 0n;
  let matchingHold;
  for (const hold of holds) {
    const sameHolder = hold.wallet.toLowerCase() === claimant && hold.jobId === claimedJobId;
    if (sameHolder) {
      matchingHold = hold;
      continue;
    }
    reservedUnits += BigInt(hold.reservedTotalRaw);
  }
  return { reservedUnits, matchingHold };
}

export function applyNewcomerHoldReservation({
  decision,
  holds,
  wallet,
  jobId,
  candidateUnits,
  newcomerUsedUnits,
  newcomerBudgetUnits,
  newcomer = true
}) {
  if (!decision?.applies || !Array.isArray(holds) || holds.length === 0) {
    return decision;
  }
  const { reservedUnits, matchingHold } = reservationForClaim({ holds, wallet, jobId });
  const withHold = matchingHold
    ? {
      ...decision,
      newcomerHold: {
        holdId: matchingHold.holdId,
        wallet: matchingHold.wallet,
        jobId: matchingHold.jobId,
        expiresAt: matchingHold.expiresAt,
        status: matchingHold.status
      }
    }
    : decision;
  if (newcomer !== true || decision.eligible !== true || reservedUnits === 0n) {
    return withHold;
  }
  const remainingUnits = newcomerBudgetUnits > newcomerUsedUnits
    ? newcomerBudgetUnits - newcomerUsedUnits
    : 0n;
  const availableUnits = remainingUnits > reservedUnits ? remainingUnits - reservedUnits : 0n;
  if (candidateUnits <= availableUnits) {
    return withHold;
  }
  return {
    ...withHold,
    eligible: false,
    status: "exceeded",
    reason: CATALOGUE_NEWCOMER_CAPACITY_RESERVED_REASON,
    reservedNewcomerHoldRaw: reservedUnits.toString(),
    reservedNewcomerHold: usdcAmount(reservedUnits),
    availableAfterHoldsRaw: availableUnits.toString(),
    message: "Newcomer catalogue capacity is reserved for an admin hold. This claim would consume the reserved amount. Retry after the hold is used, revoked, or expires, or claim a smaller amount that fits outside the reservation."
  };
}

function normalizeHoldWallet(value) {
  const raw = String(value ?? "").trim();
  if (!isAddress(raw)) {
    throw new ValidationError("wallet must be a valid EVM address.", { wallet: raw });
  }
  return getAddress(raw);
}

function normalizeTtlSeconds(value) {
  const ttl = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > CATALOGUE_NEWCOMER_HOLD_TTL_MAX_SECONDS) {
    throw new ValidationError("ttlSeconds must be an integer from 1 to 172800.", {
      ttlSeconds: value,
      maxTtlSeconds: CATALOGUE_NEWCOMER_HOLD_TTL_MAX_SECONDS
    });
  }
  return ttl;
}

function requiredText(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    throw new ValidationError(`${field} is required.`);
  }
  return text;
}

function pairKey(wallet, jobId) {
  return `${String(wallet).toLowerCase()}:${jobId}`;
}

function usdcAmount(units) {
  return Number(formatBaseUnits(units, USDC_DECIMALS));
}

function asDate(value, field) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${field} is not a valid timestamp`);
  return date;
}
