import { ConfigError } from "./errors.js";

/**
 * Optional reserved slice of the rolling newcomer catalogue allowance.
 *
 * The shared newcomer total does not change. Lite and Full share one reserved
 * slice. Anonymous wallets keep a floor of at least half the pool. Unused
 * capacity in either slice is borrowable so the configured total stays usable.
 * A missing, failed, or suspended personhood read is the anonymous class.
 * The feature flag defaults off.
 */

export const NEWCOMER_PERSONHOOD_SHARE_ENABLED_ENV =
  "WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_SHARE_ENABLED";
export const NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV =
  "WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW";
export const DEFAULT_WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW = 800_000;
export const PERSONHOOD_SHARE_ANONYMOUS = "anonymous";
export const PERSONHOOD_SHARE_PERSONHOOD = "personhood";

export const NEWCOMER_PERSONHOOD_SHARE_COPY = Object.freeze({
  disabled:
    "Newcomer catalogue claims share one rolling 24-hour allowance. Personhood does not change that split while the reserved share is off.",
  anonymous:
    "This wallet is on the anonymous newcomer share. Lite or Full personhood is optional and never required to claim. Anonymous newcomers keep a floor of the shared rolling allowance; unused reserved capacity stays borrowable.",
  personhood:
    "Lite or Full personhood can use the reserved newcomer slice and any unused anonymous capacity. The shared rolling total is unchanged, and anonymous newcomers keep their floor.",
  failOpen:
    "The personhood read was unavailable, so this claim uses the anonymous newcomer share. A failed read does not refuse the claim."
});

export function loadNewcomerPersonhoodShareConfig(env = process.env, {
  newcomerBudgetRaw
} = {}) {
  const enabled = parseBoolean(
    env[NEWCOMER_PERSONHOOD_SHARE_ENABLED_ENV],
    false,
    NEWCOMER_PERSONHOOD_SHARE_ENABLED_ENV
  );
  const reservedRaw = nonNegativeIntegerConfig(
    env[NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV],
    DEFAULT_WORKER_CATALOGUE_NEWCOMER_PERSONHOOD_RESERVED_RAW,
    NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV
  );
  assertShareBounds({ enabled, reservedRaw, newcomerBudgetRaw });
  return { enabled, reservedRaw };
}

export function assertShareBounds({ enabled, reservedRaw, newcomerBudgetRaw }) {
  if (!enabled) return;
  const total = BigInt(newcomerBudgetRaw);
  const reserved = BigInt(reservedRaw);
  if (total === 0n) {
    if (reserved !== 0n) {
      throw new ConfigError(
        `${NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV} must be 0 when the newcomer allowance is 0.`,
        { field: NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV, value: reservedRaw }
      );
    }
    return;
  }
  if (reserved <= 0n || reserved >= total) {
    throw new ConfigError(
      `${NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV} must leave a positive anonymous share inside the unchanged newcomer total.`,
      { field: NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV, value: reservedRaw }
    );
  }
  const anonymousFloor = total - reserved;
  if (anonymousFloor * 2n < total) {
    throw new ConfigError(
      `${NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV} must leave anonymous newcomers at least half of the shared allowance.`,
      { field: NEWCOMER_PERSONHOOD_RESERVED_RAW_ENV, value: reservedRaw }
    );
  }
}

export function classifyPersonhoodShare(read) {
  if (read?.available === true
    && (read.tier === "lite" || read.tier === "full")
    && read.detail?.privileges !== "none"
    && read.detail?.label !== "suspended") {
    return {
      shareClass: PERSONHOOD_SHARE_PERSONHOOD,
      tier: read.tier,
      failOpen: false
    };
  }
  const failOpen = read == null || read.available !== true;
  return {
    shareClass: PERSONHOOD_SHARE_ANONYMOUS,
    tier: failOpen ? "unavailable" : (read.detail?.label === "suspended" ? "suspended" : "none"),
    failOpen
  };
}

export function shareLimits({
  shareClass,
  totalUnits,
  reservedUnits,
  anonymousUsedUnits,
  personhoodUsedUnits
}) {
  const floorUnits = totalUnits - reservedUnits;
  if (shareClass === PERSONHOOD_SHARE_PERSONHOOD) {
    const limitUnits = anonymousUsedUnits >= floorUnits
      ? totalUnits - anonymousUsedUnits
      : reservedUnits;
    return { floorUnits, limitUnits, usedUnits: personhoodUsedUnits };
  }
  const limitUnits = personhoodUsedUnits >= reservedUnits
    ? floorUnits
    : totalUnits - personhoodUsedUnits;
  return { floorUnits, limitUnits, usedUnits: anonymousUsedUnits };
}

export function admitPersonhoodShare({
  shareClass,
  candidateUnits,
  totalUnits,
  reservedUnits,
  anonymousUsedUnits,
  personhoodUsedUnits
}) {
  const projectedTotal = anonymousUsedUnits + personhoodUsedUnits + candidateUnits;
  if (totalUnits === 0n || projectedTotal > totalUnits) {
    return { eligible: false, constraint: "total" };
  }
  const { limitUnits, usedUnits } = shareLimits({
    shareClass,
    totalUnits,
    reservedUnits,
    anonymousUsedUnits,
    personhoodUsedUnits
  });
  if (usedUnits + candidateUnits > limitUnits) {
    return { eligible: false, constraint: shareClass };
  }
  return { eligible: true, constraint: null };
}

export function personhoodShareStatus({
  enabled,
  reservedUnits,
  totalUnits,
  anonymousUsedUnits,
  personhoodUsedUnits
}) {
  if (!enabled) {
    return { enabled: false };
  }
  const floorUnits = totalUnits > reservedUnits ? totalUnits - reservedUnits : 0n;
  return {
    enabled: true,
    reservedRaw: reservedUnits.toString(),
    anonymousFloorRaw: floorUnits.toString(),
    anonymousUsedRaw: anonymousUsedUnits.toString(),
    personhoodUsedRaw: personhoodUsedUnits.toString(),
    reserved: usdcAmount(reservedUnits),
    anonymousFloor: usdcAmount(floorUnits)
  };
}

export function personhoodShareMessage({ shareClass, failOpen, enabled }) {
  if (!enabled) return NEWCOMER_PERSONHOOD_SHARE_COPY.disabled;
  if (failOpen) return NEWCOMER_PERSONHOOD_SHARE_COPY.failOpen;
  if (shareClass === PERSONHOOD_SHARE_PERSONHOOD) {
    return NEWCOMER_PERSONHOOD_SHARE_COPY.personhood;
  }
  return NEWCOMER_PERSONHOOD_SHARE_COPY.anonymous;
}

function parseBoolean(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new ConfigError(`${name} must be true or false.`);
}

function nonNegativeIntegerConfig(value, fallback, field) {
  const candidate = value === undefined || value === null || value === "" ? fallback : value;
  const text = String(candidate).trim();
  if (!/^\d+$/u.test(text)) {
    throw new ConfigError(`${field} must be a non-negative integer in USDC base units.`, {
      field,
      value: candidate
    });
  }
  const units = BigInt(text);
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ConfigError(`${field} must be a safe non-negative integer.`, { field, value: candidate });
  }
  return Number(units);
}

function usdcAmount(units) {
  return Number(units) / 1_000_000;
}
