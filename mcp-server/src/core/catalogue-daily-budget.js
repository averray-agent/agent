import { ConfigError } from "./errors.js";
import { isExternalJob } from "./external-job-lifecycle.js";
import {
  PERSONHOOD_SHARE_ANONYMOUS,
  PERSONHOOD_SHARE_PERSONHOOD,
  admitPersonhoodShare,
  classifyPersonhoodShare,
  loadNewcomerPersonhoodShareConfig,
  personhoodShareMessage,
  personhoodShareStatus
} from "./newcomer-personhood-share.js";
import { decimalToBaseUnits, formatBaseUnits } from "./platform-service-helpers.js";

export const DEFAULT_WORKER_CATALOGUE_GLOBAL_DAILY_BUDGET_RAW = 25_000_000;
export const CATALOGUE_DAILY_BUDGET_EXHAUSTED_REASON = "catalogue_daily_budget_exhausted";
export const CATALOGUE_DAILY_BUDGET_UNAVAILABLE_REASON = "catalogue_daily_budget_unavailable";

export const DEFAULT_WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW = 2_000_000;
const ENTRY_VERSION = "catalogue-daily-budget-v2";
const LEGACY_VERSION = "catalogue-daily-budget-v1";
const USDC_DECIMALS = 6;
const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1_000;

export function loadCatalogueDailyBudgetConfig(env = process.env) {
  const newcomerBudgetRaw = nonNegativeIntegerConfig(
    env.WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW,
    DEFAULT_WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW,
    "WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW"
  );
  const personhoodShare = loadNewcomerPersonhoodShareConfig(env, { newcomerBudgetRaw });
  return {
    newcomerBudgetRaw,
    budgetRaw: nonNegativeIntegerConfig(
      env.WORKER_CATALOGUE_GLOBAL_DAILY_BUDGET_RAW,
      DEFAULT_WORKER_CATALOGUE_GLOBAL_DAILY_BUDGET_RAW,
      "WORKER_CATALOGUE_GLOBAL_DAILY_BUDGET_RAW"
    ),
    personhoodShareEnabled: personhoodShare.enabled,
    personhoodReservedRaw: personhoodShare.reservedRaw
  };
}

export function createCatalogueDailyBudget({
  stateStore,
  env = process.env,
  config = loadCatalogueDailyBudgetConfig(env),
  personhoodReader = undefined,
  now = () => new Date()
} = {}) {
  return new CatalogueDailyBudget({ stateStore, ...config, personhoodReader, now });
}

export class CatalogueDailyBudget {
  constructor({
    stateStore,
    budgetRaw = DEFAULT_WORKER_CATALOGUE_GLOBAL_DAILY_BUDGET_RAW,
    newcomerBudgetRaw = DEFAULT_WORKER_CATALOGUE_NEWCOMER_DAILY_BUDGET_RAW,
    personhoodShareEnabled = false,
    personhoodReservedRaw = 800_000,
    personhoodReader = undefined,
    now = () => new Date()
  } = {}) {
    if (typeof stateStore?.listRecentSessions !== "function") {
      throw new ConfigError("The catalogue daily budget requires global session pagination.");
    }
    if (typeof stateStore?.acquireClaimLock !== "function"
      || typeof stateStore?.releaseClaimLock !== "function") {
      throw new ConfigError("The catalogue daily budget requires a durable global claim lock.");
    }
    this.stateStore = stateStore;
    this.budgetUnits = nonNegativeRawUnits(budgetRaw, "catalogue global daily budget");
    this.newcomerUnits = nonNegativeRawUnits(newcomerBudgetRaw, "catalogue newcomer daily budget");
    this.personhoodShareEnabled = personhoodShareEnabled === true;
    this.personhoodReservedUnits = nonNegativeRawUnits(
      personhoodReservedRaw,
      "catalogue newcomer personhood reserved share"
    );
    if (this.personhoodShareEnabled) {
      loadNewcomerPersonhoodShareConfig({
        WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_SHARE_ENABLED: "true",
        WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW: this.personhoodReservedUnits.toString()
      }, { newcomerBudgetRaw: Number(this.newcomerUnits) });
    }
    this.personhoodReader = personhoodReader;
    this.now = now;
  }

  async getStatus() {
    const evaluatedAt = asDate(this.now(), "catalogue daily budget clock");
    const current = await this.currentExposure(evaluatedAt);
    return {
      status: "ok",
      windowSeconds: ROLLING_WINDOW_MS / 1_000,
      evaluatedAt: evaluatedAt.toISOString(),
      ...poolStatus(this.budgetUnits, current),
      newcomer: {
        ...poolStatus(this.newcomerUnits, current.newcomer),
        ...(this.personhoodShareEnabled
          ? {
            personhoodShare: personhoodShareStatus({
              enabled: true,
              reservedUnits: this.personhoodReservedUnits,
              totalUnits: this.newcomerUnits,
              anonymousUsedUnits: current.newcomer.anonymous.totalUnits,
              personhoodUsedUnits: current.newcomer.personhood.totalUnits
            })
          }
          : {})
      }
    };
  }

  async evaluate({ job, workerExposure, catalogueAccess, wallet } = {}) {
    if (isExternalJob(job)) {
      return {
        eligible: true,
        applies: false,
        status: "not_applicable",
        reason: "external_job_has_no_catalogue_budget"
      };
    }

    try {
      const evaluatedAt = asDate(this.now(), "catalogue daily budget clock");
      const current = await this.currentExposure(evaluatedAt);
      const candidate = exposureFromPublicComponents(
        workerExposure?.candidate,
        "candidate catalogue exposure"
      );
      const projectedUnits = current.totalUnits + candidate.totalUnits;
      const eligible = this.budgetUnits > 0n && projectedUnits <= this.budgetUnits;
      const newcomer = catalogueAccess?.established !== true;
      const share = newcomer && this.personhoodShareEnabled
        ? await this.resolvePersonhoodShare(wallet)
        : { shareClass: PERSONHOOD_SHARE_ANONYMOUS, tier: null, failOpen: false };
      const shareDecision = eligible && newcomer && this.personhoodShareEnabled
        ? admitPersonhoodShare({
          shareClass: share.shareClass,
          candidateUnits: candidate.totalUnits,
          totalUnits: this.newcomerUnits,
          reservedUnits: this.personhoodReservedUnits,
          anonymousUsedUnits: current.newcomer.anonymous.totalUnits,
          personhoodUsedUnits: current.newcomer.personhood.totalUnits
        })
        : { eligible: true };
      if (eligible && newcomer && (this.newcomerUnits === 0n ||
          current.newcomer.totalUnits + candidate.totalUnits > this.newcomerUnits ||
          shareDecision.eligible !== true)) {
        const pool = poolStatus(this.newcomerUnits, current.newcomer);
        const retryAfter = this.personhoodShareEnabled
          ? shareRetryAfter({
            current: current.newcomer,
            candidate: candidate.totalUnits,
            shareClass: share.shareClass,
            totalUnits: this.newcomerUnits,
            reservedUnits: this.personhoodReservedUnits
          })
          : newcomerRetryAfter(current.newcomer, candidate.totalUnits, this.newcomerUnits);
        return {
          eligible: false,
          applies: true,
          status: "exceeded",
          reason: "catalogue_newcomer_budget_exhausted",
          newcomer: pool,
          retryAfter,
          ...(retryAfter ? { retryAfterSeconds: Math.max(0, Math.ceil((Date.parse(retryAfter) - evaluatedAt.getTime()) / 1_000)) } : {}),
          graduationRule: catalogueAccess?.graduationRule ?? "Graduate by settling approved catalogue jobs.",
          ...(this.personhoodShareEnabled
            ? { personhoodShare: this.publicShare(share, current.newcomer) }
            : {}),
          message: this.personhoodShareEnabled
            ? `${personhoodShareMessage({ ...share, enabled: true })} This claim exceeds that share of the unchanged rolling 24-hour newcomer allowance. External poster-funded work does not use this allowance.`
            : "This claim exceeds the shared rolling 24-hour allowance for newcomers. External poster-funded work does not use this allowance."
        };
      }
      const remainingUnits = this.budgetUnits > current.totalUnits
        ? this.budgetUnits - current.totalUnits
        : 0n;
      const projectedRemainingUnits = this.budgetUnits > projectedUnits
        ? this.budgetUnits - projectedUnits
        : 0n;
      const retryAfter = eligible || !current.oldestClaimedAt
        ? undefined
        : new Date(current.oldestClaimedAt.getTime() + ROLLING_WINDOW_MS).toISOString();
      const retryAfterSeconds = retryAfter
        ? Math.max(0, Math.ceil((Date.parse(retryAfter) - evaluatedAt.getTime()) / 1_000))
        : undefined;

      return compact({
        eligible,
        applies: true,
        status: eligible ? "within_budget" : "exceeded",
        reason: eligible ? "catalogue_daily_budget_within_budget" : CATALOGUE_DAILY_BUDGET_EXHAUSTED_REASON,
        windowSeconds: ROLLING_WINDOW_MS / 1_000,
        catalogueDailyBudgetRaw: this.budgetUnits.toString(),
        catalogueDailyBudgetUsedRaw: current.totalUnits.toString(),
        catalogueDailyBudgetRemainingRaw: remainingUnits.toString(),
        candidateExposureRaw: candidate.totalUnits.toString(),
        projectedCatalogueExposureRaw: projectedUnits.toString(),
        catalogueDailyBudget: usdcAmount(this.budgetUnits),
        catalogueDailyBudgetUsed: usdcAmount(current.totalUnits),
        catalogueDailyBudgetRemaining: usdcAmount(remainingUnits),
        candidateExposure: usdcAmount(candidate.totalUnits),
        projectedCatalogueExposure: usdcAmount(projectedUnits),
        projectedCatalogueBudgetRemaining: usdcAmount(projectedRemainingUnits),
        currentWindowClaimCount: current.sessionCount,
        candidate: publicComponents(candidate),
        retryAfter,
        retryAfterSeconds,
        entry: {
          version: ENTRY_VERSION,
          newcomer,
          candidate: publicComponents(candidate),
          ...(this.personhoodShareEnabled && newcomer
            ? {
              personhoodShare: share.shareClass,
              personhoodTier: share.tier
            }
            : {})
        },
        ...(this.personhoodShareEnabled && newcomer
          ? { personhoodShare: this.publicShare(share, current.newcomer) }
          : {}),
        message: eligible
          ? (this.personhoodShareEnabled && newcomer
            ? `${personhoodShareMessage({ ...share, enabled: true })} The claim fits within the operator-wide rolling 24-hour catalogue exposure budget.`
            : "The claim fits within the operator-wide rolling 24-hour catalogue exposure budget.")
          : "The operator-wide rolling 24-hour catalogue exposure budget is exhausted. Retry after earlier catalogue exposure ages out. External poster-funded work does not use this budget."
      });
    } catch {
      return {
        eligible: false,
        applies: true,
        status: "unknown",
        reason: CATALOGUE_DAILY_BUDGET_UNAVAILABLE_REASON,
        message: "The operator-wide catalogue exposure budget could not be proven. Retry after durable session reads recover."
      };
    }
  }

  async resolvePersonhoodShare(wallet) {
    if (typeof this.personhoodReader?.read !== "function" || typeof wallet !== "string") {
      return classifyPersonhoodShare(null);
    }
    try {
      return classifyPersonhoodShare(await this.personhoodReader.read(wallet));
    } catch {
      return classifyPersonhoodShare(null);
    }
  }

  publicShare(share, current) {
    return {
      ...personhoodShareStatus({
        enabled: true,
        reservedUnits: this.personhoodReservedUnits,
        totalUnits: this.newcomerUnits,
        anonymousUsedUnits: current.anonymous.totalUnits,
        personhoodUsedUnits: current.personhood.totalUnits
      }),
      class: share.shareClass,
      tier: share.tier,
      failOpen: share.failOpen === true,
      message: personhoodShareMessage({ ...share, enabled: true })
    };
  }

  async currentExposure(now = asDate(this.now(), "catalogue daily budget clock")) {
    const cutoffMs = now.getTime() - ROLLING_WINDOW_MS;
    const sessions = await collectRecentSessions(this.stateStore);
    const global = emptyWindow();
    const newcomer = {
      ...emptyWindow(),
      releases: [],
      anonymous: { ...emptyWindow(), releases: [] },
      personhood: { ...emptyWindow(), releases: [] }
    };

    for (const session of sessions) {
      if (isExternalJob(session?.jobSnapshot?.definition)) continue;
      const entry = session?.catalogueDailyBudget;
      if (entry?.version !== LEGACY_VERSION && entry?.version !== ENTRY_VERSION) continue;
      const claimedAt = claimTimestamp(session);
      if (!claimedAt || claimedAt.getTime() <= cutoffMs) continue;
      const exposure = exposureFromPublicComponents(
        session.catalogueDailyBudget.candidate,
        `session ${session.sessionId} catalogue exposure`
      );
      addToWindow(global, exposure.totalUnits, claimedAt);
      // During the first 24h after rollout v1 sessions have no recorded class.
      // Count them conservatively until they age out; never reclassify a past claim.
      if (entry.version === LEGACY_VERSION || entry.newcomer !== false) {
        addToWindow(newcomer, exposure.totalUnits, claimedAt);
        const release = { at: claimedAt.getTime() + ROLLING_WINDOW_MS, units: exposure.totalUnits };
        newcomer.releases.push(release);
        const bucket = entry.personhoodShare === PERSONHOOD_SHARE_PERSONHOOD
          ? newcomer.personhood
          : newcomer.anonymous;
        addToWindow(bucket, exposure.totalUnits, claimedAt);
        bucket.releases.push(release);
      }
    }
    return { ...global, newcomer };
  }
}

export async function getCatalogueDailyBudgetStatusSafely(budget) {
  if (typeof budget?.getStatus !== "function") {
    return { status: "unavailable", reason: "catalogue_daily_budget_not_configured" };
  }
  try {
    return await budget.getStatus();
  } catch {
    return {
      status: "unavailable",
      reason: "catalogue_daily_budget_read_failed",
      lastError: "catalogue_daily_budget_read_failed"
    };
  }
}

async function collectRecentSessions(stateStore, { pageSize = 64, maxSessions = 10_000 } = {}) {
  const sessions = [];
  for (let offset = 0; offset < maxSessions; offset += pageSize) {
    const page = await stateStore.listRecentSessions(pageSize, offset);
    if (!Array.isArray(page)) throw new Error("Catalogue session history unavailable");
    if (page.length === 0) break;
    sessions.push(...page);
    if (page.length < pageSize) break;
  }
  if (sessions.length >= maxSessions) {
    throw new Error(`Global session history exceeded the ${maxSessions} catalogue-budget read cap`);
  }
  return sessions;
}

function emptyWindow() {
  return { totalUnits: 0n, sessionCount: 0, oldestClaimedAt: undefined };
}

function addToWindow(window, units, claimedAt) {
  window.totalUnits += units;
  window.sessionCount++;
  if (!window.oldestClaimedAt || claimedAt < window.oldestClaimedAt) window.oldestClaimedAt = claimedAt;
}

// If multiple entries must expire, the first release is not a viable retry time.
function newcomerRetryAfter(window, candidate, limit) {
  if (limit === 0n || candidate > limit) return null;
  let projected = window.totalUnits + candidate;
  for (const release of window.releases.sort((a, b) => a.at - b.at)) {
    projected -= release.units;
    if (projected <= limit) return new Date(release.at).toISOString();
  }
  return null;
}

function shareRetryAfter({ current, candidate, shareClass, totalUnits, reservedUnits }) {
  if (totalUnits === 0n || candidate > totalUnits) return null;
  let anonymousUsedUnits = current.anonymous.totalUnits;
  let personhoodUsedUnits = current.personhood.totalUnits;
  const releases = [
    ...current.anonymous.releases.map((release) => ({ ...release, shareClass: PERSONHOOD_SHARE_ANONYMOUS })),
    ...current.personhood.releases.map((release) => ({ ...release, shareClass: PERSONHOOD_SHARE_PERSONHOOD }))
  ].sort((a, b) => a.at - b.at);
  for (const release of releases) {
    if (release.shareClass === PERSONHOOD_SHARE_PERSONHOOD) {
      personhoodUsedUnits -= release.units;
    } else {
      anonymousUsedUnits -= release.units;
    }
    const decision = admitPersonhoodShare({
      shareClass,
      candidateUnits: candidate,
      totalUnits,
      reservedUnits,
      anonymousUsedUnits,
      personhoodUsedUnits
    });
    if (decision.eligible) return new Date(release.at).toISOString();
  }
  return null;
}

function poolStatus(budgetUnits, current) {
  const remainingUnits = budgetUnits > current.totalUnits ? budgetUnits - current.totalUnits : 0n;
  return {
    totalRaw: budgetUnits.toString(),
    usedRaw: current.totalUnits.toString(),
    remainingRaw: remainingUnits.toString(),
    total: usdcAmount(budgetUnits),
    used: usdcAmount(current.totalUnits),
    remaining: usdcAmount(remainingUnits),
    claimCount: current.sessionCount,
    ...(current.oldestClaimedAt
      ? { nextReleaseAt: new Date(current.oldestClaimedAt.getTime() + ROLLING_WINDOW_MS).toISOString() }
      : {})
  };
}

function claimTimestamp(session) {
  const claimedTransition = Array.isArray(session?.statusHistory)
    ? session.statusHistory.find((entry) => entry?.to === "claimed" && entry?.at)
    : undefined;
  const value = session?.claimedAt ?? claimedTransition?.at;
  return value ? asDate(value, `session ${session?.sessionId ?? "unknown"} claimedAt`) : undefined;
}

function exposureFromPublicComponents(candidate, field) {
  const rewardUnits = usdcUnits(candidate?.reservedRewardUsdc, `${field} reserved reward`);
  const gasUnits = usdcUnits(candidate?.brokeredGasUsdc, `${field} brokered gas`);
  const totalUnits = usdcUnits(candidate?.totalUsdc, `${field} total`);
  if (rewardUnits + gasUnits !== totalUnits) throw new Error(`${field} has inconsistent components`);
  return { rewardUnits, gasUnits, totalUnits };
}

function publicComponents(exposure) {
  return {
    reservedRewardUsdc: usdcAmount(exposure.rewardUnits),
    brokeredGasUsdc: usdcAmount(exposure.gasUnits),
    totalUsdc: usdcAmount(exposure.totalUnits)
  };
}

function usdcUnits(value, field) {
  try {
    return decimalToBaseUnits(value, USDC_DECIMALS, field);
  } catch (error) {
    throw new ConfigError(`${field} must be a non-negative USDC amount with at most 6 decimals.`, {
      field,
      value,
      reason: error?.message
    });
  }
}

function usdcAmount(units) {
  return Number(formatBaseUnits(units, USDC_DECIMALS));
}

function nonNegativeIntegerConfig(value, fallback, field) {
  const candidate = value === undefined || value === null || value === "" ? fallback : value;
  const units = nonNegativeRawUnits(candidate, field);
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ConfigError(`${field} must be a safe non-negative integer.`, { field, value: candidate });
  }
  return Number(units);
}

function nonNegativeRawUnits(value, field) {
  const text = typeof value === "bigint" ? value.toString() : String(value ?? "").trim();
  if (!/^\d+$/u.test(text)) {
    throw new ConfigError(`${field} must be a non-negative integer in USDC base units.`, { field, value });
  }
  return BigInt(text);
}

function asDate(value, field) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`${field} is not a valid timestamp`);
  return date;
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}
