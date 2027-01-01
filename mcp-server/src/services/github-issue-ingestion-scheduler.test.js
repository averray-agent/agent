import test from "node:test";
import assert from "node:assert/strict";
import { CatalogueLaneDiscipline, DEFAULT_CATALOGUE_LANE_REGISTRY, loadCatalogueLaneRegistry } from "../core/catalogue-lane-discipline.js";
import { MemoryStateStore } from "../core/state-store.js";
import {
  clearMaintainerRepoCooldown,
  getMaintainerRepoCooldown,
  readMaintainerRepoCooldownCounters,
  recordMaintainerClose
} from "../core/maintainer-repo-cooldown.js";
import { PlatformService } from "../core/platform-service.js";
import { createJobsFromImportResult } from "../protocols/http/admin-job-import-routes.js";
import { resolveOnboardingInventoryHealth } from "../core/onboarding-inventory.js";

import {
  GithubIssueIngestionScheduler,
  loadGithubIssueIngestionConfig
} from "./github-issue-ingestion-scheduler.js";

const ISSUE = {
  title: "Add tests for parser validation error",
  body: "Add a regression test for the invalid parser edge case and improve the validation error.",
  number: 42,
  html_url: "https://github.com/example/project/issues/42",
  repository_url: "https://api.github.com/repos/example/project",
  labels: [
    { name: "good first issue" },
    { name: "help wanted" },
    { name: "tests" }
  ],
  comments: 2,
  locked: false
};

const RETIRE_WALLET = `0x${"a".repeat(40)}`;
function retirementFixture(options = {}) {
  const job = {
    id: "upstream-retirement-fixture", category: "coding", tier: "starter",
    rewardAsset: "DOT", rewardAmount: 5, verifierMode: "benchmark", verifierTerms: ["complete"],
    verifierConfig: { version: 1, handler: "benchmark", requiredKeywords: ["complete"], minimumMatches: 1 },
    inputSchemaRef: "schema://jobs/coding-input", outputSchemaRef: "schema://jobs/coding-output",
    claimTtlSeconds: 3600, retryLimit: 1, requiresSponsoredGas: true, onboardingWaiverEligible: true,
    source: { type: "github_issue", repo: "example/project", issueNumber: 42 }
  };
  const store = new MemoryStateStore();
  const platform = new PlatformService([job], new Map([[RETIRE_WALLET, {
    wallet: RETIRE_WALLET, preferredCategories: ["coding"], verifierCompatibility: ["benchmark"],
    preferredRiskLevel: "low", capabilities: ["claim_job", "submit_work"], supportedProtocols: ["http"],
    minLiquidReserve: 0, autoUnwindStrategies: false
  }]]), new Map([[RETIRE_WALLET, {
    wallet: RETIRE_WALLET, liquid: { DOT: 10 }, reserved: {}, strategyAllocated: {},
    collateralLocked: {}, jobStakeLocked: {}, debtOutstanding: {}
  }]]), new Map([[RETIRE_WALLET, { skill: 50, reliability: 50, economic: 50, tier: "starter" }]]), undefined, store);
  const events = [];
  const scheduler = new GithubIssueIngestionScheduler(platform, { publish: (event) => events.push(event) }, {
    enabled: true, dryRun: false, queries: [], logger: { warn() {}, info() {} },
    fetchImpl: async () => Response.json({ state: "closed", state_reason: "not_planned" }), ...options
  });
  return { job, platform, store, scheduler, events };
}

test("closed not_planned upstream retires the claimable listing after one scheduler tick", async () => {
  const { job, platform, scheduler, events } = retirementFixture();
  assert.equal(platform.getClaimableJobDefinition(job.id).id, job.id);
  const summary = await scheduler.runOnce();
  assert.throws(() => platform.getClaimableJobDefinition(job.id), /not claimable/i);
  assert.equal(summary.retiredCount, 1);
  assert.equal(platform.listJobs().length, 0);
  assert.deepEqual(events.filter(({ topic }) => topic === "catalogue.upstream_retired").map(({ data }) => data), [{
    jobId: job.id, repo: "example/project", issueNumber: 42, closeReason: "not_planned"
  }]);
});

test("closed completed retires while open upstream remains claimable even at the add cap", async () => {
  for (const state of ["closed", "open"]) {
    const { job, platform, scheduler } = retirementFixture({ queries: ["unused"], maxOpenJobs: 1,
      fetchImpl: async () => Response.json({ state, state_reason: "completed" }) });
    const summary = await scheduler.runOnce();
    assert.equal(summary.skipped[0].reason, "max_open_jobs_reached");
    assert.equal(summary.retiredCount, state === "closed" ? 1 : 0);
    if (state === "open") assert.equal(platform.getClaimableJobDefinition(job.id).id, job.id);
    else assert.throws(() => platform.getClaimableJobDefinition(job.id), /not claimable/i);
  }
});

test("retire pass covers listed recurring GitHub templates but not unrelated sources", async () => {
  const { job, platform, scheduler } = retirementFixture();
  platform.jobs.push({ ...job, id: "recurring-issue-template", recurring: true });
  platform.jobs.push({ ...job, id: "other-source", source: { type: "external" } });
  const summary = await scheduler.runOnce();
  assert.equal(summary.retiredCount, 2);
  assert.equal(platform.getJobDefinition("recurring-issue-template").lifecycle.status, "archived");
  assert.equal(platform.getClaimableJobDefinition("other-source").id, "other-source");
});

test("unknown upstream 403 500 timeout or malformed JSON retires exactly zero listings", async (t) => {
  for (const [name, fetchImpl] of Object.entries({
    forbidden: async () => new Response(null, { status: 403 }),
    server_error: async () => new Response(null, { status: 500 }),
    timeout: async () => new Promise(() => {}),
    malformed: async () => new Response("not json", { status: 200 }),
    missing_state: async () => Response.json({}),
    unknown_state: async () => Response.json({ state: "missing" }),
    network_error: async () => { throw new Error("network unavailable"); }
  })) {
    await t.test(name, async () => {
      const { job, platform, scheduler, events } = retirementFixture({ fetchImpl, retirementReadTimeoutMs: 5 });
      platform.createJob({ ...job, id: "second-listing" });
      const before = platform.listJobs();
      const summary = await scheduler.runOnce();
      assert.equal(summary.retiredCount, 0);
      assert.equal(summary.upstreamUnknownCount, 2);
      assert.deepEqual(platform.listJobs(), before);
      for (const listed of before) assert.equal(platform.getClaimableJobDefinition(listed.id).id, listed.id);
      assert.equal(events.filter(({ topic }) => topic === "catalogue.upstream_retired").length, 0);
    });
  }
});

test("upstream retirement preserves a held claim its TTL pinned terms and submission path", async () => {
  const { job, platform, store, scheduler } = retirementFixture();
  const claim = await platform.claimJob(RETIRE_WALLET, job.id, "http", "retirement-claim");
  const before = structuredClone(await store.getSession(claim.sessionId));
  assert.equal((await scheduler.runOnce()).retiredCount, 1);
  assert.deepEqual(await store.getSession(claim.sessionId), before);
  assert.throws(() => platform.getClaimableJobDefinition(job.id), /not claimable/i);
  const submitted = await platform.submitWork(claim.sessionId, "http", {
    summary: "Work complete before own PR closed upstream", output: "complete verified output", status: "complete"
  });
  assert.equal(submitted.sessionId, claim.sessionId);
  assert.equal((await store.getSession(claim.sessionId)).status, "submitted");
});

test("retire pass is bounded fair conditional and dry-run only reports intent", async () => {
  const calls = [];
  let closed = false;
  const { job, platform, scheduler, events } = retirementFixture({ dryRun: true, retirementBatchSize: 1,
    fetchImpl: async (url, { headers }) => {
      calls.push({ url, headers });
      if (headers["If-None-Match"] && !closed) return new Response(null, { status: 304 });
      return Response.json({ state: closed ? "closed" : "open" }, { headers: { etag: '"revision-1"' } });
    }
  });
  platform.createJob({ ...job, id: "second-listing", source: { ...job.source, issueNumber: 43 } });
  for (let i = 0; i < 3; i++) {
    const summary = await scheduler.runOnce();
    assert.equal(summary.upstreamCheckedCount, 1);
    assert.equal(summary.upstreamUnknownCount, 0);
  }
  assert.notEqual(calls[0].url, calls[1].url);
  assert.equal(calls[0].url, calls[2].url);
  assert.equal(calls[2].headers["If-None-Match"], '"revision-1"');
  closed = true;
  const summary = await scheduler.runOnce();
  assert.equal(summary.wouldRetireCount, 1);
  assert.equal(summary.retiredCount, 0);
  assert.equal(platform.listJobs().length, 2);
  assert.equal(events.length, 0);
  scheduler.enabled = false;
  assert.equal((await scheduler.runOnce()).upstreamCheckedCount, 0);
  assert.equal(calls.length, 4);
});

function makeFetch(issues = [ISSUE]) {
  return async () => ({
    ok: true,
    async json() {
      return { items: issues };
    }
  });
}

function makePlatformService(initialJobs = []) {
  const jobs = [...initialJobs];
  return {
    listJobs() {
      return [...jobs];
    },
    createJob(job) {
      jobs.unshift(job);
      return job;
    },
    getJobDefinition(jobId) {
      const job = jobs.find((candidate) => candidate.id === jobId);
      if (!job) {
        throw new Error("not found");
      }
      return job;
    }
  };
}

test("GitHub scheduler logs reserved headroom in summary.skipped while operator import still posts", async () => {
  const platform = makePlatformService();
  const now = new Date("2026-09-05T12:00:00.000Z");
  const logged = [];
  platform.catalogueLaneDiscipline = new CatalogueLaneDiscipline({
    stateStore: new MemoryStateStore(),
    registry: loadCatalogueLaneRegistry({ CATALOGUE_LANE_REGISTRY_JSON: JSON.stringify({
      "oss-anchored": { ...DEFAULT_CATALOGUE_LANE_REGISTRY["oss-anchored"], maxUnclaimedBacklog: 3 }
    }) }),
    gasEstimateUsdc: 0,
    now: () => now,
    logger: { info(details, reason) { logged.push({ details, reason }); } }
  });
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    maxJobsPerRun: 8,
    maxJobsPerQuery: 8,
    maxOpenJobs: 30,
    fetchImpl: makeFetch([ISSUE, { ...ISSUE, number: 43, html_url: "https://github.com/example/project/issues/43" }])
  });
  const summary = await scheduler.runOnce(now);
  assert.equal(summary.createdCount, 1);
  assert.deepEqual(summary.errors, []);
  assert.equal(summary.skipped.length, 1);
  const refusal = summary.skipped[0];
  assert.equal(refusal.reason, "lane_scheduler_headroom_reserved");
  assert.equal(refusal.lane, "oss-anchored");
  assert.ok(refusal.id);
  assert.ok(refusal.retryWhen);
  assert.equal((await scheduler.getStatus()).lastRun, summary);
  assert.ok(logged.some(({ details, reason }) => reason === refusal.reason
    && details.withheldJobId === refusal.id && details.unclaimedCount === 1
    && details.operatorReserve === 2 && details.origin === "scheduler"));

  // Same github_issue source and verifier, different declared posting origin.
  const operatorJob = { ...platform.listJobs()[0], id: "operator-bundle", rewardAmount: 2 };
  const imported = await createJobsFromImportResult(platform, [operatorJob], { now });
  assert.deepEqual(imported.errors, []);
  assert.deepEqual(imported.skipped, []);
  assert.equal(imported.created[0].id, operatorJob.id);
  assert.equal(platform.listJobs().find(({ id }) => id !== operatorJob.id).rewardAmount, 1);
});

test("waiver pin 6: two actual ingested claimable jobs meet the minimum and operator inventory never counts", async () => {
  const platform = new PlatformService([], new Map(), new Map(), new Map(), undefined, new MemoryStateStore());
  const now = new Date("2026-09-11T12:00:00Z");
  platform.setCatalogueLaneDiscipline(new CatalogueLaneDiscipline({
    stateStore: platform.stateStore, registry: loadCatalogueLaneRegistry({}), gasEstimateUsdc: 0,
    now: () => now, listCatalogJobs: () => platform.listJobs()
  }));
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true, dryRun: false, queries: ["is:issue is:open label:good-first-issue"], minScore: 55,
    maxJobsPerRun: 2, maxJobsPerQuery: 2, maxOpenJobs: 30,
    fetchImpl: makeFetch([ISSUE, { ...ISSUE, number: 43, html_url: "https://github.com/example/project/issues/43" }])
  });
  assert.equal((await scheduler.runOnce(now)).createdCount, 2);
  const ingested = platform.listJobs();
  assert.equal(ingested.length, 2);
  for (const job of ingested) assert.equal(job.onboardingWaiverEligible, true);
  // A curated operator bundle has the same source family but no ingestion flag.
  const { onboardingWaiverEligible, ...curated } = ingested[0];
  const imported = await createJobsFromImportResult(platform, [{ ...curated, id: "curated-bundle", rewardAmount: 2 }], { now });
  assert.deepEqual(imported.errors, []);
  assert.equal(imported.created.length, 1);
  const healthy = await resolveOnboardingInventoryHealth({ service: platform, now });
  assert.equal(healthy.status, "ready");
  assert.equal(healthy.waiverEligibleClaimableJobs, 2);
  assert.equal(healthy.minimumWaiverEligibleClaimableJobs, 2);
  for (const job of ingested) await platform.updateJobLifecycle(job.id, { action: "pause", reason: "fixture claim unavailable" });
  assert.equal((await platform.attachClaimState(platform.getJobDefinition("curated-bundle"), { now })).claimable, true);
  const operatorsOnly = await resolveOnboardingInventoryHealth({ service: platform, now });
  assert.equal(operatorsOnly.waiverEligibleClaimableJobs, 0);
  assert.equal(operatorsOnly.reason, "onboarding_waiver_inventory_empty");
});

test("GithubIssueIngestionScheduler dry-run does not create jobs", async () => {
  const platform = makePlatformService();
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: true,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    fetchImpl: makeFetch()
  });

  const summary = await scheduler.runOnce(new Date("2026-04-24T10:00:00.000Z"));
  assert.equal(summary.createdCount, 1);
  assert.equal(platform.listJobs().length, 0);
  assert.equal((await scheduler.getStatus()).lastRun.dryRun, true);
});

test("GithubIssueIngestionScheduler creates jobs when dryRun is false", async () => {
  const platform = makePlatformService();
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    fetchImpl: makeFetch()
  });

  const summary = await scheduler.runOnce(new Date("2026-04-24T10:00:00.000Z"));
  assert.equal(summary.createdCount, 1);
  assert.equal(platform.listJobs().length, 1);
  assert.equal(platform.listJobs()[0].source.issueNumber, 42);
});

test("GithubIssueIngestionScheduler dedupes github_pr jobs by source repo and issue number", async () => {
  const existing = {
    id: "existing",
    verifierMode: "github_pr",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42
    }
  };
  const platform = makePlatformService([existing]);
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    fetchImpl: makeFetch()
  });

  const summary = await scheduler.runOnce(new Date("2026-04-24T10:00:00.000Z"));
  assert.equal(summary.createdCount, 0);
  assert.equal(platform.listJobs().length, 1);
  assert.equal(summary.queries[0].skipped[0].reason, "source_already_ingested");
});

test("GithubIssueIngestionScheduler replaces a legacy benchmark for the same issue", async () => {
  const existing = {
    id: "oss-example-project-42-legacy-report",
    verifierMode: "benchmark",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42
    }
  };
  const platform = makePlatformService([existing]);
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    fetchImpl: makeFetch()
  });

  const summary = await scheduler.runOnce(new Date("2026-08-30T10:00:00.000Z"));
  assert.equal(summary.createdCount, 1);
  assert.equal(platform.listJobs().length, 2, "create replacement before retiring legacy inventory");
  assert.ok(platform.listJobs().some((job) => job.id === "pr-example-project-42"));
});

test("GithubIssueIngestionScheduler stops when max open GitHub jobs is reached", async () => {
  const platform = makePlatformService([
    { id: "a", source: { type: "github_issue", repo: "example/a", issueNumber: 1 } }
  ]);
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    maxOpenJobs: 1,
    fetchImpl: makeFetch()
  });

  const summary = await scheduler.runOnce(new Date("2026-04-24T10:00:00.000Z"));
  assert.equal(summary.createdCount, 0);
  assert.equal(summary.skipped[0].reason, "max_open_jobs_reached");
});

test("GithubIssueIngestionScheduler caps noisy queries within a run", async () => {
  const platform = makePlatformService();
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["q1", "q2"],
    minScore: 55,
    maxJobsPerRun: 8,
    maxJobsPerQuery: 2,
    fetchImpl: async (url) => {
      const query = new URL(url).searchParams.get("q") ?? "";
      const offset = query.includes("q2") ? 100 : 0;
      return {
        ok: true,
        async json() {
          return {
            items: Array.from({ length: 5 }, (_, index) => ({
              ...ISSUE,
              number: offset + index + 1,
              html_url: `https://github.com/example/project/issues/${offset + index + 1}`
            }))
          };
        }
      };
    }
  });

  const summary = await scheduler.runOnce(new Date("2026-04-24T10:00:00.000Z"));
  assert.equal(summary.createdCount, 4);
  assert.equal(platform.listJobs().length, 4);
  assert.deepEqual(summary.queries.map((query) => query.created), [2, 2]);
  assert.deepEqual(summary.queries.map((query) => query.maxJobsPerQuery), [2, 2]);
});

test("ingestion skips a cooled-down repository in enforce mode and only records a would-skip in log mode", async () => {
  const issue = {
    ...ISSUE,
    repository: { id: 424242, full_name: "example/project" }
  };
  const now = new Date("2026-10-14T00:00:00.000Z");
  for (const mode of ["enforce", "log"]) {
    const store = new MemoryStateStore();
    await recordMaintainerClose({
      stateStore: store,
      repoId: 424242,
      fullName: "example/project",
      pullNumber: 8,
      now,
      config: { days: 7, repeatDays: 30 }
    });
    const platform = makePlatformService();
    platform.stateStore = store;
    const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
      enabled: true,
      dryRun: false,
      queries: ["is:issue is:open label:good-first-issue"],
      minScore: 55,
      fetchImpl: makeFetch([issue]),
      repoCooldown: { mode, days: 7, repeatDays: 30 }
    });
    const summary = await scheduler.runOnce(now);
    const skip = summary.queries[0].skipped.find((entry) => entry.reason === "maintainer_repo_cooldown");
    assert.equal(skip.repoId, 424242);
    assert.equal(skip.cooldownUntil, "2026-10-21T00:00:00.000Z");
    assert.equal(JSON.stringify(skip).includes("example/project"), false);
    if (mode === "enforce") {
      assert.equal(summary.createdCount, 0);
      assert.equal(platform.listJobs().length, 0);
      assert.equal(skip.enforced, true);
      assert.equal((await readMaintainerRepoCooldownCounters(store)).wouldRefuse, 0);
    } else {
      assert.equal(summary.createdCount, 1);
      assert.equal(platform.listJobs().length, 1);
      assert.equal(skip.wouldSkip, true);
      assert.equal(skip.enforced, false);
      assert.equal((await readMaintainerRepoCooldownCounters(store)).wouldRefuse, 1);
    }
  }
});

test("a maintainer stop signal sets an indefinite cooldown and the next issue from that id is skipped", async () => {
  const store = new MemoryStateStore();
  const platform = makePlatformService();
  platform.stateStore = store;
  const stop = {
    ...ISSUE,
    body: "Please stop submitting Averray pull requests.",
    author_association: "OWNER",
    repository: { id: 424242, full_name: "example/project" }
  };
  const next = {
    ...ISSUE,
    number: 43,
    html_url: "https://github.com/example/project/issues/43",
    repository: { id: 424242, full_name: "example/project" }
  };
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    maxJobsPerRun: 2,
    maxJobsPerQuery: 2,
    fetchImpl: makeFetch([stop, next]),
    repoCooldown: { mode: "enforce" }
  });
  const summary = await scheduler.runOnce(new Date("2026-10-14T00:00:00.000Z"));
  assert.equal(summary.createdCount, 0);
  assert.equal(platform.listJobs().length, 0);
  assert.equal(summary.queries[0].skipped.some((entry) => entry.reason === "maintainer_stop_signal"), true);
  assert.equal(summary.queries[0].skipped.some((entry) => entry.reason === "maintainer_repo_cooldown"), true);
  const record = await getMaintainerRepoCooldown(store, 424242);
  assert.equal(record.cooldownUntil, "indefinite");
  assert.equal(record.cooldownReason, "maintainer_stop_signal");
  assert.equal(record.repoId, 424242);
});

test("a stop signal that cannot be tied to a repository id does not cool down a name", async () => {
  const store = new MemoryStateStore();
  const platform = makePlatformService();
  platform.stateStore = store;
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    fetchImpl: makeFetch([{
      ...ISSUE,
      body: "Please stop submitting Averray pull requests.",
      author_association: "OWNER"
    }]),
    repoCooldown: { mode: "enforce" }
  });
  const summary = await scheduler.runOnce(new Date("2026-10-14T00:00:00.000Z"));
  assert.equal(summary.createdCount, 0);
  assert.equal(await store.getServiceState("maintainer-repo-cooldown:example/project"), undefined);
  assert.equal((await readMaintainerRepoCooldownCounters(store)).ambiguous, 1);
  assert.equal((await readMaintainerRepoCooldownCounters(store)).wouldRefuse, 0);
});

test("an issue-text stop by a non-maintainer skips that issue and does not cool the repository", async () => {
  const store = new MemoryStateStore();
  const platform = makePlatformService();
  platform.stateStore = store;
  const outsider = {
    ...ISSUE,
    body: "Please stop sending duplicate headers in the parser.",
    author_association: "CONTRIBUTOR",
    repository: { id: 424242, full_name: "example/project" }
  };
  const next = {
    ...ISSUE,
    number: 43,
    html_url: "https://github.com/example/project/issues/43",
    repository: { id: 424242, full_name: "example/project" }
  };
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    maxJobsPerRun: 2,
    maxJobsPerQuery: 2,
    fetchImpl: makeFetch([outsider, next]),
    repoCooldown: { mode: "enforce" }
  });
  const summary = await scheduler.runOnce(new Date("2026-10-14T00:00:00.000Z"));
  assert.equal(summary.queries[0].skipped.some((entry) => entry.reason === "maintainer_stop_signal" && entry.escalates === false), true);
  assert.equal(summary.createdCount, 1);
  assert.equal(await getMaintainerRepoCooldown(store, 424242), null);
});

test("a policy-file stop signal cools the repository and the same source does not re-arm after clear", async () => {
  const store = new MemoryStateStore();
  const platform = makePlatformService();
  platform.stateStore = store;
  const issue = {
    ...ISSUE,
    repository: { id: 424242, full_name: "example/project" }
  };
  const fetchImpl = async (url) => {
    if (String(url).includes("/contents/")) {
      const path = String(url);
      const text = path.includes("CODE_OF_CONDUCT")
        ? "ordinary conduct"
        : "Please stop submitting pull requests.";
      return { ok: true, status: 200, async text() { return text; } };
    }
    return { ok: true, async json() { return { items: [issue] }; } };
  };
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    scanRepoPolicies: true,
    fetchImpl,
    repoCooldown: { mode: "enforce" }
  });
  const now = new Date("2026-10-14T00:00:00.000Z");
  const first = await scheduler.runOnce(now);
  assert.equal(first.createdCount, 0);
  const record = await getMaintainerRepoCooldown(store, 424242);
  assert.equal(record.cooldownUntil, "indefinite");
  assert.ok(record.stopSources.includes("policy:CONTRIBUTING.md"));
  await clearMaintainerRepoCooldown({
    stateStore: store,
    repoId: 424242,
    actor: "0x" + "a".repeat(40),
    reason: "operator reviewed the policy",
    now
  });
  const second = await scheduler.runOnce(new Date(now.getTime() + 60_000));
  assert.equal(second.createdCount, 0);
  assert.equal(second.queries[0].skipped.some((entry) => entry.reason === "maintainer_stop_signal"), true);
  assert.equal((await getMaintainerRepoCooldown(store, 424242)).cooldownUntil, null);
});

test("a maintainer comment stop source is distinct from an outsider issue", async () => {
  const store = new MemoryStateStore();
  const platform = makePlatformService();
  platform.stateStore = store;
  const issue = {
    ...ISSUE,
    author_association: "NONE",
    comments: [{ id: 77, author_association: "MEMBER", body: "Please stop submitting Averray pull requests." }],
    repository: { id: 424242, full_name: "example/project" }
  };
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    fetchImpl: async () => ({ ok: true, async json() { return { items: [issue] }; } }),
    repoCooldown: { mode: "enforce" }
  });
  const summary = await scheduler.runOnce(new Date("2026-10-14T00:00:00.000Z"));
  assert.equal(summary.createdCount, 0);
  const record = await getMaintainerRepoCooldown(store, 424242);
  assert.equal(record.cooldownUntil, "indefinite");
  assert.deepEqual(record.stopSources, ["comment:77"]);
});

test("an outsider comment does not escalate, and a fetched maintainer comment does", async () => {
  const maintainerComment = { id: 77, author_association: "MEMBER", body: "Please stop submitting Averray pull requests." };
  const outsiderComments = [
    { id: 78, author_association: "CONTRIBUTOR", body: "Please stop submitting Averray pull requests." },
    { id: 79, author_association: "NONE", body: "Please stop sending duplicate headers." }
  ];
  for (const [label, comments, expectCooldown] of [
    ["outsider", outsiderComments, false],
    ["maintainer", [maintainerComment], true]
  ]) {
    const store = new MemoryStateStore();
    const platform = makePlatformService();
    platform.stateStore = store;
    const issue = {
      ...ISSUE,
      comments: 2,
      author_association: "NONE",
      repository: { id: 424242, full_name: "example/project" }
    };
    const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
      enabled: true,
      dryRun: false,
      queries: ["is:issue is:open label:good-first-issue"],
      minScore: 55,
      fetchImpl: async (url) => {
        if (String(url).includes("/comments")) {
          return { ok: true, async json() { return comments; } };
        }
        return { ok: true, async json() { return { items: [issue] }; } };
      },
      repoCooldown: { mode: "enforce" },
      logger: { warn() {}, info() {} }
    });
    const summary = await scheduler.runOnce(new Date("2026-10-14T00:00:00.000Z"));
    const record = await getMaintainerRepoCooldown(store, 424242);
    if (expectCooldown) {
      assert.equal(summary.createdCount, 0, label);
      assert.equal(record.cooldownUntil, "indefinite", label);
      assert.deepEqual(record.stopSources, ["comment:77"], label);
    } else {
      assert.equal(summary.createdCount, 1, label);
      assert.equal(record, null, label);
    }
  }
});

test("a throwing stop-signal write and a throwing unattributed counter do not abort the rest of the query", async () => {
  const now = new Date("2026-10-14T00:00:00.000Z");
  const good = {
    ...ISSUE,
    number: 43,
    html_url: "https://github.com/example/project/issues/43",
    repository: { id: 424242, full_name: "example/project" }
  };
  const stop = {
    ...ISSUE,
    body: "Please stop submitting Averray pull requests.",
    author_association: "OWNER",
    repository: { id: 424242, full_name: "example/project" }
  };
  const stopStore = new MemoryStateStore();
  const stopUpsert = stopStore.upsertServiceState.bind(stopStore);
  stopStore.upsertServiceState = async (scope, value) => {
    if (String(scope).startsWith("maintainer-repo-cooldown:") && value?.cooldownReason === "maintainer_stop_signal") {
      throw new Error("stop write down");
    }
    return stopUpsert(scope, value);
  };
  const stopPlatform = makePlatformService();
  stopPlatform.stateStore = stopStore;
  const stopRun = await new GithubIssueIngestionScheduler(stopPlatform, undefined, {
    enabled: true, dryRun: false, queries: ["q"], minScore: 55, maxJobsPerRun: 2, maxJobsPerQuery: 2,
    fetchImpl: async () => ({ ok: true, async json() { return { items: [stop, good] }; } }),
    repoCooldown: { mode: "enforce" }, logger: { warn() {}, info() {} }
  }).runOnce(now);
  assert.equal(stopRun.errors.length, 0);
  assert.equal(stopRun.createdCount, 1);
  assert.equal(stopPlatform.listJobs().length, 1);

  const counterStore = new MemoryStateStore();
  const counterUpsert = counterStore.upsertServiceState.bind(counterStore);
  counterStore.upsertServiceState = async (scope, value) => {
    if (scope === "maintainer-repo-cooldown-counters") throw new Error("unattributed counter down");
    return counterUpsert(scope, value);
  };
  const unattributed = {
    ...ISSUE,
    body: "Please stop submitting Averray pull requests.",
    author_association: "OWNER"
  };
  const counterPlatform = makePlatformService();
  counterPlatform.stateStore = counterStore;
  const counterRun = await new GithubIssueIngestionScheduler(counterPlatform, undefined, {
    enabled: true, dryRun: false, queries: ["q"], minScore: 55, maxJobsPerRun: 2, maxJobsPerQuery: 2,
    fetchImpl: async () => ({ ok: true, async json() { return { items: [unattributed, good] }; } }),
    repoCooldown: { mode: "enforce" }, logger: { warn() {}, info() {} }
  }).runOnce(now);
  assert.equal(counterRun.errors.length, 0);
  assert.equal(counterRun.createdCount, 1);
  assert.equal(counterPlatform.listJobs().length, 1);
});

test("a counter write that throws in log mode still ingests the rest of the batch", async () => {
  const store = new MemoryStateStore();
  const original = store.upsertServiceState.bind(store);
  store.upsertServiceState = async (scope, value) => {
    if (scope === "maintainer-repo-cooldown-counters") throw new Error("counter down");
    return original(scope, value);
  };
  await recordMaintainerClose({
    stateStore: store,
    repoId: 424242,
    pullNumber: 8,
    now: new Date("2026-10-14T00:00:00.000Z"),
    config: { days: 7, repeatDays: 30 }
  });
  const platform = makePlatformService();
  platform.stateStore = store;
  const issues = [42, 43].map((number) => ({
    ...ISSUE,
    number,
    html_url: `https://github.com/example/project/issues/${number}`,
    repository: { id: 424242, full_name: "example/project" }
  }));
  const scheduler = new GithubIssueIngestionScheduler(platform, undefined, {
    enabled: true,
    dryRun: false,
    queries: ["is:issue is:open label:good-first-issue"],
    minScore: 55,
    maxJobsPerRun: 2,
    maxJobsPerQuery: 2,
    fetchImpl: async () => ({ ok: true, async json() { return { items: issues }; } }),
    repoCooldown: { mode: "log", days: 7, repeatDays: 30 },
    logger: { warn() {}, info() {} }
  });
  const summary = await scheduler.runOnce(new Date("2026-10-14T00:00:00.000Z"));
  assert.equal(summary.createdCount, 2);
  assert.equal(summary.errors.length, 0);
  assert.equal(platform.listJobs().length, 2);
});

test("loadGithubIssueIngestionConfig parses env knobs safely", () => {
  const config = loadGithubIssueIngestionConfig({
    GITHUB_INGEST_ENABLED: "true",
    GITHUB_INGEST_DRY_RUN: "false",
    GITHUB_INGEST_INTERVAL_MS: "900000",
    GITHUB_INGEST_MIN_SCORE: "80",
    GITHUB_INGEST_MAX_JOBS_PER_RUN: "3",
    GITHUB_INGEST_MAX_JOBS_PER_QUERY: "2",
    GITHUB_INGEST_MAX_OPEN_JOBS: "12",
    GITHUB_INGEST_OPEN_PR_CAP: "4",
    GITHUB_INGEST_POLICY_SCAN_ENABLED: "true",
    GITHUB_INGEST_DENYLIST_REPOS: "example/project",
    GITHUB_INGEST_QUERIES_JSON: '["q1","q2"]',
    GITHUB_TOKEN: "ghp_test"
  });

  assert.equal(config.enabled, true);
  assert.equal(config.dryRun, false);
  assert.equal(config.intervalMs, 900000);
  assert.equal(config.minScore, 80);
  assert.equal(config.maxJobsPerRun, 3);
  assert.equal(config.maxJobsPerQuery, 2);
  assert.equal(config.maxOpenJobs, 12);
  assert.equal(config.openPrCap, 4);
  assert.equal(config.scanRepoPolicies, true);
  assert.ok(config.denylistRepos.includes("example/project"));
  assert.ok(config.denylistRepos.includes("palavido-dev/*"));
  assert.deepEqual(config.queries, ["q1", "q2"]);
  assert.equal(config.githubToken, "ghp_test");
});

test("loadGithubIssueIngestionConfig keeps owner-wildcard maintainer denylist entries", () => {
  const config = loadGithubIssueIngestionConfig({
    MAINTAINER_DENYLIST_REPOS: "palavido-dev/*,example/project"
  });
  assert.ok(config.denylistRepos.includes("palavido-dev/*"));
  assert.ok(config.denylistRepos.includes("example/project"));
});

test("denylisted GitHub listings are archived on the next scheduler tick", async () => {
  const { job, platform, scheduler } = retirementFixture({
    queries: [],
    denylistRepos: ["palavido-dev/*"]
  });
  platform.jobs[0] = {
    ...job,
    source: { type: "github_issue", repo: "palavido-dev/gratis-gis", issueNumber: 1344 }
  };
  const summary = await scheduler.runOnce();
  assert.equal(summary.retiredCount, 1);
  assert.equal(platform.getJobDefinition(job.id).lifecycle.status, "archived");
  assert.equal(platform.listJobs().length, 0);
});
