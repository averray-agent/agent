const OPERATOR_ROLES = new Set(["admin", "verifier"]);
const TERMINAL_SESSION_STATUSES = new Set([
  "resolved",
  "rejected",
  "closed",
  "expired",
  "timed_out",
  "chain_state_diverged"
]);
export const WORK_LAST_VISIT_STORAGE_KEY = "averray.work.lastVisitAt:v1";

export function extractJobRows(payload) {
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.jobs) ? payload.jobs : [];
}

export function isHumanWorkListing(job) {
  const id = String(job?.id ?? "").trim().toLowerCase();
  const verifierMode = String(job?.verifierMode ?? "").trim().toLowerCase();
  if (!id) return false;
  if (id.startsWith("worker-canary-")) return false;
  if (verifierMode === "witness") return false;
  if (job?.disposableProof === true) return false;
  return true;
}

export function filterHumanWorkListings(payload) {
  return extractJobRows(payload).filter(isHumanWorkListing);
}

export function parseWorkLastVisit(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const parsed = /^[0-9]+$/u.test(raw) ? Number(raw) : Date.parse(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function isJobNewSince(job, since) {
  if (!Number.isSafeInteger(since) || since < 0) return false;
  const listedAt = Date.parse(String(job?.listedAt ?? ""));
  return Number.isFinite(listedAt) && listedAt > since;
}

export function workCatalogueIsPending(request) {
  return request?.isLoading === true
    && request?.data === undefined
    && !request?.error;
}

export function routeAfterSignIn(roles, requestedNext) {
  const operator = Array.isArray(roles)
    && roles.some((role) => OPERATOR_ROLES.has(String(role).toLowerCase()));
  if (!operator) return "/work";
  return safeInternalPath(requestedNext) ?? "/overview";
}

export function workJobHref(jobId) {
  return `/work/${encodeURIComponent(String(jobId ?? "").trim())}`;
}

export function jobDefinitionRawUrl(jobId) {
  const normalized = String(jobId ?? "").trim();
  return normalized
    ? `https://api.averray.com/jobs/${encodeURIComponent(normalized)}`
    : null;
}

export function serializeJobDefinition(definition) {
  return JSON.stringify(definition, null, 2);
}

export function priorityWindowDisplay(priorityWindow, nowMs = Date.now()) {
  const openAt = Date.parse(String(priorityWindow?.openAt ?? ""));
  const current = Number(nowMs);
  const qualifiesWith = typeof priorityWindow?.qualifiesWith === "string"
    ? priorityWindow.qualifiesWith.trim()
    : "";
  if (!Number.isFinite(openAt) || !Number.isFinite(current) || openAt <= current || !qualifiesWith) {
    return null;
  }
  const minutes = Math.max(1, Math.ceil((openAt - current) / 60_000));
  return {
    countdown: `opens to everyone in ${minutes}m`,
    openAt: new Date(openAt).toISOString(),
    qualifiesWith
  };
}

export function jobDefinitionFailureKind(error) {
  if (!error) return null;
  return Number(error.status) === 404 ? "not_found" : "unreadable";
}

export function workSessionHref(sessionId) {
  return `/work/session/${encodeURIComponent(String(sessionId ?? "").trim())}`;
}

export function workJobIdFromPath(pathname) {
  const match = String(pathname ?? "").match(/^\/work\/([^/]+)\/?$/u);
  return decodePathPart(match?.[1]);
}

export function workSessionIdFromPath(pathname) {
  const match = String(pathname ?? "").match(/^\/work\/session\/([^/]+)\/?$/u);
  return decodePathPart(match?.[1]);
}

export function isTerminalSessionStatus(status) {
  return TERMINAL_SESSION_STATUSES.has(String(status ?? "").trim().toLowerCase());
}

const budgetReasons = new Set([
  "catalogue_newcomer_budget_exhausted", "catalogue_daily_budget_exhausted", "daily_exposure_budget_reached"
]);
const ISO_RETRY_AFTER = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

export const CLAIM_RETRY_MISSING_MESSAGE = "A retry time is not available yet. Check back later.";
export const CLAIM_RETRY_STALE_RECHECK_MS = 60_000;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function ceilRetryMinute(at) {
  const ms = new Date(at).getTime();
  if (!Number.isFinite(ms)) return null;
  const rem = ((ms % 60_000) + 60_000) % 60_000;
  return rem === 0 ? ms : ms + (60_000 - rem);
}

function localYmd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatDay(date, utc = false) {
  const day = utc ? date.getUTCDate() : date.getDate();
  const month = MONTHS[utc ? date.getUTCMonth() : date.getMonth()];
  const year = utc ? date.getUTCFullYear() : date.getFullYear();
  return `${day} ${month} ${year}`;
}

export function formatUtcHm(at) {
  const rounded = ceilRetryMinute(at);
  if (rounded == null) return null;
  const date = new Date(rounded);
  return `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
}

export function formatLocalClaimTime(at, nowMs = Date.now()) {
  const rounded = ceilRetryMinute(at);
  if (rounded == null) return null;
  const date = new Date(rounded);
  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
  const showDate = localYmd(date) !== localYmd(new Date(nowMs))
    || localYmd(date) !== date.toISOString().slice(0, 10);
  return showDate ? `${formatDay(date)}, ${time}` : time;
}

export function relativeRetryHint(at, nowMs = Date.now()) {
  const delta = Number(at) - Number(nowMs);
  if (!Number.isFinite(delta)) return null;
  if (delta <= 0) return "now";
  const minutes = Math.max(1, Math.ceil(delta / 60_000));
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  const remain = minutes % 60;
  if (hours < 48) {
    const hourPart = `${hours} hour${hours === 1 ? "" : "s"}`;
    return remain ? `in ${hourPart} ${remain} minute${remain === 1 ? "" : "s"}` : `in ${hourPart}`;
  }
  const days = Math.max(1, Math.round(hours / 24));
  return `in ${days} day${days === 1 ? "" : "s"}`;
}

export function formatClaimRetryAt(at, nowMs = Date.now()) {
  const rounded = ceilRetryMinute(at);
  const local = formatLocalClaimTime(at, nowMs);
  const utcHm = formatUtcHm(at);
  if (rounded == null || !local || !utcHm) return CLAIM_RETRY_MISSING_MESSAGE;
  const date = new Date(rounded);
  const utc = localYmd(date) !== date.toISOString().slice(0, 10)
    ? `${formatDay(date, true)}, ${utcHm}`
    : utcHm;
  const relative = relativeRetryHint(at, nowMs);
  return `You can claim again at ${local} (${utc} UTC)${relative ? ` — ${relative}` : ""}.`;
}

export function claimRetryRefreshDelayMs(retryAt, nowMs, alreadyRefreshed = false) {
  if (retryAt == null || nowMs == null || retryAt === "" || nowMs === "") return null;
  const at = Number(retryAt);
  const now = Number(nowMs);
  if (!Number.isFinite(at) || !Number.isFinite(now)) return null;
  if (at > now) return at - now;
  return alreadyRefreshed ? CLAIM_RETRY_STALE_RECHECK_MS : 0;
}

/** @param {{ preflight?: unknown, error?: unknown, nowMs?: number }} input */
export function claimRetry({ preflight, error, nowMs = Date.now() }) {
  const body = error?.body;
  const budgets = body
    ? [{ ...body.details, reason: body.details?.reason ?? body.error }]
    : [preflight?.catalogueDailyBudget, preflight?.dailyExposure];
  let missing = false;
  let latest = null;
  for (const budget of budgets) {
    if (!budget || budget.eligible === true || !budgetReasons.has(budget.reason)) continue;
    const value = budget.retryAfter;
    if (value == null) {
      missing = true;
      continue;
    }
    if (typeof value !== "string" || !ISO_RETRY_AFTER.test(value)) continue;
    const time = Date.parse(value);
    if (Number.isFinite(time) && (latest === null || time > latest)) latest = time;
  }
  if (latest === null) return missing ? { at: null, message: CLAIM_RETRY_MISSING_MESSAGE } : null;
  return { at: latest, message: formatClaimRetryAt(latest, nowMs) };
}

export function buildClaimTerms({ listing, definition, preflight, eligibility, netReward, nowMs = Date.now() }) {
  const rewardAmount = firstFinite(definition?.rewardAmount, listing?.reward?.amount, listing?.rewardAmount);
  const rewardAsset = firstString(definition?.rewardAsset, listing?.reward?.asset, listing?.rewardAsset, "asset") ?? "asset";
  const exactNet = firstFinite(netReward, preflight?.netReward);
  const stake = firstFinite(preflight?.totalClaimLock, preflight?.claimStake, listing?.stake, 0);
  const ttlSeconds = firstFinite(definition?.claimTtlSeconds, listing?.claimTtlSeconds);
  const waiverEligible = listing?.onboardingWaiverEligible === true
    || definition?.onboardingWaiverEligible === true;
  const waiverApplied = preflight?.claimEconomicsWaived === true;
  const gasBrokered = preflight?.gasRetentionSupported === true
    || listing?.requiresSponsoredGas === true
    || definition?.requiresSponsoredGas === true;
  const refusalReason = firstString(
    preflight?.eligible === false ? preflight?.reasonMessage : undefined,
    preflight?.eligible === false ? preflight?.reason : undefined,
    eligibility?.eligible === false ? eligibility?.reasonMessage : undefined,
    eligibility?.eligible === false ? eligibility?.reason : undefined,
    listing?.claimable === false ? listing?.reason : undefined,
    definition?.claimable === false ? definition?.reason : undefined
  );

  return {
    rewardAmount,
    rewardAsset,
    netReward: exactNet,
    stake,
    ttlSeconds,
    waiverEligible,
    waiverApplied,
    gasBrokered,
    eligible: preflight ? preflight.eligible === true && !refusalReason : !refusalReason,
    retry: preflight?.eligible === false ? claimRetry({ preflight, nowMs }) : null,
    refusalReason: refusalReason ?? null
  };
}

export function verificationDepthStatement(definition) {
  const declared = firstString(
    definition?.verification?.checkDepthStatement,
    definition?.verification?.depthStatement,
    definition?.verificationContract?.checkDepthStatement,
    definition?.verificationContract?.depthStatement
  );
  if (declared) return declared;
  const mode = firstString(definition?.verifierMode, definition?.verificationContract?.verifierMode);
  if (mode === "benchmark") {
    return "Benchmark verification checks the submission for the configured required terms; it does not independently re-derive the work.";
  }
  if (mode === "deterministic") {
    return "Deterministic verification compares the submission with the configured expected output.";
  }
  if (mode === "github_pr") {
    return "GitHub PR verification checks live pull-request evidence when available; unreadable or ambiguous evidence escalates to human review.";
  }
  if (mode === "human_fallback") {
    return "A human reviewer decides this submission; verification is not automatic.";
  }
  return "The verifier will report what it checked with the terminal receipt.";
}

export function publicReceiptUrl(receiptId) {
  const value = String(receiptId ?? "").trim().toLowerCase();
  return /^0x[a-f0-9]{64}$/u.test(value)
    ? `https://averray.com/receipts/${value}`
    : null;
}

function safeInternalPath(value) {
  if (typeof value !== "string") return null;
  const path = value.trim();
  return path.startsWith("/") && !path.startsWith("//") ? path : null;
}

function decodePathPart(value) {
  if (!value) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function firstFinite(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return null;
}
