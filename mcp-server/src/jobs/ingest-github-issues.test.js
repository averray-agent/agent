import test from "node:test";
import assert from "node:assert/strict";

import {
  ingestGithubIssues,
  scoreIssue,
  toPlatformJob
} from "./ingest-github-issues.js";

const GOOD_ISSUE = {
  title: "Add tests for parser validation error",
  body: "The parser currently accepts an invalid edge case. Add a regression test and improve the validation error.",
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

test("scoreIssue prefers clear, testable starter issues", () => {
  const score = scoreIssue(GOOD_ISSUE);
  assert.ok(score >= 80);
});

test("scoreIssue penalizes risky or unclear issues", () => {
  const score = scoreIssue({
    title: "Security architecture migration for OAuth subsystem",
    body: "Long-running design discussion.",
    number: 7,
    html_url: "https://github.com/example/project/issues/7",
    repository_url: "https://api.github.com/repos/example/project",
    labels: [{ name: "security" }, { name: "architecture" }],
    comments: 31,
    locked: true
  });
  assert.equal(score, 0);
});

test("toPlatformJob preserves GitHub issue context as job metadata", () => {
  const job = toPlatformJob(GOOD_ISSUE, 92);

  assert.equal(job.id, "pr-example-project-42");
  assert.equal(job.title, `Implement GitHub issue: ${GOOD_ISSUE.title}`);
  assert.equal(job.jobType, "work");
  assert.equal(job.requiredRole, "worker");
  assert.equal(job.category, "testing");
  assert.equal(job.rewardAsset, "USDC");
  assert.equal(job.onboardingWaiverEligible, true);
  assert.equal(job.source.type, "github_issue");
  assert.equal(job.source.repo, "example/project");
  assert.equal(job.source.issueNumber, 42);
  assert.equal(job.source.score, 92);
  assert.ok(job.acceptanceCriteria.some((entry) => entry.includes("issue #42")));
  assert.ok(job.agentInstructions.some((entry) => entry.includes(GOOD_ISSUE.html_url)));
  assert.equal(job.verifierMode, "github_pr");
  assert.equal(job.verifierMinimumScore, 80);
  assert.equal(job.requireIssueReference, true);
  assert.equal(job.requireTestEvidence, true);
  assert.equal(job.requireClaimantBinding, true);
  assert.equal(job.outputSchemaRef, "schema://jobs/github-pr-evidence-output");
  assert.ok(job.agentInstructions.some((entry) => entry.includes("Open a pull request")));
  assert.equal(job.agentInstructions.some((entry) => /do not .*pull request/iu.test(entry)), false);
  assert.equal(job.source.maintainerPolicy.openPrCap, 3);
  assert.deepEqual(job.verification.signals, [
    "pr_exists",
    "repo_matches",
    "issue_referenced",
    "claimant_bound",
    "test_evidence_present"
  ]);
});

test("ingestGithubIssues skips denylisted repos", async () => {
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    maintainerPolicy: {
      denylistRepos: ["example/project"]
    },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { items: [GOOD_ISSUE] };
      }
    })
  });

  assert.equal(payload.count, 0);
  assert.equal(payload.jobs.length, 0);
  assert.equal(payload.skippedDetails[0].reason, "repo_denylisted");
});

test("ingestGithubIssues skips maintainer opt-out owner wildcards", async () => {
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          items: [{
            ...GOOD_ISSUE,
            html_url: "https://github.com/palavido-dev/gratis-gis/issues/1344",
            repository_url: "https://api.github.com/repos/palavido-dev/gratis-gis"
          }]
        };
      }
    })
  });

  assert.equal(payload.count, 0);
  assert.equal(payload.jobs.length, 0);
  assert.equal(payload.skippedDetails[0].repo, "palavido-dev/gratis-gis");
  assert.equal(payload.skippedDetails[0].reason, "repo_denylisted");
});

test("ingestGithubIssues skips default security and standards denylist repos", async () => {
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          items: [{
            ...GOOD_ISSUE,
            html_url: "https://github.com/w3c/csswg-drafts/issues/42",
            repository_url: "https://api.github.com/repos/w3c/csswg-drafts"
          }]
        };
      }
    })
  });

  assert.equal(payload.count, 0);
  assert.equal(payload.jobs.length, 0);
  assert.equal(payload.skippedDetails[0].repo, "w3c/csswg-drafts");
  assert.equal(payload.skippedDetails[0].reason, "repo_denylisted");
});

test("ingestGithubIssues scans repository policy files when enabled", async () => {
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    maintainerPolicy: {
      denylistRepos: [],
      scanRepoPolicies: true
    },
    fetchImpl: async (url) => {
      if (String(url).includes("/search/issues")) {
        return {
          ok: true,
          async json() {
            return { items: [GOOD_ISSUE] };
          }
        };
      }
      return {
        status: String(url).includes("CONTRIBUTING.md") ? 200 : 404,
        ok: String(url).includes("CONTRIBUTING.md"),
        async text() {
          return "Please do not submit AI generated pull requests.";
        }
      };
    }
  });

  assert.equal(payload.count, 0);
  assert.equal(payload.skippedDetails[0].reason, "repo_ai_policy_denies_agent_contributions");
});

test("ingestGithubIssues stores one resolved GitHub repository id for a renamed-safe cache", async () => {
  const calls = [];
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes("/search/issues")) {
        return {
          ok: true,
          async json() {
            return {
              items: [
                GOOD_ISSUE,
                { ...GOOD_ISSUE, number: 43, html_url: "https://github.com/example/project/issues/43" }
              ]
            };
          }
        };
      }
      if (String(url).includes("/comments")) {
        return { ok: true, async json() { return []; } };
      }
      assert.equal(String(url), "https://api.github.com/repos/example/project");
      return {
        ok: true,
        async json() {
          return { id: 1344638682, full_name: "example/project" };
        }
      };
    }
  });

  assert.equal(payload.jobs.length, 2);
  assert.equal(payload.jobs[0].source.githubRepoId, 1344638682);
  assert.equal(payload.jobs[1].source.githubRepoId, 1344638682);
  assert.equal(calls.filter((url) => url === "https://api.github.com/repos/example/project").length, 1);
});

test("ingestGithubIssues uses an embedded repository id and omits it when lookup fails", async () => {
  const embedded = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    fetchImpl: async (url) => {
      if (String(url).includes("/search/issues")) {
        return {
          ok: true,
          async json() {
            return { items: [{ ...GOOD_ISSUE, repository: { id: 77, full_name: "example/project" } }] };
          }
        };
      }
      throw new Error("repo lookup is unnecessary when the issue already carries its id");
    }
  });
  assert.equal(embedded.jobs[0].source.githubRepoId, 77);

  const failed = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    fetchImpl: async (url) => {
      if (String(url).includes("/search/issues")) {
        return { ok: true, async json() { return { items: [GOOD_ISSUE] }; } };
      }
      return { ok: false, status: 503, async json() { return {}; } };
    }
  });
  assert.equal(failed.jobs[0].source.repo, "example/project");
  assert.equal(failed.jobs[0].source.githubRepoId, undefined);
});

test("fetched stop comments do not replace the search comment count used for scoring", async () => {
  const body = "The parser currently accepts an invalid edge case. Add a regression test and improve the validation error so the message stays specific.";
  const crowded = { ...GOOD_ISSUE, body, comments: 40 };
  const quiet = { ...crowded, comments: 2 };
  assert.equal(scoreIssue(crowded), scoreIssue(quiet) - 10);
  const calls = [];
  const logs = [];
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 1,
    logger: { warn(payload, message) { logs.push({ payload, message }); }, info() {} },
    fetchImpl: async (url) => {
      calls.push(String(url));
      if (String(url).includes("/search/issues")) {
        return { ok: true, async json() { return { items: [crowded] }; } };
      }
      if (String(url).includes("/comments")) {
        return {
          ok: true,
          async json() {
            return Array.from({ length: 20 }, (_, index) => ({
              id: index + 1,
              author_association: "NONE",
              body: "thanks"
            }));
          }
        };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    }
  });
  assert.equal(payload.jobs.length, 1);
  assert.equal(payload.jobs[0].source.comments, 40);
  assert.equal(payload.jobs[0].source.score, scoreIssue(crowded));
  assert.equal(Number.isNaN(payload.jobs[0].source.comments), false);
  const commentUrl = calls.find((url) => url.includes("/comments"));
  assert.equal(new URL(commentUrl).searchParams.get("page"), "2");
  assert.equal(new URL(commentUrl).searchParams.has("sort"), false);
  assert.equal(new URL(commentUrl).searchParams.has("direction"), false);
  assert.match(commentUrl, /per_page=20/);
  assert.equal(logs.length, 0);

  const skipped = [];
  await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 1,
    fetchImpl: async (url) => {
      if (String(url).includes("/comments")) skipped.push(String(url));
      if (String(url).includes("/search/issues")) {
        return { ok: true, async json() { return { items: [{ ...crowded, comments: 0 }] }; } };
      }
      return { ok: false, status: 404, async json() { return {}; } };
    }
  });
  assert.deepEqual(skipped, []);

  const failed = [];
  await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 1,
    logger: { warn(payload, message) { failed.push({ payload, message }); } },
    fetchImpl: async (url) => {
      if (String(url).includes("/search/issues")) {
        return { ok: true, async json() { return { items: [crowded] }; } };
      }
      if (String(url).includes("/comments")) throw new Error("comment read down");
      return { ok: false, status: 404, async json() { return {}; } };
    }
  });
  assert.equal(failed[0].payload.event, "maintainer_stop_comment_fetch_failed");
  assert.equal(failed[0].payload.issueNumber, 42);
  assert.equal(JSON.stringify(failed).includes("comment read down"), false);
});

test("ingestGithubIssues returns dry-run shaped jobs and filters pull requests", async () => {
  const payload = await ingestGithubIssues({
    query: "is:issue is:open label:good-first-issue",
    limit: 5,
    minScore: 55,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return {
          items: [
            GOOD_ISSUE,
            { ...GOOD_ISSUE, number: 99, pull_request: { url: "https://api.github.com/repos/example/project/pulls/99" } }
          ]
        };
      }
    })
  });

  assert.equal(payload.count, 1);
  assert.equal(payload.jobs.length, 1);
  assert.equal(payload.jobs[0].source.issueNumber, 42);
  assert.equal(payload.jobs[0].verification.method, "github_pr");
});


for (const [count, stopId, expectedPages, detects] of [
  [45, 45, [3, 2], true], // MEMBER stop on the last page must be seen.
  [45, 26, [3, 2], true], // Tail of the previous page fills the newest 20.
  [45, 25, [3, 2], false], // Older comments outside that bound are excluded.
  [40, 40, [2], true], // A full last page needs no preceding-page request.
  [5, 5, [1], true] // Never request page zero.
]) {
  test(`comment pagination reads the newest window: count=${count}, stop=${stopId}`, async () => {
    const issue = { ...GOOD_ISSUE, comments: count, repository: { id: 77, full_name: "example/project" } };
    const pages = [];
    const payload = await ingestGithubIssues({
      query: "is:issue is:open label:good-first-issue", limit: 5, minScore: 1,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/search/issues") return { ok: true, json: async () => ({ items: [issue] }) };
        if (parsed.pathname === "/repos/example/project/issues/42/comments") {
          assert.equal(parsed.searchParams.get("per_page"), "20");
          assert.equal(parsed.searchParams.has("sort"), false);
          assert.equal(parsed.searchParams.has("direction"), false);
          const page = Number(parsed.searchParams.get("page"));
          pages.push(page);
          const all = Array.from({ length: count }, (_, index) => ({ id: index + 1,
            author_association: index + 1 === stopId ? "MEMBER" : "NONE",
            body: index + 1 === stopId ? "Please stop sending AI-generated pull requests." : "thanks"
          }));
          return { ok: true, json: async () => all.slice((page - 1) * 20, page * 20) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }
    });
    assert.deepEqual(pages, expectedPages);
    assert.equal(payload.jobs.length, detects ? 0 : 1);
    if (detects) {
      assert.equal(payload.skippedDetails[0].reason, "maintainer_stop_signal");
      assert.deepEqual(payload.skippedDetails[0].stopSources, [`comment:${stopId}`]);
      assert.equal(payload.skippedDetails[0].escalates, true);
    } else {
      assert.equal(payload.jobs[0].source.comments, count);
      assert.equal(payload.jobs[0].source.score, scoreIssue(issue));
    }
  });
}
