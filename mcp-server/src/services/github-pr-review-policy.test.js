import { GithubPrReviewService } from "./github-pr-review-service.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VerifierRegistry, summarizeGithubChecks } from "./verifier-handlers.js";
import { VerifierService } from "./verifier-service.js";
import { MemoryStateStore } from "../core/state-store.js";
import { buildJobSnapshot } from "../core/job-snapshot.js";
import { normalizeSubmission } from "../core/submission.js";

test("CI excludes deployment authorization, preserves real failures, and marks action_required unknown", () => {
  const summarize = (statuses, runs = []) => summarizeGithubChecks({ state: "failure", statuses }, { check_runs: runs });
  const deployment = { context: "Vercel", state: "failure", description: "Authorization required to deploy." };
  const excluded = summarize([deployment, { ...deployment, context: "Vercel – web" }]);
  assert.equal(excluded.ciStatus, "unknown");
  assert.equal(excluded.ciExclusions.length, 2);
  assert.deepEqual(excluded.ciExclusions[0], { context: "Vercel", description: deployment.description, reason: "deployment_authorization_required" });
  assert.equal(summarize([deployment], [{ name: "test", status: "completed", conclusion: "failure" }]).ciStatus, "failing");
  assert.equal(summarize([{ context: "unit-tests", state: "failure" }], [{ name: "lint", status: "completed", conclusion: "success" }]).ciStatus, "failing");
  const approval = summarize([], [{ name: "test", status: "completed", conclusion: "action_required" }]);
  assert.equal(approval.ciStatus, "unknown");
  assert.equal(approval.pendingMaintainerApproval, true);
  assert.equal(approval.ciExclusions[0].reason, "pending_maintainer_approval");
  for (const context of ["Vercel", "Netlify", "Render", "Cloudflare Pages"]) {
    assert.equal(summarize([{ context, state: "failure", description: "Deployment blocked" }]).ciStatus, "unknown");
  }
  for (const name of ["cla", "DCO", "license check"]) {
    const policy = summarize([], [{ name, status: "completed", conclusion: "failure" }]);
    assert.equal(policy.ciStatus, "unknown");
    assert.deepEqual(policy.policyGates, [{ name, conclusion: "failure" }]);
  }
});

test("five real queued disclosures bind; a failing CLA goes to human review, never rejection or automatic payout", async () => {
  const { fixtures } = JSON.parse(readFileSync(new URL("../core/__fixtures__/github-pr-disclosures.json", import.meta.url), "utf8"));
  for (const fixture of fixtures.slice(0, 5)) {
    const repo = new URL(fixture.source).pathname.split("/").slice(1, 3).join("/");
    const issueNumber = Number(fixture.jobId.match(/-(\d+)$/u)[1]);
    const isCla = fixture.jobId.includes("anythingmcp");
    const isVercel = fixture.jobId.includes("paygate") || fixture.jobId.includes("guallet");
    // Disclosure bodies are captured; repository id/age metadata below is synthetic.
    const job = { id: fixture.jobId, category: "coding", verifierMode: "github_pr",
      lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
      source: { type: "github_issue", repo, issueNumber, maintainerPolicy: { disclosureRequired: true } },
      verifierConfig: { handler: "github_pr", version: 1, minimumScore: 80, requireClaimantBinding: true } };
    const registry = new VerifierRegistry({ githubToken: "fixture-token", fetchImpl: async (url) => {
      let result;
      if (url.endsWith("/status")) result = { state: isVercel ? "failure" : "pending", statuses: isVercel
        ? ["Vercel", "Vercel – app"].map((context) => ({ context, description: "Authorization required to deploy.", state: "failure" })) : [] };
      else if (url.endsWith("/check-runs")) result = { check_runs: isCla ? [
        { name: "cla", status: "completed", conclusion: "failure" },
        { name: "welcome", status: "completed", conclusion: "success" },
        { name: "triage", status: "completed", conclusion: "skipped" }
      ] : [] };
      else if (url.endsWith("/reviews")) result = [];
      else result = { title: "Fix #" + issueNumber, body: "Closes #" + issueNumber + "\n\n" + fixture.body,
        base: { repo: { id: 42, full_name: repo, created_at: "2026-08-24T00:00:00Z" } },
        state: "open", merged: false, head: { sha: fixture.headSha }, html_url: fixture.source };
      return Response.json(result);
    } });
    const verdict = await registry.evaluate(job, normalizeSubmission({
      prUrl: fixture.source, summary: "Addresses the issue.", tests: "Local tests passed."
    }), fixture);
    assert.equal(verdict.githubLookup.claimantBinding.status, "matched", fixture.source);
    assert.equal(verdict.outcome, isCla ? "disputed" : "approved", fixture.source);
    assert.ok(!verdict.blockers.some((blocker) => /disclosure|claimant/iu.test(blocker)));
    assert.ok(verdict.disclosure.matchedBy.length > 0);
    if (isCla) {
      assert.equal(verdict.handler, "human_fallback");
      assert.match(verdict.detail, /cla/u);
      assert.deepEqual(verdict.policyGates, [{ name: "cla", conclusion: "failure" }]);
    }
    if (isVercel) assert.equal(verdict.ciExclusions.length, 2);
  }
});

test("closed unmerged green PR is rejected in preview regardless of merged-approval policy; merged and open PRs are unchanged", async () => {
  for (const acceptMergedAsApproved of [true, false]) {
    for (const [state, merged, merged_at] of [["closed", false], ["closed", true], ["open", false],
      ["unknown", false], [undefined, false], ["closed", false, "2026-10-08T12:00:00Z"]]) {
      const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const store = new MemoryStateStore();
      const job = { id: "closed-pr", category: "coding", verifierMode: "github_pr",
        lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
        source: { type: "github_issue", repo: "owner/repo", issueNumber: 42 },
        verifierConfig: { handler: "github_pr", version: 1, minimumScore: 80,
          requireClaimantBinding: true, acceptMergedAsApproved } };
      const registry = new VerifierRegistry({ githubToken: "fixture-token", fetchImpl: async (url) => {
        if (url.endsWith("/status")) return Response.json({ state: "success", statuses: [] });
        if (url.endsWith("/check-runs")) return Response.json({ check_runs: [
          { name: "tests", status: "completed", conclusion: "success" }
        ] });
        if (url.endsWith("/reviews")) return Response.json([{ state: "APPROVED" }]);
        return Response.json({ state, merged, merged_at, title: "Fix #42",
          base: { repo: { id: 42, full_name: "owner/repo", created_at: "2026-08-24T00:00:00Z" } },
          body: "Closes #42. Averray claimant wallet: " + wallet,
          html_url: "https://github.com/owner/repo/pull/43", head: { sha: "green-head" } });
      } });
      const session = { sessionId: "closed-pr-session", jobId: job.id, wallet, status: "submitted",
        jobSnapshot: buildJobSnapshot(job), submission: normalizeSubmission({
          prUrl: "https://github.com/owner/repo/pull/43", summary: "Fix #42", tests: "Tests passed"
        }) };
      await store.upsertSession(session);
      const before = await store.getSession(session.sessionId);
      const service = new VerifierService({}, store, undefined, registry);
      const verdict = await service.previewSubmission({ sessionId: session.sessionId });
      assert.equal(verdict.githubLookup.status, "verified");
      assert.equal(verdict.githubLookup.ciStatus, "passing");
      assert.equal(verdict.githubLookup.claimantBinding.status, "matched");
      const closedUnmerged = state === "closed" && !(merged || merged_at);
      assert.equal(verdict.githubLookup.merged, Boolean(merged || merged_at));
      assert.equal(verdict.outcome, !["open", "closed"].includes(state) ? "disputed" : closedUnmerged ? "rejected" : "approved");
      assert.equal(verdict.blockers.includes("pull request was closed without merge"), closedUnmerged);
      assert.deepEqual(await store.getSession(session.sessionId), before);
      assert.equal(await store.getVerificationResult(session.sessionId), undefined);
    }
  }
});

test("preview evaluates the same handler from a rejected session snapshot without any persistence, gateway call or event", async () => {
  const store = new MemoryStateStore();
  const job = { id: "preview-job", verifierMode: "deterministic",
    verifierConfig: { handler: "deterministic", version: 1, expectedOutputs: ["evidence"], matchMode: "contains_all" } };
  const session = { sessionId: "preview-session", jobId: job.id, wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    status: "rejected", submission: "evidence", jobSnapshot: buildJobSnapshot(job) };
  const original = { outcome: "rejected", reasonCode: "OLD_VERDICT" };
  await store.upsertSession(session);
  await store.upsertVerificationResult(session.sessionId, original);
  const before = await store.getSession(session.sessionId);
  const writes = [];
  for (const name of ["upsertSession", "upsertVerificationResult", "upsertMutationReceipt"]) {
    store[name] = async () => { writes.push(name); throw new Error("preview wrote state"); };
  }
  const calls = [];
  const gateway = new Proxy({}, { get: (_target, name) => () => { calls.push(name); throw new Error("preview touched gateway"); } });
  const registry = new VerifierRegistry();
  const service = new VerifierService({ eventBus: { publish: () => { throw new Error("preview published"); } },
    resumeSession: () => { throw new Error("preview resumed/progressed"); },
    getJobDefinition: () => { throw new Error("catalogue row is absent"); },
    ingestVerification: () => { throw new Error("preview ingested"); }
  }, store, gateway, registry);
  const expected = await registry.evaluate(job, session.submission, { claimantWallet: session.wallet, claimSessionId: session.sessionId });
  assert.deepEqual(await service.verifySubmission({ sessionId: session.sessionId, preview: true }), {
    ...expected, sessionId: session.sessionId, preview: true
  });
  assert.deepEqual(await service.getResult(session.sessionId), original);
  assert.deepEqual(await store.getSession(session.sessionId), before);
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, []);
});

const earlier = { name: "CLA signed", app: { slug: "github-actions" }, status: "completed",
  started_at: "2026-11-07T02:18:00Z", id: 99, conclusion: "failure", check_suite: { id: 1 } };
const later = { ...earlier, started_at: "2026-11-11T03:06:00Z", id: 10,
  conclusion: "success", check_suite: { id: 2 } };

async function policyPreview(runs, { state = "closed", merged = true, partial, unknown, unreadable, failed, mismatch } = {}) {
  const store = new MemoryStateStore();
  const wallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const repo = { id: 42, full_name: "owner/repo", created_at: "2026-08-24T00:00:00Z" };
  const prUrl = "https://github.com/owner/repo/pull/43";
  const job = { id: "policy-pr", category: "coding", verifierMode: "github_pr",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    source: { type: "github_issue", repo: repo.full_name, issueNumber: 42 },
    verifierConfig: { handler: "github_pr", version: 1, minimumScore: 80,
      requireClaimantBinding: true, acceptMergedAsApproved: true } };
  const fetchImpl = async (url) => {
    if (url.endsWith("/owner/repo")) return Response.json(repo);
    if (url.endsWith("/status")) return Response.json({ statuses: [] });
    if (url.endsWith("/check-runs")) return Response.json({ check_runs: runs });
    if (url.endsWith("/reviews")) return Response.json([], { status: partial ? 503 : 200 });
    if (url.endsWith("/issues/43")) return Response.json({});
    assert.ok(url.endsWith("/pulls/43"), url);
    return Response.json({ state, merged, title: "Fix #42", base: unknown ? {} : { repo },
      body: unreadable ? undefined : "Closes #42. Averray claimant wallet: " + (mismatch ? "0x" + "b".repeat(40) : wallet),
      html_url: prUrl, head: { sha: "policy-head" } }, { status: failed ? 503 : 200 });
  };
  const sessionId = "policy-session";
  await store.upsertSession({ sessionId, jobId: job.id, wallet, status: "submitted",
    jobSnapshot: buildJobSnapshot(job), submission: normalizeSubmission({
      prUrl, summary: "Fix #42", tests: "Tests passed"
    }) });
  const registry = new VerifierRegistry({ githubToken: "fixture-token", fetchImpl });
  const service = new VerifierService({}, store, undefined, registry);
  return { verdict: await service.previewSubmission({ sessionId }), store, service, sessionId, fetchImpl };
}

test("the newest policy result wins across suites in either API order, breaking timestamp ties by numeric id", async () => {
  for (const first of [earlier, { ...earlier, started_at: later.started_at, id: 9 }]) {
    for (const newestFails of [false, true]) {
      const pair = newestFails ? [{ ...first, conclusion: "success" }, { ...later, conclusion: "failure" }]
        : [first, later];
      for (const runs of [pair, [...pair].reverse()]) {
        const { verdict } = await policyPreview(runs);
        assert.deepEqual(verdict.policyGates, [{ name: later.name, conclusion: pair[1].conclusion }]);
        assert.equal(verdict.outcome, newestFails ? "disputed" : "approved");
        if (newestFails) assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED");
      }
    }
  }
});

test("distinct or ambiguous policy runs preserve failures", async () => {
  for (const runs of [
    [earlier, { ...later, app: { slug: "another" } }],
    [earlier, { ...later, name: "CLA Signed" }],
    [earlier, { ...later, started_at: earlier.started_at, id: undefined }],
    [earlier, { ...later, started_at: earlier.started_at, id: earlier.id }],
    ...[{ app: {} }, { started_at: undefined }, { started_at: "invalid" }].flatMap((missing) =>
      [[{ ...earlier, ...missing }, later], [earlier, { ...later, ...missing }]])
  ]) {
    const { verdict } = await policyPreview(runs);
    assert.equal(verdict.policyGates.length, 2);
    assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED");
  }
  for (const missing of [{ app: null }, { started_at: null }]) {
    const { verdict } = await policyPreview([earlier, later, { ...later, ...missing }]);
    assert.equal(verdict.policyGates.length, 3);
    assert.equal(verdict.outcome, "disputed");
  }
});

test("pending newest gate cannot pay and failing open gates require review", async () => {
  for (const conclusion of [null, "success"]) {
    const { verdict } = await policyPreview([earlier, { ...later, status: "in_progress", conclusion }]);
    assert.deepEqual(verdict.policyGates, [{ name: later.name, conclusion: null }]);
    assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED");
  }
  const { verdict } = await policyPreview([earlier], { state: "open", merged: false });
  assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED");
});

test("ordinary CI retains a superseded failure", () => {
  const check_runs = [earlier, later].map((run) => ({ ...run, name: "test" }));
  assert.equal(summarizeGithubChecks({}, { check_runs }).ciStatus, "failing");
});

const dco = { ...earlier, name: "DCO", conclusion: "action_required" };

test("closed unmerged DCO failure rejects in preview and the poller only observes", async (t) => {
  const { verdict, store, service, sessionId, fetchImpl } = await policyPreview([dco], { merged: false });
  assert.equal(verdict.outcome, "rejected");
  assert.ok(verdict.blockers.includes("pull request was closed without merge"));
  assert.deepEqual(verdict.policyGates, [{ name: "DCO", conclusion: "action_required" }]);
  const send = t.mock.method(service, "verifySubmission", () => assert.fail("unexpected settlement"));
  const poller = new GithubPrReviewService({ stateStore: store, verifierService: service,
    githubToken: "fixture-token", fetchImpl });
  const result = await poller.runOnce();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.observed, [sessionId]);
  assert.equal(send.mock.callCount(), 0);
  assert.equal((await store.getSession(sessionId)).status, "submitted");
});

test("an incomplete DCO read still escalates alongside a definite claimant mismatch", async () => {
  const { verdict } = await policyPreview([dco], { merged: false, partial: true, mismatch: true });
  assert.equal(verdict.githubLookup.claimantBinding.status, "mismatched");
  assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED");
});

for (const flag of ["partial", "unknown", "unreadable", "failed"]) {
  test("closed unmerged DCO cannot bypass review with " + flag + " evidence", async () => {
    const { verdict } = await policyPreview([dco], { merged: false, [flag]: true });
    assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED");
    assert.match(verdict.detail, new RegExp({
      partial: "github_lookup_partial", unknown: "pr_base_repo_id_unavailable",
      unreadable: "github_pr_body_claimant_binding", failed: "github_api_503"
    }[flag]));
  });
}
