import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  CLAIM_RETRY_MISSING_MESSAGE,
  CLAIM_RETRY_STALE_RECHECK_MS,
  buildClaimTerms,
  claimQueue,
  claimRetry,
  claimRetryRefreshDelayMs,
  filterHumanWorkListings,
  formatClaimRetryAt,
  formatLocalClaimTime,
  formatUtcHm,
  jobDefinitionFailureKind,
  isJobNewSince,
  jobDefinitionRawUrl,
  priorityWindowDisplay,
  publicReceiptUrl,
  parseWorkLastVisit,
  relativeRetryHint,
  routeAfterSignIn,
  serializeJobDefinition,
  workCatalogueIsPending,
  workJobIdFromPath,
  workSessionIdFromPath
} from "./human-work.js";

test("job definition 404 is missing while outages remain retryable read failures", () => {
  assert.equal(jobDefinitionFailureKind({ status: 404 }), "not_found");
  assert.equal(jobDefinitionFailureKind({ status: 500 }), "unreadable");
  assert.equal(jobDefinitionFailureKind(new TypeError("Failed to fetch")), "unreadable");
  assert.equal(jobDefinitionFailureKind(null), null);
});

test("first-response 404 outranks concurrent job-feed loading", async () => {
  const detail = await readFile(
    new URL("../../components/work/WorkJobDetail.tsx", import.meta.url),
    "utf8"
  );
  const notFoundDecision = detail.indexOf('jobDefinitionFailureKind(definitionQuery.error) === "not_found"');
  const loadingDecision = detail.indexOf("definitionQuery.isLoading || jobsQuery.isLoading");
  assert.ok(notFoundDecision >= 0, "detail must classify the definition response");
  assert.ok(loadingDecision >= 0, "detail must retain an honest loading state");
  assert.ok(notFoundDecision < loadingDecision, "a first 404 must render terminally before concurrent loading can mask it");
});

test("work catalogue loading banner clears for loaded and empty results", () => {
  assert.equal(workCatalogueIsPending({ isLoading: true, data: undefined }), true);
  assert.equal(workCatalogueIsPending({ isLoading: true, data: { jobs: [] } }), false);
  assert.equal(workCatalogueIsPending({ isLoading: false, data: { jobs: [{ id: "ready" }] } }), false);
  assert.equal(workCatalogueIsPending({ isLoading: true, error: new Error("down") }), false);
});

test("human listing filters canary, witness, and disposable proof jobs only on the human surface", () => {
  const agentListing = {
    jobs: [
      { id: "starter-real", verifierMode: "deterministic" },
      { id: "worker-canary-proof", verifierMode: "benchmark" },
      { id: "witness-job", verifierMode: "witness" },
      { id: "disposable", verifierMode: "benchmark", disposableProof: true }
    ]
  };

  assert.equal(agentListing.jobs.length, 4, "the agent listing is unchanged");
  assert.deepEqual(filterHumanWorkListings(agentListing).map((job) => job.id), ["starter-real"]);
});

test("returner freshness parses local visit time and keeps the listedAt boundary strict", () => {
  const previous = Date.parse("2026-08-21T12:00:00.000Z");
  assert.equal(parseWorkLastVisit(String(previous)), previous);
  assert.equal(parseWorkLastVisit("2026-08-21T12:00:00.000Z"), previous);
  assert.equal(parseWorkLastVisit("invalid"), null);
  assert.equal(isJobNewSince({ listedAt: "2026-08-21T12:00:00.001Z" }, previous), true);
  assert.equal(isJobNewSince({ listedAt: "2026-08-21T12:00:00.000Z" }, previous), false);
  assert.equal(isJobNewSince({ listedAt: "2026-08-21T11:59:59.999Z" }, previous), false);
  assert.equal(isJobNewSince({ listedAt: "invalid" }, previous), false);
});

test("sign-in forks operator allowlists to the operator room and roleless wallets to work", () => {
  assert.equal(routeAfterSignIn(["admin"]), "/overview");
  assert.equal(routeAfterSignIn(["verifier"], "/runs"), "/runs");
  assert.equal(routeAfterSignIn(["admin"], "/poster/"), "/poster/");
  assert.equal(routeAfterSignIn([], "/overview"), "/work");
  assert.equal(routeAfterSignIn([], "https://example.com"), "/work");
});

test("fresh unfunded wallet sees the real waiver and brokered-gas path before claim", () => {
  const terms = buildClaimTerms({
    listing: {
      reward: { amount: 0.4, asset: "USDC" },
      onboardingWaiverEligible: true,
      requiresSponsoredGas: true,
      claimTtlSeconds: 3600
    },
    preflight: {
      eligible: true,
      netReward: 0.4,
      totalClaimLock: 0,
      claimEconomicsWaived: true,
      gasRetentionSupported: true
    },
    eligibility: { eligible: true }
  });

  assert.equal(terms.eligible, true);
  assert.equal(terms.waiverApplied, true);
  assert.equal(terms.stake, 0);
  assert.equal(terms.gasBrokered, true);
  assert.equal(terms.netReward, 0.4);
});

test("claim refusal is named before the claim action", () => {
  const terms = buildClaimTerms({
    listing: { reward: { amount: 1, asset: "USDC" } },
    preflight: { eligible: false, reason: "insufficient_liquidity" }
  });
  assert.equal(terms.eligible, false);
  assert.equal(terms.refusalReason, "insufficient_liquidity");
});

test("work board priority window shows the honest countdown and qualifying condition", async () => {
  assert.deepEqual(
    priorityWindowDisplay(
      {
        openAt: "2026-08-22T12:05:00.000Z",
        qualifiesWith: "≥ 1 USDC vested deposit and no outstanding credit draw"
      },
      Date.parse("2026-08-22T12:02:00.000Z")
    ),
    {
      countdown: "opens to everyone in 3m",
      openAt: "2026-08-22T12:05:00.000Z",
      qualifiesWith: "≥ 1 USDC vested deposit and no outstanding credit draw"
    }
  );
  assert.equal(
    priorityWindowDisplay(
      { openAt: "2026-08-22T12:05:00.000Z", qualifiesWith: "vested deposit" },
      Date.parse("2026-08-22T12:05:00.000Z")
    ),
    null
  );

  const source = await readFile(
    new URL("../../components/work/WorkJobList.tsx", import.meta.url),
    "utf8"
  );
  assert.match(source, /Priority window/u);
  assert.match(source, /priority\.countdown/u);
  assert.match(source, /Qualifies with \{priority\.qualifiesWith\}/u);
  assert.doesNotMatch(source, /exclusive|premium/iu);
  for (const filename of ["WorkJobList.tsx", "WorkJobDetail.tsx"]) {
    const component = await readFile(new URL("../../components/work/" + filename, import.meta.url), "utf8");
    assert.match(component, /Qualifies with \{priority\.qualifiesWith\}/u);
    assert.match(component, /Opens to everyone at <time dateTime=\{priority\.openAt\}/u);
    assert.doesNotMatch(component, /reserved/iu);
  }
});

test("static-shell pretty paths recover job/session ids and canonical receipt links", () => {
  assert.equal(workJobIdFromPath("/work/job%3A1"), "job:1");
  assert.equal(workSessionIdFromPath("/work/session/session%3A1"), "session:1");
  const receiptId = `0x${"a".repeat(64)}`;
  assert.equal(publicReceiptUrl(receiptId), `https://averray.com/receipts/${receiptId}`);
  assert.equal(publicReceiptUrl("session-1"), null);
});

test("job detail exposes the canonical raw definition URL and exact fetched JSON", () => {
  assert.equal(
    jobDefinitionRawUrl("job/with spaces"),
    "https://api.averray.com/jobs/job%2Fwith%20spaces"
  );
  assert.equal(jobDefinitionRawUrl("  "), null);
  assert.equal(
    serializeJobDefinition({ id: "job-1", acceptanceCriteria: ["done"] }),
    '{\n  "id": "job-1",\n  "acceptanceCriteria": [\n    "done"\n  ]\n}'
  );
});

test("static deployment serves pretty job and session URLs through the worker shells", async () => {
  const caddy = await readFile(new URL("../../../deploy/Caddyfile.averray", import.meta.url), "utf8");
  const nextConfig = await readFile(new URL("../../next.config.ts", import.meta.url), "utf8");
  assert.ok(caddy.includes("^/work/session/[^/]+/?$"));
  assert.match(caddy, /rewrite @workerSession \/work\/session\/index\.html/u);
  assert.ok(caddy.includes("^/work/[^/]+/?$"));
  assert.match(caddy, /rewrite @workerJob \/work\/job\/index\.html/u);
  assert.match(nextConfig, /source: "\/work\/session\/:sessionId"/u);
  assert.match(nextConfig, /source: "\/work\/:jobId"/u);
});

test("earnings navigation leaves the dynamic job-id namespace", async () => {
  const [header, page, caddy] = await Promise.all([
    readFile(new URL("../../components/work/WorkerHeader.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../app/(worker)/work-withdraw/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../../../deploy/Caddyfile.averray", import.meta.url), "utf8"),
  ]);
  assert.match(header, /href="\/work-withdraw"/u, "client navigation must target the collision-free route");
  assert.match(page, /<WorkWithdrawal\s*\/>/u, "the static route must retain the real withdrawal standing UI");
  assert.match(page, /<WorkAccountDeposit\s*\/>/u, "the same route must expose the account deposit path");
  assert.match(caddy, /@legacyWorkWithdrawal path \/work\/withdraw \/work\/withdraw\//u);
  assert.match(caddy, /redir @legacyWorkWithdrawal \/work-withdraw\/ 301/u);
});

const retryDue = "2027-01-02T17:30:00.000Z";
const retryNow = Date.parse("2027-01-02T15:00:00.000Z");
const newcomerReason = "catalogue_newcomer_budget_exhausted";

test("claimRetry maps preflight and 409 retryAfter, preferring the later budget release", () => {
  const preflight = claimRetry({
    preflight: {
      eligible: false,
      catalogueDailyBudget: { eligible: false, reason: newcomerReason, retryAfter: retryDue },
      dailyExposure: { eligible: false, reason: "daily_exposure_budget_reached", retryAfter: "2027-01-02T18:00:00.000Z" }
    },
    nowMs: retryNow
  });
  assert.equal(preflight.at, Date.parse("2027-01-02T18:00:00.000Z"));
  assert.match(preflight.message, /You can claim again at /u);
  assert.match(preflight.message, /\(18:00 UTC\)/u);

  const conflict = claimRetry({
    error: { body: { error: newcomerReason, details: { retryAfter: retryDue } } },
    nowMs: retryNow
  });
  assert.equal(conflict.at, Date.parse(retryDue));
  assert.equal(conflict.message, formatClaimRetryAt(Date.parse(retryDue), retryNow));
});

test("null retryAfter uses clear copy and never formats a broken date", () => {
  for (const retryAfter of [null, undefined]) {
    const retry = claimRetry({
      error: { body: { error: newcomerReason, details: { retryAfter } } },
      nowMs: retryNow
    });
    assert.equal(retry.at, null);
    assert.equal(retry.message, CLAIM_RETRY_MISSING_MESSAGE);
    assert.doesNotMatch(retry.message, /Invalid Date|NaN|undefined/u);
  }
  assert.equal(formatClaimRetryAt(Number.NaN, retryNow), CLAIM_RETRY_MISSING_MESSAGE);
  assert.equal(claimRetry({ error: { body: { error: "other", details: { retryAfter: null } } } }), null);
});

test("retry copy shows local time, UTC, and a relative hint", () => {
  const at = Date.parse(retryDue);
  const local = formatLocalClaimTime(at, retryNow);
  assert.equal(formatUtcHm(at), "17:30");
  assert.equal(relativeRetryHint(at, retryNow), "in 2 hours 30 minutes");
  assert.equal(
    formatClaimRetryAt(at, retryNow),
    `You can claim again at ${local} (17:30 UTC) — in 2 hours 30 minutes.`
  );
  assert.match(local, /\d{2}:\d{2}/u);
});

test("retry refresh delay waits until retryAfter, then backs off instead of polling", () => {
  const at = Date.parse(retryDue);
  assert.equal(claimRetryRefreshDelayMs(at, retryNow), at - retryNow);
  assert.equal(claimRetryRefreshDelayMs(at, at), 0);
  assert.equal(claimRetryRefreshDelayMs(at, at + 1_000, true), CLAIM_RETRY_STALE_RECHECK_MS);
  assert.equal(claimRetryRefreshDelayMs(null, retryNow), null);
});

test("buildClaimTerms carries the preflight retry onto the claim panel", () => {
  const terms = buildClaimTerms({
    listing: { id: "job-1" },
    definition: { id: "job-1" },
    preflight: {
      eligible: false,
      reason: newcomerReason,
      catalogueDailyBudget: { eligible: false, reason: newcomerReason, retryAfter: retryDue }
    },
    nowMs: retryNow
  });
  assert.equal(terms.retry.at, Date.parse(retryDue));
  assert.match(terms.retry.message, /You can claim again at /u);
  assert.match(terms.retry.message, /17:30 UTC/u);
});

test("claim panel shows queue position and hold expiry in local time and UTC", () => {
  const holdExpiresAt = "2027-01-02T17:30:00.000Z";
  const waiting = claimQueue({
    preflight: {
      catalogueNewcomerQueue: {
        enabled: true,
        position: 2,
        length: 4,
        holding: false,
        holdActive: true,
        holdExpiresAt
      }
    },
    nowMs: retryNow
  });
  assert.match(waiting.message, /You are 2 of 4 in the newcomer claim queue/u);
  assert.match(waiting.message, /17:30 UTC/u);

  const holding = buildClaimTerms({
    listing: { id: "job-1" },
    definition: { id: "job-1" },
    preflight: {
      eligible: true,
      catalogueNewcomerQueue: {
        enabled: true,
        position: 1,
        length: 2,
        holding: true,
        holdActive: true,
        holdExpiresAt
      }
    },
    nowMs: retryNow
  });
  assert.equal(holding.eligible, true);
  assert.match(holding.queue.message, /You are 1 of 2 in the newcomer claim queue/u);
  assert.match(holding.queue.message, /Hold expires at /u);
  assert.match(holding.queue.message, /17:30 UTC/u);
});
