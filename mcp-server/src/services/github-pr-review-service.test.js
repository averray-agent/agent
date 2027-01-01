import { AVERRAY_CLAIMANT_LABELS } from "../core/maintainer-surface-policy.js";
import test from "node:test";
import assert from "node:assert/strict";
import { GithubPrReviewService } from "./github-pr-review-service.js";
import { githubReviewDisposition } from "../core/github-review-disposition.js";
import { loadGithubPersonLinks, readGithubPrSelfMergeStatus } from "../core/github-claim-guardrails.js";
import { MemoryStateStore } from "../core/state-store.js";
import { buildJobSnapshot } from "../core/job-snapshot.js";
import { VerifierService } from "./verifier-service.js";
import { VerifierRegistry } from "./verifier-handlers.js";
import { transitionSession } from "../core/session-state-machine.js";
import { normalizeSubmission } from "../core/submission.js";
import { createVerifierRoutes } from "../protocols/http/verifier-routes.js";
import { createProductHealthSnapshotProvider } from "../core/health-capability.js";
import { createLogger } from "../core/logger.js";

const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const submittedAt = "2026-09-12T00:00:00Z";

test("every poll logs structured counts and skip reasons; settlement retains the prior observation", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-08T12:00:00Z") });
  const f = await liveFixture();
  const logs = [];
  f.review.logger = createLogger({ sink: (level, record) => logs.push({ level, record }) });
  await f.review.runOnce();
  const before = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, "info");
  assert.equal(logs[0].record.msg, "github_pr_review.run");
  assert.deepEqual(logs[0].record.counts, {
    observed: 1, reviewed: 0, skipped: 1, errors: 0, upstreamUnavailable: 0, previewErrors: 0
  });
  assert.deepEqual(logs[0].record.skipReasons, { not_merged: 1 });
  assert.deepEqual(logs[0].record.samples[0], { sessionId: "pr", reason: "not_merged" });
  t.mock.timers.tick(60_000);
  f.upstream.merged = true;
  await f.review.runOnce();
  assert.equal(logs.length, 2);
  assert.equal(logs[1].record.counts.reviewed, 1);
  assert.equal(logs[1].record.counts.skipped, 0);
  const after = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.equal(after.previousFingerprint, before.fingerprint);
  assert.equal(after.previousObservedAt, before.observedAt);
  assert.equal(after.settledAt, new Date().toISOString());
  assert.notEqual(after.fingerprint, before.fingerprint);
});

test("three consecutive unavailable reads or preview errors warn with counts and recover cleanly", async () => {
  const store = new MemoryStateStore();
  for (const id of ["unavailable", "preview-error"]) await add(store, id);
  let healthy = false;
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", logger: { info() {} },
    verifierService: { previewSubmission: async ({ sessionId }) => {
      if (!healthy && sessionId === "preview-error") throw new Error("private-token-sentinel");
      return { outcome: "approved", githubLookup: healthy
        ? { status: "verified", merged: false, headSha: "good" }
        : { status: "verified", partial: { reviews: "unavailable" } } };
    } } });
  const now = new Date("2026-09-12T01:00:00Z");
  for (let n = 1; n <= 3; n++) {
    const run = await review.runOnce(now);
    assert.equal(run.counts.upstreamUnavailable, 1);
    assert.equal(run.counts.previewErrors, 1);
    assert.deepEqual(run.skipped, [
      { sessionId: "preview-error", reason: "preview_error" },
      { sessionId: "unavailable", reason: "upstream_unavailable:reviews" }
    ]);
    const status = await review.getStatus(now);
    assert.equal(status.warnings.length, n > 2 ? 1 : 0);
    if (n > 2) assert.deepEqual(status.warnings[0], {
      code: "github_pr_review_read_failures", severity: "warning",
      message: "GitHub PR review reads failed repeatedly; inspect poller logs and upstream access.",
      upstreamUnavailableCount: 1, previewErrorCount: 1,
      consecutiveUpstreamUnavailableRuns: 3, consecutivePreviewErrorRuns: 3
    });
    assert.ok(!JSON.stringify(status.warnings).includes("private-token-sentinel"));
  }
  const restarted = new GithubPrReviewService({ stateStore: store, githubToken: "token" });
  assert.equal((await restarted.getStatus(now)).warnings[0].previewErrorCount, 1);
  healthy = true;
  await review.runOnce(now);
  assert.deepEqual((await review.getStatus(now)).warnings, []);
});

test("disabled and failed queue walks each log one run, with bounded persisted history", async () => {
  const store = new MemoryStateStore();
  const logs = [];
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "", logger: {
    info: (summary, event) => logs.push({ summary, event })
  } });
  for (let n = 0; n < 21; n++) await review.runOnce(new Date(1_000 + n));
  assert.equal(logs.length, 21);
  assert.ok(logs.every((entry) => entry.event === "github_pr_review.run"));
  assert.equal((await store.getMutationReceipt("github_pr_review_runs", "recent")).runs.length, 20,
    "history is bounded on write, not merely truncated while reading");
  const restarted = new GithubPrReviewService({ stateStore: store, githubToken: "" });
  const status = await restarted.getStatus();
  assert.equal(status.recentRuns.length, 20);
  assert.equal(status.lastRun.startedAt, new Date(1020).toISOString());
  assert.equal(status.recentRuns.at(-1).startedAt, new Date(1001).toISOString());
  review.enabled = true;
  store.listRecentSessions = async () => { throw new Error("store unavailable"); };
  await assert.rejects(review.runOnce(), /store unavailable/);
  assert.equal(logs.length, 22);
  assert.equal(logs.at(-1).summary.counts.errors, 1);
});

test("brokered_submit_retry_pending is deferred, never counted or stamped as settled", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", logger: { info() {} },
    verifierService: {
      previewSubmission: async () => ({ outcome: "approved", githubLookup: { status: "verified", merged: true } }),
      verifySubmission: async () => ({ outcome: "brokered_submit_retry_pending", reasonCode: "brokered_submit_retry_pending" })
    } });
  const run = await review.runOnce();
  assert.equal(run.counts.reviewed, 0);
  assert.deepEqual(run.reviewed, []);
  assert.deepEqual(run.skipped, [{ sessionId: "pr", reason: "settlement_deferred:brokered_submit_retry_pending" }]);
  assert.equal((await store.getSession("pr")).status, "submitted");
  assert.equal((await store.getMutationReceipt("github_pr_review_observation", "pr")).settledAt, undefined);
});

test("run evidence counts every skip, samples at most 25 IDs, and persists counts only", async () => {
  const store = new MemoryStateStore();
  for (let n = 0; n < 150; n++) await add(store, `pr-${n}`);
  const logs = [];
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", logger: { info: (record) => logs.push(record) },
    verifierService: { previewSubmission: async () => ({ outcome: "approved", githubLookup: { status: "verified", merged: false } }) } });
  const run = await review.runOnce();
  assert.deepEqual(run.skipReasons, { not_merged: 150 });
  assert.equal(logs[0].samples.length, 25);
  assert.equal(logs[0].counts.skipped, 150);
  assert.equal(logs[0].skipped, undefined);
  assert.equal(logs[0].observed, undefined);
  const history = await store.getMutationReceipt("github_pr_review_runs", "recent");
  assert.deepEqual(history.runs[0].skipReasons, { not_merged: 150 });
  assert.doesNotMatch(JSON.stringify(history), /pr-\d|sessionId|samples|message/);
});

test("upstream-unavailable fallback never emits arbitrary upstream reason and errors have bounded messages and codes", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", logger: { info() {} },
    verifierService: { previewSubmission: async () => ({ githubLookup: { status: "unavailable", reason: "private-sentinel" } }) } });
  const run = await review.runOnce();
  assert.deepEqual(run.skipped, [{ sessionId: "pr", reason: "upstream_unavailable:github_lookup_unavailable" }]);
  assert.doesNotMatch(JSON.stringify(run), /private-sentinel/);
  review.verifierService.previewSubmission = async () => ({ outcome: "approved", githubLookup: { status: "verified", merged: true } });
  review.verifierService.verifySubmission = async () => { throw new Error("x".repeat(500)); };
  const failed = await review.runOnce();
  assert.deepEqual(failed.errors, [{ sessionId: "pr", code: "github_pr_review_failed", message: "x".repeat(256) }]);
});
async function add(store, id, mode = "github_pr", status = "submitted", requireClaimantBinding = false) {
  const job = { id, title: id, rewardAmount: 1, rewardAsset: "USDC", verifierMode: mode,
    lifecycle: { createdAt: "2026-09-01T00:00:00Z" },
    source: { type: "github_issue", repo: "owner/repo", issueNumber: 1 },
    verifierConfig: { handler: mode, version: 1, requireClaimantBinding, minimumScore: 80 } };
  return store.upsertSession({ sessionId: id, jobId: id, status, wallet, submittedAt,
    jobSnapshot: buildJobSnapshot(job), submission: normalizeSubmission({ prUrl: "https://github.com/owner/repo/pull/2",
      summary: "Fix issue #1", tests: "Local test passed" }) });
}

test("overdue warning counts beyond the first page but samples at most 50 IDs", async () => {
  const store = new MemoryStateStore();
  for (let i = 0; i < 103; i++) {
    await add(store, "overdue-" + i);
    await store.upsertMutationReceipt("github_pr_review_observation", "overdue-" + i,
      { previewOutcome: "rejected", merged: false, upstreamState: "closed" });
  }
  await add(store, "human", "human_fallback");
  const service = new GithubPrReviewService({ stateStore: store, githubToken: "fixture" });
  const status = await service.getStatus(new Date("2026-10-08T12:00:00Z"));
  const warning = status.warnings.find((item) => item.code === "github_pr_review_overdue");
  assert.equal(warning.count, 103);
  assert.equal(new Set(warning.sessionIds).size, 50);
  assert.ok(warning.sessionIds.includes("overdue-102"));
  assert.ok(!warning.sessionIds.includes("human"));
});

test("empty GitHub poll is explicitly idle while never-run remains not checked", async () => {
  const store = new MemoryStateStore();
  await add(store, "human", "human_fallback");
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token" });
  const now = new Date("2026-10-08T12:00:00Z");
  assert.equal((await review.getStatus(now)).githubUpstream.lastError, "github_not_checked");
  await review.runOnce(now);
  assert.deepEqual((await review.getStatus(new Date(+now + 86400_000))).githubUpstream,
    { ok: true, state: "idle", lastSuccessAt: null, lastError: null });
  await add(store, "new-pr");
  assert.equal((await review.getStatus(now)).githubUpstream.state, "pending");
  assert.equal((await review.getStatus(now)).githubUpstream.ok, false);
  assert.equal((await review.getStatus(now)).githubUpstream.lastError, "github_pending_first_poll");
});

test("pending is exactly all submitted non-auto sessions, including sessions older than the first page; SLA is warning only", async () => {
  const store = new MemoryStateStore();
  await add(store, "old-pr");
  await store.upsertMutationReceipt("github_pr_review_observation", "old-pr", { upstreamState: "closed", merged: false, previewOutcome: "rejected" });
  await add(store, "human", "human_fallback");
  for (let i = 0; i < 120; i++) await add(store, `auto-${i}`, i % 2 ? "deterministic" : "benchmark");
  for (const status of ["claimed", "rejected", "resolved", "disputed"]) await add(store, status, "github_pr", status);
  const service = new GithubPrReviewService({ stateStore: store, githubToken: "", verifierService: {
    previewSubmission: async () => ({ githubLookup: { state: "open", merged: false, ciStatus: "unknown" } })
  } });
  const now = new Date("2026-09-14T00:00:00Z");
  const queue = await service.pending({ now });
  assert.deepEqual(queue.items.map((i) => i.sessionId).sort(), ["human", "old-pr"]);
  assert.equal(queue.oldestAgeMs, 48 * 3_600_000);
  assert.equal(queue.items.find((i) => i.sessionId === "old-pr").upstream.state, "open");
  assert.deepEqual((await service.getStatus(new Date(now - 60_000))).warnings, []);
  assert.deepEqual((await service.getStatus(now)).warnings, []);
  const overdue = await service.getStatus(new Date(+now + 60_000));
  assert.equal(overdue.warnings[0].code, "github_pr_review_overdue");
  assert.equal(overdue.warnings[0].severity, "warning");
  assert.equal(overdue.warnings[0].count, 1);
  assert.deepEqual(overdue.warnings[0].sessionIds, ["old-pr"]);
  assert.equal(overdue.oldestAgeMs, 48 * 3_600_000 + 60_000);
});

async function liveFixture(intercept, required = false) {
  const store = new MemoryStateStore();
  await add(store, "pr", "github_pr", "submitted", required);
  const upstream = { merged: false, conclusion: "success", sha: "first" };
  const registry = new VerifierRegistry({ githubToken: "test-token", fetchImpl: async (url) => {
    const response = intercept?.(url);
    if (response) return response;
    if (url.endsWith("/status")) return Response.json({ statuses: [] });
    if (url.endsWith("/check-runs")) return Response.json({ check_runs: [{ name: "tests", status: "completed", conclusion: upstream.conclusion }] });
    if (url.endsWith("/reviews")) return Response.json([]);
    return Response.json({ html_url: "https://github.com/owner/repo/pull/2", state: upstream.merged ? "closed" : "open", merged: upstream.merged,
      user: { login: "VerifiedAuthor" },
      base: { repo: { id: 42, full_name: "owner/repo", created_at: "2026-08-24T00:00:00Z" } },
      head: { sha: upstream.sha }, title: "Fix #1", body: "body" in upstream ? upstream.body : `Closes #1. Averray claimant wallet: ${wallet}` });
  } });
  const writes = [];
  const platform = { resumeSession: (id) => store.getSession(id), ingestVerification: async (id, verdict) => {
    writes.push(verdict);
    const session = transitionSession(await store.getSession(id), verdict.outcome === "approved" ? "resolved" : verdict.outcome === "disputed" ? "disputed" : "rejected");
    await store.upsertSession(session);
    await store.upsertVerificationResult(id, verdict);
    return session;
  } };
  const verifier = new VerifierService(platform, store, undefined, registry);
  return { store, upstream, verifier, writes, review: new GithubPrReviewService({ stateStore: store, verifierService: verifier, githubToken: "token" }) };
}

test("poll retains the server-read PR author and footer binding even when the observation fingerprint is unchanged", async () => {
  const f = await liveFixture();
  await f.review.runOnce();
  await f.store.upsertMutationReceipt("github_pr_author", "pr", null);
  await f.review.runOnce();
  const receipt = await f.store.getMutationReceipt("github_pr_author", "pr");
  assert.equal(receipt.githubLookup.author.login, "VerifiedAuthor");
  assert.equal(receipt.githubLookup.claimantBinding.walletMatches, true);
  assert.equal(receipt.previewOutcome, "approved");
  assert.equal(f.writes.length, 0);
});

test("changed upstream with a rejected preview updates the observation without calling verifySubmission and stays submitted", async (t) => {
  const f = await liveFixture();
  f.upstream.conclusion = "failure";
  const settle = t.mock.method(f.verifier, "verifySubmission");
  await f.review.runOnce(new Date("2026-09-14T00:00:00Z"));
  const before = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.equal(settle.mock.callCount(), 0);

  f.upstream.sha = "changed-rejected-head";
  assert.equal((await f.verifier.previewSubmission({ sessionId: "pr" })).outcome, "rejected");
  const now = new Date("2026-09-14T00:30:00Z");
  const run = await f.review.runOnce(now);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.reviewed, []);
  assert.deepEqual(run.observed, ["pr"]);
  assert.equal(settle.mock.callCount(), 0);
  assert.equal(f.writes.length, 0);
  assert.equal((await f.store.getSession("pr")).status, "submitted");
  assert.deepEqual((await f.review.pending()).items.map((item) => item.sessionId), ["pr"]);
  const after = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal(after.observedAt, now.toISOString());
  assert.deepEqual((await f.review.runOnce()).observed, []);
  assert.equal(settle.mock.callCount(), 0);
});

test("changed upstream with an approved merged preview settles; non-approved baseline and unchanged ticks do not", async (t) => {
  const f = await liveFixture();
  f.upstream.conclusion = "failure";
  const settle = t.mock.method(f.verifier, "verifySubmission");
  await f.review.runOnce();
  await f.review.runOnce();
  assert.equal(settle.mock.callCount(), 0);
  f.upstream.merged = true;
  assert.equal((await f.verifier.previewSubmission({ sessionId: "pr" })).outcome, "approved");
  const run = await f.review.runOnce();
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.reviewed, [{ sessionId: "pr", outcome: "approved" }]);
  assert.equal(settle.mock.callCount(), 1);
  assert.deepEqual(settle.mock.calls[0].arguments, [{ sessionId: "pr", expectOutcome: "approved" }]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].outcome, "approved");
  assert.equal((await f.store.getSession("pr")).status, "resolved");
  await f.review.runOnce();
  assert.equal(settle.mock.callCount(), 1);
});

test("open green approved PR is observation-only and counted as waiting for merge", async (t) => {
  const f = await liveFixture();
  const settle = t.mock.method(f.verifier, "verifySubmission");
  assert.equal((await f.verifier.previewSubmission({ sessionId: "pr" })).outcome, "approved");
  await f.review.runOnce();
  assert.equal(settle.mock.callCount(), 0);
  assert.equal((await f.store.getSession("pr")).status, "submitted");
  const observation = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.equal(observation.previewOutcome, "approved");
  assert.equal(observation.merged, false);
  const snapshot = await createProductHealthSnapshotProvider({ stateStore: f.store, getRewardBankHealth: async () => ({}) })();
  assert.equal(snapshot.settlement.waitingForMerge, 1);
  assert.equal(snapshot.settlement.awaitingHumanReview, 0);
  assert.equal(snapshot.settlement.overdueReview, 0);
  assert.equal(snapshot.settlement.stuck, 0);
});

test("only literal merged true permits an approved complete preview to settle", async (t) => {
  for (const merged of [undefined, null, "true", 1]) {
    const f = await liveFixture();
    const settle = t.mock.method(f.verifier, "verifySubmission");
    t.mock.method(f.verifier, "previewSubmission", async () => ({ outcome: "approved",
      githubLookup: { status: "verified", complete: true, merged, headSha: "green-head" } }));
    const run = await f.review.runOnce();
    assert.deepEqual(run.errors, []);
    assert.deepEqual(run.reviewed, []);
    assert.deepEqual(run.observed, ["pr"]);
    assert.equal(settle.mock.callCount(), 0);
    assert.equal((await f.store.getSession("pr")).status, "submitted");
    const receipt = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
    assert.equal(receipt.previewOutcome, "approved");
    assert.equal(receipt.merged, false);
  }
});

test("merged non-approved PR records observation and never settles", async (t) => {
  const f = await liveFixture();
  const settle = t.mock.method(f.verifier, "verifySubmission");
  t.mock.method(f.verifier, "previewSubmission", async () => ({ outcome: "rejected",
    githubLookup: { status: "verified", merged: true, headSha: "merged-rejected" } }));
  const run = await f.review.runOnce();
  assert.deepEqual(run.observed, ["pr"]);
  assert.equal(settle.mock.callCount(), 0);
  assert.equal((await f.store.getMutationReceipt("github_pr_review_observation", "pr")).previewOutcome, "rejected");
  assert.equal((await f.store.getSession("pr")).status, "submitted");
});

test("first observation of an approved merged PR settles once with the server-side outcome guard", async (t) => {
  const f = await liveFixture();
  f.upstream.merged = true;
  const settle = t.mock.method(f.verifier, "verifySubmission");
  const pendingBeforeSettlement = await f.review.pending();
  const now = new Date("2026-10-07T18:30:00Z");
  const run = await f.review.runOnce(now);
  assert.deepEqual(run.errors, []);
  assert.deepEqual(run.reviewed, [{ sessionId: "pr", outcome: "approved" }]);
  assert.deepEqual(settle.mock.calls[0].arguments, [{ sessionId: "pr", expectOutcome: "approved" }]);
  assert.equal((await f.store.getSession("pr")).status, "resolved");
  assert.equal((await f.store.getMutationReceipt("github_pr_review_observation", "pr")).previewOutcome, "approved");
  await f.review.runOnce(now);
  assert.equal(settle.mock.callCount(), 1);
  // Receipt loss and even a stale queue snapshot cannot pay a resolved session again.
  t.mock.method(f.store, "getMutationReceipt", async () => undefined);
  t.mock.method(f.review, "pending", async () => pendingBeforeSettlement);
  await f.review.runOnce(now);
  assert.equal(settle.mock.callCount(), 1);
});

test("an unchanged approved fingerprint retries failed settlement and also recovers a legacy observation receipt", async (t) => {
  for (const legacy of [false, true]) {
    const f = await liveFixture();
    f.upstream.merged = true;
    const original = f.verifier.verifySubmission.bind(f.verifier);
    let calls = 0;
    t.mock.method(f.verifier, "verifySubmission", async (args) => {
      calls += 1;
      assert.equal(args.expectOutcome, "approved");
      if (calls === 1) throw new Error("settlement temporarily unavailable");
      return original(args);
    });
    const first = await f.review.runOnce();
    assert.equal(first.errors.length, 1);
    assert.equal((await f.store.getSession("pr")).status, "submitted");
    const receipt = await f.store.getMutationReceipt("github_pr_review_observation", "pr");
    assert.equal(receipt.previewOutcome, "approved");
    if (legacy) {
      delete receipt.previewOutcome;
      await f.store.upsertMutationReceipt("github_pr_review_observation", "pr", receipt);
    }
    const second = await f.review.runOnce();
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.reviewed, [{ sessionId: "pr", outcome: "approved" }]);
    assert.equal(calls, 2);
    assert.equal(f.writes.length, 1);
    assert.equal((await f.store.getSession("pr")).status, "resolved");
  }
});

test("poller GitHub health reports unavailable, partial, recovered and stale reads without raw error text", async (t) => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  let lookup = { status: "unavailable", reason: "github_api_401" };
  const verifySubmission = t.mock.fn();
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", intervalMs: 60_000,
    verifierService: { previewSubmission: async () => ({ outcome: "rejected", githubLookup: lookup }), verifySubmission } });
  const now = new Date("2026-10-07T18:30:00Z");
  assert.deepEqual((await review.getStatus(now)).githubUpstream,
    { ok: false, lastSuccessAt: null, lastError: "github_not_checked" });
  await review.runOnce(now);
  assert.deepEqual((await review.getStatus(now)).githubUpstream,
    { ok: false, lastSuccessAt: null, lastError: "github_api_401" });
  lookup = { status: "unavailable", reason: "private token and request details must stay out of health" };
  await review.runOnce(now);
  assert.equal((await review.getStatus(now)).githubUpstream.lastError, "github_lookup_unavailable");
  lookup = { status: "verified", partial: { reviews: "unavailable" } };
  await review.runOnce(now);
  assert.equal((await review.getStatus(now)).githubUpstream.lastError, "github_lookup_partial");
  lookup = { status: "verified", merged: false, headSha: "healthy" };
  await review.runOnce(now);
  assert.deepEqual((await review.getStatus(now)).githubUpstream,
    { ok: true, lastSuccessAt: now.toISOString(), lastError: null });
  assert.deepEqual((await review.getStatus(new Date(+now + 120_001))).githubUpstream,
    { ok: false, lastSuccessAt: now.toISOString(), lastError: "github_read_stale" });
  assert.equal(verifySubmission.mock.callCount(), 0);
});

test("approved preview cannot settle partial upstream evidence or a session that left submitted", async (t) => {
  for (const partial of [true, false]) {
    const store = new MemoryStateStore();
    await add(store, "pr");
    const verifySubmission = t.mock.fn();
    const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", verifierService: {
      previewSubmission: async () => {
        if (!partial) await store.upsertSession({ ...await store.getSession("pr"), status: "resolved" });
        return { outcome: "approved", githubLookup: { status: "verified", merged: true,
          partial: { reviews: partial ? "unavailable" : "available" } } };
      }, verifySubmission
    } });
    await review.runOnce();
    assert.equal(verifySubmission.mock.callCount(), 0);
  }
});

test("one healthy GitHub item cannot hide another failed read in the same poll", async () => {
  const store = new MemoryStateStore();
  await add(store, "a-unavailable");
  await add(store, "z-healthy");
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", verifierService: {
    previewSubmission: async ({ sessionId }) => ({ outcome: "rejected", githubLookup: sessionId === "z-healthy"
      ? { status: "verified", headSha: "good" } : { status: "unavailable", reason: "github_api_403" } })
  } });
  const now = new Date("2026-10-07T18:30:00Z");
  await review.runOnce(now);
  assert.deepEqual((await review.getStatus(now)).githubUpstream,
    { ok: false, lastSuccessAt: now.toISOString(), lastError: "github_api_403" });
});

test("every other preview outcome is observation-only and leaves the session in the submitted queue", async (t) => {
  for (const outcome of ["disputed", "platform_fault", "inconclusive", "unknown", undefined]) {
    const store = new MemoryStateStore();
    await add(store, "pr");
    const githubLookup = { status: "verified", merged: true, state: "closed", headSha: "first" };
    const verifySubmission = t.mock.fn(async () => { throw new Error("Must not settle a non-approved preview"); });
    const review = new GithubPrReviewService({ stateStore: store, githubToken: "token", verifierService: {
      previewSubmission: async () => ({ outcome, githubLookup }), verifySubmission
    } });
    await review.runOnce(new Date("2026-09-14T00:00:00Z"));
    const before = await store.getMutationReceipt("github_pr_review_observation", "pr");
    githubLookup.headSha = "changed";
    const now = new Date("2026-09-14T00:30:00Z");
    const run = await review.runOnce(now);
    assert.equal(verifySubmission.mock.callCount(), 0, `preview: ${outcome}`);
    assert.deepEqual(run.errors, []);
    assert.deepEqual(run.reviewed, []);
    assert.deepEqual(run.observed, ["pr"]);
    assert.equal((await store.getSession("pr")).status, "submitted");
    assert.deepEqual((await review.pending()).items.map((item) => item.sessionId), ["pr"]);
    const after = await store.getMutationReceipt("github_pr_review_observation", "pr");
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.equal(after.observedAt, now.toISOString());
  }
});

test("a closed unmerged review observation starts a 7 day cooldown and a repeat read does not extend it", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const lookup = {
    status: "verified",
    state: "closed",
    merged: false,
    pullNumber: 9,
    closedAt: "2026-10-01T00:00:00.000Z",
    author: { login: "worker" },
    closedBy: { login: "maintainer" },
    claimantBinding: { status: "matched" },
    headSha: "closed-head",
    baseRepo: { id: 424242, fullName: "new/name" },
    partial: { status: "available", checkRuns: "available", reviews: "available" }
  };
  const review = new GithubPrReviewService({
    stateStore: store,
    githubToken: "token",
    logger: { info() {} },
    repoCooldown: { mode: "log", days: 7, repeatDays: 30 },
    verifierService: { previewSubmission: async () => ({ outcome: "rejected", githubLookup: lookup }) }
  });
  const now = new Date("2026-10-14T00:00:00.000Z");
  await review.runOnce(now);
  const record = await store.getServiceState("maintainer-repo-cooldown:424242");
  assert.equal(record.cooldownReason, "maintainer_close");
  assert.equal(record.cooldownUntil, "2026-10-08T00:00:00.000Z");
  assert.equal(record.fullName, "new/name");
  assert.equal(record.closeCount30d, 1);
  lookup.headSha = "still-closed";
  await review.runOnce(new Date(now.getTime() + 24 * 60 * 60 * 1000));
  const again = await store.getServiceState("maintainer-repo-cooldown:424242");
  assert.equal(again.cooldownUntil, record.cooldownUntil);
  assert.equal(again.closeCount30d, 1);
});

test("an open pull request rejection observed by the review poll starts no cooldown", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const review = new GithubPrReviewService({
    stateStore: store,
    githubToken: "token",
    logger: { info() {} },
    verifierService: {
      previewSubmission: async () => ({
        outcome: "rejected",
        githubLookup: {
          status: "verified",
          state: "open",
          merged: false,
          pullNumber: 9,
          baseRepo: { id: 424242, full_name: "old/name" }
        }
      })
    }
  });
  await review.runOnce(new Date("2026-10-14T00:00:00.000Z"));
  assert.equal(await store.getServiceState("maintainer-repo-cooldown:424242"), undefined);
});

test("admin run authenticates as admin and persists the same handler verdict as verifier run; preview remains read-only", async () => {
  const outcomes = [];
  for (const pathname of ["/admin/verifier/run", "/verifier/run"]) {
    const f = await liveFixture();
    f.upstream.merged = true;
    const auth = [], replies = [];
    const route = createVerifierRoutes({ verifierService: f.verifier,
      authMiddleware: async (_r, _u, o) => { auth.push(o); return { wallet }; },
      enforceLimit: async () => {}, rateLimitConfig: {}, readJsonBody: async () => ({ sessionId: "pr" }),
      respond: (_r, _s, body) => replies.push(body) });
    await route({ request: { method: "POST" }, response: {}, pathname, url: new URL(pathname, "http://localhost") });
    assert.equal(auth[0].requireRole, pathname.startsWith("/admin") ? "admin" : "verifier");
    assert.equal(f.writes.length, 1);
    assert.equal(replies[0].outcome, f.writes[0].outcome);
    outcomes.push(f.writes[0].outcome);
  }
  assert.deepEqual(outcomes, ["approved", "approved"]);
});

const selfMergeLookup = (extra = {}) => ({
  status: "verified", merged: true, state: "closed", headSha: "merged-head", partial: {},
  ...extra
});

function selfMergeReview(store, lookup, { mode = "enforce", verify } = {}) {
  const calls = [];
  const review = new GithubPrReviewService({
    stateStore: store,
    githubToken: "token",
    logger: { info() {}, warn() {} },
    selfMerge: { mode },
    verifierService: {
      previewSubmission: async () => ({ outcome: "approved", githubLookup: lookup }),
      verifySubmission: verify ?? (async () => { calls.push("verify"); return { outcome: "approved" }; }),
      slashJobStake: async () => { calls.push("slash"); },
      resolveSinglePayout: async () => { calls.push("payout"); }
    }
  });
  return { review, calls };
}

test("a merger who is the pull author is held for human review and never auto-slashed", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const lookup = selfMergeLookup({
    author: { id: 42, login: "author-now" },
    mergedBy: { id: 42, login: "author-before" },
    repoOwner: { id: 9, login: "someone-else" }
  });
  const { review, calls } = selfMergeReview(store, lookup);
  const run = await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(calls, []);
  assert.deepEqual(run.reviewed, []);
  assert.ok(run.skipped.some((row) => row.sessionId === "pr" && row.reason === "github_pr_self_merge_review"));
  const observation = await store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.equal(observation.holdReason, "github_pr_self_merge_review");
  assert.equal(githubReviewDisposition(observation), "human_review");
  assert.equal((await store.getSession("pr")).status, "submitted");
  assert.equal((await readGithubPrSelfMergeStatus(store)).held, 1);
  await review.runOnce(new Date("2026-10-08T12:30:00.000Z"));
  assert.deepEqual(calls, []);
  assert.equal((await readGithubPrSelfMergeStatus(store)).held, 1);
});

test("log mode records the self-merge hold and still settles", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const lookup = selfMergeLookup({
    author: { id: 42, login: "author-now" },
    mergedBy: { id: 42, login: "author-before" }
  });
  const calls = [];
  const { review } = selfMergeReview(store, lookup, {
    mode: "log",
    verify: async () => {
      calls.push("verify");
      const session = await store.getSession("pr");
      await store.upsertSession({ ...session, status: "resolved" });
      return { outcome: "approved" };
    }
  });
  await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(calls, ["verify"]);
  assert.equal((await store.getSession("pr")).status, "resolved");
  const observation = await store.getMutationReceipt("github_pr_review_observation", "pr");
  assert.equal(observation.holdReason, undefined);
  const status = await readGithubPrSelfMergeStatus(store);
  assert.equal(status.wouldHold, 1);
  assert.equal(status.held, 0);
});

test("an unrelated maintainer merge still auto-settles, and a matching login is not a self-merge", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const unrelated = selfMergeLookup({
    author: { id: 1, login: "worker" },
    mergedBy: { id: 2, login: "maintainer" },
    repoOwner: { id: 3, login: "owner" }
  });
  const first = selfMergeReview(store, unrelated);
  await first.review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(first.calls, ["verify"]);
  assert.equal((await store.getMutationReceipt("github_pr_review_observation", "pr"))?.holdReason, undefined);

  const named = new MemoryStateStore();
  await add(named, "pr");
  const session = await named.getSession("pr");
  await named.upsertSession({ ...session, submission: { ...session.submission, author: "same-person" } });
  const footer = selfMergeReview(named, selfMergeLookup({
    author: { login: "same-person" },
    mergedBy: { login: "same-person" }
  }));
  await footer.review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(footer.calls, ["verify"]);
  assert.equal((await readGithubPrSelfMergeStatus(named)).held, 0);
  assert.equal((await readGithubPrSelfMergeStatus(named)).ambiguous, 1);
});

test("a repo owner already linked to the claimant wallet holds the payout", async () => {
  const store = new MemoryStateStore();
  await add(store, "prior", "github_pr", "resolved");
  await store.upsertMutationReceipt("github_pr_author", "prior", {
    githubLookup: {
      status: "verified",
      author: { id: 50, login: "owner" },
      claimantBinding: { status: "matched", walletMatches: true }
    }
  });
  await add(store, "pr");
  const linked = selfMergeReview(store, selfMergeLookup({
    author: { id: 99, login: "sock" },
    mergedBy: { id: 50, login: "owner" },
    repoOwner: { id: 50, login: "owner" }
  }));
  await linked.review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(linked.calls, []);
  assert.equal((await store.getSession("pr")).status, "submitted");

  const fresh = new MemoryStateStore();
  await add(fresh, "pr");
  const unlinked = selfMergeReview(fresh, selfMergeLookup({
    author: { id: 99, login: "sock" },
    mergedBy: { id: 50, login: "owner" },
    repoOwner: { id: 50, login: "owner" }
  }));
  await unlinked.review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(unlinked.calls, ["verify"]);
});

test("the session's own author receipt is not a link used to decide that session", async () => {
  const store = new MemoryStateStore();
  await add(store, "prior", "github_pr", "resolved");
  await store.upsertMutationReceipt("github_pr_author", "prior", {
    githubLookup: {
      status: "verified",
      author: { id: 50, login: "owner", type: "User" },
      claimantBinding: { status: "matched", walletMatches: true }
    }
  });
  await add(store, "pr");
  await store.upsertMutationReceipt("github_pr_author", "pr", {
    githubLookup: {
      status: "verified",
      author: { id: 99, login: "sock", type: "User" },
      claimantBinding: { status: "matched", walletMatches: true }
    }
  });
  const { review, calls } = selfMergeReview(store, selfMergeLookup({
    author: { id: 99, login: "sock", type: "User" },
    mergedBy: { id: 50, login: "owner", type: "User" },
    repoOwner: { id: 50, login: "owner", type: "User" },
    claimantBinding: { status: "matched", walletMatches: true }
  }));
  await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(calls, []);
  assert.equal((await store.getSession("pr")).status, "submitted");
});

test("an owner-linked hold survives a second poll after the session writes its own author receipt", async () => {
  const store = new MemoryStateStore();
  await add(store, "prior", "github_pr", "resolved");
  await store.upsertMutationReceipt("github_pr_author", "prior", {
    githubLookup: {
      status: "verified",
      author: { id: 50, login: "owner", type: "User" },
      claimantBinding: { status: "matched", walletMatches: true }
    }
  });
  await add(store, "pr");
  const { review, calls } = selfMergeReview(store, selfMergeLookup({
    author: { id: 99, login: "sock", type: "User" },
    mergedBy: { id: 50, login: "owner", type: "User" },
    repoOwner: { id: 50, login: "owner", type: "User" },
    claimantBinding: { status: "matched", walletMatches: true }
  }));
  await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  await review.runOnce(new Date("2026-10-08T12:30:00.000Z"));
  assert.deepEqual(calls, []);
  assert.equal((await store.getSession("pr")).status, "submitted");
  assert.equal((await store.getMutationReceipt("github_pr_review_observation", "pr")).holdReason, "github_pr_self_merge_review");
});

test("a recorded hold stays held when a later scan would allow settlement", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  await store.upsertMutationReceipt("github_pr_review_observation", "pr", {
    holdReason: "github_pr_self_merge_review", merged: true, previewOutcome: "approved", upstreamState: "closed"
  });
  const calls = [];
  const review = new GithubPrReviewService({
    stateStore: store, githubToken: "token", logger: { info() {}, warn() {} },
    selfMerge: { mode: "enforce" },
    loadPersonLinks: async () => ({ measured: true, pairs: [] }),
    verifierService: {
      previewSubmission: async () => ({ outcome: "approved", githubLookup: selfMergeLookup({
        author: { id: 1, login: "worker", type: "User" },
        mergedBy: { id: 2, login: "maintainer", type: "User" },
        repoOwner: { id: 3, login: "owner", type: "User" }
      }) }),
      verifySubmission: async () => { calls.push("verify"); return { outcome: "approved" }; },
      slashJobStake: async () => { calls.push("slash"); }
    }
  });
  await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(calls, []);
  assert.equal((await store.getSession("pr")).status, "submitted");
});

test("a link-scan failure on the second poll keeps the hold and an unread scan does not settle in enforce mode", async () => {
  const store = new MemoryStateStore();
  await add(store, "prior", "github_pr", "resolved");
  await store.upsertMutationReceipt("github_pr_author", "prior", {
    githubLookup: {
      status: "verified",
      author: { id: 50, login: "owner", type: "User" },
      claimantBinding: { status: "matched", walletMatches: true }
    }
  });
  await add(store, "pr");
  let ticks = 0;
  const calls = [];
  const review = new GithubPrReviewService({
    stateStore: store, githubToken: "token", logger: { info() {}, warn() {} },
    selfMerge: { mode: "enforce" },
    loadPersonLinks: async (stateStore) => {
      ticks += 1;
      if (ticks > 1) throw new Error("link scan failed");
      return loadGithubPersonLinks(stateStore);
    },
    verifierService: {
      previewSubmission: async () => ({ outcome: "approved", githubLookup: selfMergeLookup({
        author: { id: 99, login: "sock", type: "User" },
        mergedBy: { id: 50, login: "owner", type: "User" },
        repoOwner: { id: 50, login: "owner", type: "User" },
        claimantBinding: { status: "matched", walletMatches: true }
      }) }),
      verifySubmission: async () => { calls.push("verify"); return { outcome: "approved" }; },
      slashJobStake: async () => { calls.push("slash"); }
    }
  });
  await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  await review.runOnce(new Date("2026-10-08T12:30:00.000Z"));
  assert.deepEqual(calls, []);
  assert.equal((await store.getSession("pr")).status, "submitted");

  const fresh = new MemoryStateStore();
  await add(fresh, "pr");
  const blocked = new GithubPrReviewService({
    stateStore: fresh, githubToken: "token", logger: { info() {}, warn() {} },
    selfMerge: { mode: "enforce" },
    loadPersonLinks: async () => { throw new Error("link scan failed"); },
    verifierService: {
      previewSubmission: async () => ({ outcome: "approved", githubLookup: selfMergeLookup({
        author: { id: 1, login: "worker", type: "User" },
        mergedBy: { id: 2, login: "maintainer", type: "User" },
        repoOwner: { id: 3, login: "owner", type: "User" }
      }) }),
      verifySubmission: async () => { calls.push("verify-fresh"); return { outcome: "approved" }; },
      slashJobStake: async () => { calls.push("slash"); }
    }
  });
  await blocked.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.equal(calls.includes("verify-fresh"), false);
  assert.equal(calls.includes("slash"), false);
  assert.equal((await fresh.getSession("pr")).status, "submitted");
  assert.equal((await fresh.getMutationReceipt("github_pr_review_observation", "pr"))?.holdReason, undefined);
  assert.equal((await readGithubPrSelfMergeStatus(fresh)).held, 0);
  blocked.loadPersonLinks = async () => ({ measured: true, pairs: [] });
  await blocked.runOnce(new Date("2026-10-08T12:30:00.000Z"));
  assert.equal(calls.includes("verify-fresh"), true);
  assert.equal((await fresh.getSession("pr")).status, "submitted");
});

test("a bot merger is counted and not auto-settled in enforce mode, and log mode still settles", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const lookup = selfMergeLookup({
    author: { id: 1, login: "worker", type: "User" },
    mergedBy: { id: 2, login: "github-actions[bot]", type: "Bot" },
    repoOwner: { id: 1, login: "worker", type: "User" }
  });
  const held = selfMergeReview(store, lookup);
  await held.review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(held.calls, []);
  assert.equal((await readGithubPrSelfMergeStatus(store)).held, 1);
  assert.equal((await readGithubPrSelfMergeStatus(store)).ambiguous, 0);
  assert.equal((await store.getMutationReceipt("github_pr_review_observation", "pr")).holdReason, "github_pr_self_merge_review");
  assert.equal((await store.getMutationReceipt("github_pr_review_observation", "pr")).selfMergeBasis, "bot_merger");

  const logging = new MemoryStateStore();
  await add(logging, "pr");
  const calls = [];
  const { review } = selfMergeReview(logging, lookup, {
    mode: "log",
    verify: async () => {
      calls.push("verify");
      const session = await logging.getSession("pr");
      await logging.upsertSession({ ...session, status: "resolved" });
      return { outcome: "approved" };
    }
  });
  await review.runOnce(new Date("2026-10-08T12:00:00.000Z"));
  assert.deepEqual(calls, ["verify"]);
  assert.equal((await logging.getMutationReceipt("github_pr_review_observation", "pr"))?.holdReason, undefined);
  assert.equal((await readGithubPrSelfMergeStatus(logging)).wouldHold, 1);
  assert.equal((await readGithubPrSelfMergeStatus(logging)).held, 0);
});

test("held sessions are listed on review status and become overdue after the SLA without session ids on the warning", async () => {
  const store = new MemoryStateStore();
  await add(store, "old-hold");
  await add(store, "young-hold");
  const young = await store.getSession("young-hold");
  const old = await store.getSession("old-hold");
  await store.upsertSession({ ...young, submittedAt: "2026-09-01T00:00:00.000Z" });
  await store.upsertSession({ ...old, submittedAt: "2026-09-01T00:00:00.000Z" });
  const now = new Date("2026-10-08T12:00:00.000Z");
  await store.upsertMutationReceipt("github_pr_review_observation", "old-hold", {
    holdReason: "github_pr_self_merge_review", heldAt: new Date(+now - 49 * 3_600_000).toISOString(),
    merged: true, previewOutcome: "approved", upstreamState: "closed"
  });
  await store.upsertMutationReceipt("github_pr_review_observation", "young-hold", {
    holdReason: "github_pr_self_merge_review", heldAt: new Date(+now - 3_600_000).toISOString(),
    merged: true, previewOutcome: "approved", upstreamState: "closed"
  });
  const service = new GithubPrReviewService({ stateStore: store, githubToken: "fixture" });
  const status = await service.getStatus(now);
  assert.equal(status.selfMergeHolds, 2);
  assert.ok(status.selfMergeHoldSessionIds.includes("old-hold"));
  assert.ok(status.selfMergeHoldSessionIds.includes("young-hold"));
  const warning = status.warnings.find((item) => item.code === "github_pr_self_merge_hold_overdue");
  assert.equal(warning.count, 1);
  assert.equal(warning.oldestAgeMs, 49 * 3_600_000);
  assert.equal(warning.sessionIds, undefined);
  assert.match(warning.message, /operator releases it/);
});

test("three PR 404s with a complete sibling survive restart and only list the submitted session", async (t) => {
  const f = await liveFixture((url) => url.endsWith("/pulls/2") && new Response(null, { status: 404 }));
  await add(f.store, "healthy");
  const verifySubmission = t.mock.method(f.verifier, "verifySubmission");
  const preview = f.verifier.previewSubmission.bind(f.verifier);
  f.verifier.previewSubmission = (args) => args.sessionId === "healthy"
    ? { githubLookup: { status: "verified", merged: false } } : preview(args);
  const fetchImpl = t.mock.fn();
  const make = () => new GithubPrReviewService({ stateStore: f.store, verifierService: f.verifier,
    githubToken: "fixture", fetchImpl, logger: {} });
  let review = make();
  const first = new Date(submittedAt);
  for (let n = 1; n <= 4; n++) {
    if (n === 3) review = make();
    const now = new Date(+first + (n - 1) * 60_000);
    const run = await review.runOnce(now);
    const status = await review.getStatus(now);
    assert.deepEqual(run.errors, []);
    assert.equal(run.consecutiveUpstreamUnavailableRuns, n < 3 ? n : 0);
    assert.equal(run.counts.upstreamUnavailable, n < 3 ? 1 : 0);
    assert.equal(run.skipReasons.upstream_gone ?? 0, n < 3 ? 0 : 1);
    assert.equal(status.githubUpstream.ok, n >= 3);
    assert.equal(status.githubUpstream.lastError, n < 3 ? "github_api_404" : null);
    assert.deepEqual(status.upstreamGone, n < 3 ? [] : [{ sessionId: "pr", endpoint: "/repos/owner/repo/pulls/2",
      status: 404, runs: n, firstSeenAt: first.toISOString() }]);
    assert.deepEqual(status.warnings.map(({ code, count, sessionIds }) => ({ code, count, sessionIds })),
      n < 3 ? [] : [{ code: "github_pr_review_upstream_gone", count: 1, sessionIds: ["pr"] }]);
    assert.equal((await f.store.getSession("pr")).status, "submitted");
    assert.deepEqual(run.reviewed, []);
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(verifySubmission.mock.callCount(), 0);
  assert.deepEqual(f.writes, []);
});

test("404 and 410 require authenticated access in this poll, and a failed probe breaks the streak", async (t) => {
  for (const code of [404, 410]) {
    const store = new MemoryStateStore();
    await add(store, "missing");
    await add(store, "also-missing");
    const verifySubmission = t.mock.fn();
    let result = 200;
    const probes = [];
    const review = new GithubPrReviewService({ stateStore: store, githubToken: "fixture", logger: {},
      fetchImpl: async (url, options) => {
        probes.push([url, options.headers.authorization]);
        if (result === "network") throw new Error("unreachable");
        return Response.json({ id: 12 }, { status: result });
      },
      verifierService: { verifySubmission, previewSubmission: () => ({ outcome: "approved",
        githubLookup: { status: "unavailable", merged: true, reason: "github_api_" + code } }) } });
    for (const [http, gone] of [[200, false], [200, false], [401, false], ["network", false], [403, false],
      [200, false], [200, false], [200, true], [401, false]]) {
      result = http;
      const run = await review.runOnce();
      assert.equal(run.counts.upstreamUnavailable, gone ? 0 : 2);
      assert.equal(run.skipReasons.upstream_gone ?? 0, gone ? 2 : 0);
      const status = await review.getStatus();
      assert.equal(status.githubUpstream.ok, gone);
      assert.equal(status.upstreamGone.length, gone ? 2 : 0);
      assert.equal(status.warnings.some((w) => w.code === "github_pr_review_read_failures"),
        run.consecutiveUpstreamUnavailableRuns >= 3);
    }
    assert.deepEqual(probes, Array(9).fill(["https://api.github.com/user", "Bearer fixture"]));
    assert.equal(verifySubmission.mock.callCount(), 0);
  }
});

test("real HTTP errors and transport failures stay unavailable even alongside proven access", async () => {
  for (const status of [401, 403, 429, 500, 502, "network", "timeout"]) {
    const f = await liveFixture((url) => {
      if (!url.endsWith("/pulls/2")) return;
      if (typeof status === "string") throw new Error(status);
      return new Response(null, { status });
    });
    await add(f.store, "healthy");
    const preview = f.verifier.previewSubmission.bind(f.verifier);
    f.verifier.previewSubmission = (args) => args.sessionId === "healthy"
      ? { githubLookup: { status: "verified", merged: false } } : preview(args);
    f.review.logger = {};
    for (let n = 1; n <= 3; n++) {
      const run = await f.review.runOnce();
      assert.equal(run.counts.upstreamUnavailable, 1);
      assert.equal(run.consecutiveUpstreamUnavailableRuns, n);
      const health = await f.review.getStatus();
      assert.equal(health.githubUpstream.ok, false);
      assert.deepEqual(health.upstreamGone, []);
      assert.deepEqual(health.warnings.map((w) => w.code), n === 3 ? ["github_pr_review_read_failures"] : []);
    }
  }
});

test("only a required repository 410 counts, and partial checks cannot prove access", async () => {
  let required = true;
  const f = await liveFixture((url) => {
    if (url.endsWith("/owner/repo")) return new Response(null, { status: 410 });
    if (required && url.endsWith("/pulls/2")) return Response.json({ state: "open", head: { sha: "abc" } });
  });
  await add(f.store, "partial");
  let access = false;
  const preview = f.verifier.previewSubmission.bind(f.verifier);
  f.verifier.previewSubmission = (args) => args.sessionId === "partial"
    ? { githubLookup: { status: "verified", partial: { reviews: "unavailable" } } } : preview(args);
  const review = new GithubPrReviewService({ stateStore: f.store, verifierService: f.verifier,
    githubToken: "fixture", logger: {}, fetchImpl: async () => Response.json({ id: 42 }, { status: access ? 200 : 403 }) });
  for (let n = 0; n < 3; n++) assert.equal((await review.runOnce()).counts.upstreamUnavailable, 2);
  access = true;
  for (let n = 0; n < 3; n++) await review.runOnce();
  const status = await review.getStatus();
  assert.equal(status.upstreamGone[0].endpoint, "/repos/owner/repo");
  assert.equal(status.upstreamGone[0].status, 410);
  assert.equal(status.githubUpstream.lastError, "github_lookup_partial");
  assert.equal(status.warnings.find((w) => w.code === "github_pr_review_read_failures").upstreamUnavailableCount, 1);
  required = false;
  assert.equal((await review.runOnce()).counts.upstreamUnavailable, 1);
  assert.deepEqual((await review.getStatus()).upstreamGone, []);
});

test("a complete, unchanged read resets missing evidence and preserves existing observations", async () => {
  const store = new MemoryStateStore();
  await add(store, "pr");
  const healthy = { status: "verified", state: "open", merged: false, headSha: "same" };
  let githubLookup = healthy;
  const review = new GithubPrReviewService({ stateStore: store, githubToken: "fixture", logger: {},
    fetchImpl: async () => Response.json({ id: 42 }),
    verifierService: { previewSubmission: () => ({ githubLookup }) } });
  await review.runOnce();
  const read = () => store.getMutationReceipt("github_pr_review_observation", "pr");
  const initial = await read();
  githubLookup = { status: "unavailable", reason: "github_api_404" };
  for (let i = 0; i < 3; i++) await review.runOnce();
  assert.equal((await read()).fingerprint, initial.fingerprint);
  assert.equal((await review.getStatus()).waitingForMerge, 0);
  githubLookup = healthy;
  await review.runOnce();
  assert.equal((await review.getStatus()).waitingForMerge, 1);
  assert.equal((await read()).observedAt, initial.observedAt);
  githubLookup = { status: "unavailable", reason: "github_api_410" };
  await review.runOnce();
  assert.equal((await read()).missingUpstream.runs, 1);
});

test("merged previews require review with hold and gone precedence", () => {
  for (const previewOutcome of ["approved", "rejected", "disputed"]) {
    const merged = { merged: true, previewOutcome };
    assert.equal(githubReviewDisposition(merged), "operator_review");
    const gone = { ...merged, missingUpstream: { runs: 3 } };
    assert.equal(githubReviewDisposition(gone), "upstream_gone");
    assert.equal(githubReviewDisposition({ ...gone, holdReason: "github_pr_self_merge_review" }), "human_review");
  }
  assert.equal(githubReviewDisposition(), "awaiting_evidence");
  assert.equal(githubReviewDisposition({ upstreamState: "open", merged: false }), "waiting_for_merge");
  assert.equal(githubReviewDisposition({ upstreamState: "closed", merged: false }), "operator_review");
});

test("merged claimant failures age once, refresh on body alone and settle only after correction", async t => {
  const f = await liveFixture(undefined, true);
  const settle = t.mock.method(f.verifier, "verifySubmission");
  const read = () => f.store.getMutationReceipt("github_pr_review_observation", "pr");
  Object.assign(f.upstream, { merged: true, body: "Closes #1. private-upstream" });
  await f.review.runOnce();
  const first = await read();
  assert.equal(first.previewOutcome, "rejected");
  assert.equal(first.previewReasonCode, "GITHUB_PR_EVIDENCE_INCOMPLETE");
  assert.equal(first.workerAction, "claimant_line_missing");
  const result = await f.verifier.getResult("pr");
  assert.equal(result.status, "verifying");
  assert.deepEqual(result.workerAction, { code: first.workerAction, acceptedLabels: AVERRAY_CLAIMANT_LABELS,
    message: "Edit the pull request description to include one labelled line with the claimant wallet or claim session. The next review run will re-read it." });
  for (const hours of [47, 49]) {
    const now = new Date(Date.parse(submittedAt) + hours * 3600000);
    const health = await createProductHealthSnapshotProvider({ stateStore: f.store, now: () => now, getRewardBankHealth: async () => ({}) })();
    assert.equal(health.settlement.overdueReview, Number(hours > 48));
    assert.equal((await f.review.getStatus(now)).overdueReview, Number(hours > 48));
  }
  await f.store.upsertMutationReceipt("github_pr_review_observation", "pr", { ...first, previewReasonCode: "OLD" });
  await f.review.runOnce();
  assert.equal((await read()).previewReasonCode, first.previewReasonCode);
  f.upstream.body = "Closes #1. Averray claimant wallet: 0x" + "b".repeat(40);
  await f.review.runOnce();
  assert.equal((await read()).workerAction, "claimant_line_mismatched");
  assert.equal((await f.verifier.getResult("pr")).workerAction.code, "claimant_line_mismatched");
  assert.equal(settle.mock.callCount(), 0);
  delete f.upstream.body;
  await f.review.runOnce();
  assert.equal((await read()).fingerprint, first.fingerprint);
  assert.equal((await read()).workerAction, null);
  assert.equal((await read()).previewOutcome, "approved");
  await f.review.runOnce();
  assert.equal(settle.mock.callCount(), 1);
});

test("no claimant instruction for optional binding, unreadable body or unavailable read after a missing line", async () => {
  for (const required of [false, true]) {
    let offline = false;
    const f = await liveFixture(() => offline && new Response(null, { status: 503 }), required);
    for (const body of ["Closes #1.", undefined, "Closes #1.", "offline"]) {
      f.upstream.body = body;
      offline = body === "offline";
      await f.review.runOnce();
      assert.equal("workerAction" in await f.verifier.getResult("pr"), required && Boolean(body) && !offline);
    }
  }
});
