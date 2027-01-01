import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLogger } from "../core/logger.js";
import { GithubPrReviewService } from "./github-pr-review-service.js";
import { listAuditEvents } from "../protocols/http/operator-activity-feed.js";
import { VerifierService } from "./verifier-service.js";
import { VerifierRegistry } from "./verifier-handlers.js";
import { MemoryStateStore } from "../core/state-store.js";
import { transitionSession } from "../core/session-state-machine.js";
import { normalizeSubmission } from "../core/submission.js";
import { buildAverrayDisclosureFooter } from "../core/maintainer-surface-policy.js";
import { buildVerificationContract } from "../core/verifier-contract.js";
import { buildJobSnapshot } from "../core/job-snapshot.js";
import { BlockchainGateway } from "../blockchain/gateway.js";
import { ZERO_BYTES32 } from "../blockchain/abis.js";
import { VerificationIngestionService } from "./verification-ingestion-service.js";
import { computeVerdictCoreCommitment } from "../core/work-receipt.js";
import { ConflictError } from "../core/errors.js";
import { createVerifierRoutes } from "../protocols/http/verifier-routes.js";

const FIXTURE_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
  "verifier-replay"
);

function loadFixturesForHandler(handlerId) {
  const handlerDir = path.join(FIXTURE_ROOT, handlerId);
  const versions = readdirSync(handlerDir).filter((entry) => /^v\d+$/u.test(entry));
  const fixtures = [];
  for (const version of versions) {
    const versionDir = path.join(handlerDir, version);
    for (const file of readdirSync(versionDir).filter((name) => name.endsWith(".json"))) {
      const fixture = JSON.parse(readFileSync(path.join(versionDir, file), "utf8"));
      fixtures.push({ name: `${handlerId}/${version}/${file}`, version, fixture });
    }
  }
  return fixtures;
}

function listFixtureHandlerIds() {
  return readdirSync(FIXTURE_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function fixtureVersionsForHandler(handlerId) {
  const handlerDir = path.join(FIXTURE_ROOT, handlerId);
  return readdirSync(handlerDir)
    .filter((entry) => /^v\d+$/u.test(entry))
    .sort();
}

const SESSION_ID = "release-readiness-check-001:0xabc";

function withJobSnapshot(session, job, options = undefined) {
  return { ...session, jobSnapshot: buildJobSnapshot(job, options) };
}

test("verifySubmission persists verification input and supports replay", async () => {
  const stateStore = new MemoryStateStore();
  const session = transitionSession({
    sessionId: SESSION_ID,
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: "release-readiness-check-001",
    submission: normalizeSubmission({
      release_id: "release-2026-04-19",
      checks_passed: ["api-health", "indexer-health"],
      checks_failed: [],
      blockers: [],
      go_no_go: "go"
    })
  }, "claimed", { reason: "job_claimed" });

  const job = {
    id: "release-readiness-check-001",
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierMode: "deterministic",
    verifierConfig: {
      version: 1,
      handler: "deterministic",
      expectedOutputs: ["release_id", "checks_passed", "go_no_go"],
      matchMode: "contains_all"
    }
  };
  const submitted = transitionSession(
    withJobSnapshot(session, job),
    "submitted",
    { reason: "work_submitted" }
  );
  await stateStore.upsertSession(submitted);

  const platformService = {
    resumeSession: (sessionId) => stateStore.getSession(sessionId),
    getJobDefinition: () => job,
    ingestVerification: async (sessionId, verdict, { payoutTx } = {}) => {
      const current = await stateStore.getSession(sessionId);
      const updated = transitionSession({
        ...current,
        ...(payoutTx ? { payoutTx } : {})
      }, verdict.outcome === "approved" ? "resolved" : "rejected", {
        reason: "verification_resolved"
      });
      await stateStore.upsertSession(updated);
      await stateStore.upsertVerificationResult(sessionId, { ...verdict, session: updated });
      return updated;
    }
  };

  const service = new VerifierService(platformService, stateStore);
  const result = await service.verifySubmission({ sessionId: SESSION_ID });

  assert.equal(result.outcome, "approved");
  assert.equal(result.handlerVersion, 1);
  assert.equal(result.verifierPolicyVersion, 1);
  assert.equal(result.verifierConfigVersion, 1);
  assert.deepEqual(result.verifierConfigSnapshot, job.verifierConfig);
  assert.equal(result.verificationContract.version, "verification-contract-v1");
  assert.equal(result.verificationContract.handler, "deterministic");
  assert.equal(result.verificationContract.handlerVersion, 1);
  assert.equal(result.verificationContract.verifierPolicyVersion, 1);
  assert.equal(typeof result.verifierConfigHash, "string");
  assert.equal(typeof result.verificationInputHash, "string");
  assert.equal(result.verificationInput.kind, "structured");

  job.verifierConfig = {
    ...job.verifierConfig,
    expectedOutputs: ["this live config would fail the original submission"]
  };

  const replay = await service.replayVerification(SESSION_ID);
  assert.equal(replay.replay, true);
  assert.equal(replay.outcome, "approved");
  assert.equal(replay.originalOutcome, "approved");
  assert.equal(replay.verifierConfigHash, result.verifierConfigHash);
  assert.deepEqual(replay.verifierConfigSnapshot.expectedOutputs, ["release_id", "checks_passed", "go_no_go"]);
});

test("verifySubmission passes the actual claimant wallet and claim session to the verifier", async () => {
  const stateStore = new MemoryStateStore();
  const claimantWallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const job = {
    id: "external-pr-job-1",
    verifierMode: "github_pr",
    verifierConfig: { version: 1, handler: "github_pr", requireClaimantBinding: true }
  };
  const submitted = transitionSession(withJobSnapshot({
    sessionId: "external-pr-session-1",
    wallet: claimantWallet,
    jobId: "external-pr-job-1",
    submission: normalizeSubmission({
      prUrl: "https://github.com/example/project/pull/77",
      summary: "Fixes #42.",
      tests: "npm test passed"
    })
  }, job), "claimed", { reason: "job_claimed" });
  await stateStore.upsertSession(transitionSession(submitted, "submitted", { reason: "work_submitted" }));

  let receivedContext;
  const platformService = {
    resumeSession: (sessionId) => stateStore.getSession(sessionId),
    getJobDefinition: () => job,
    ingestVerification: async (sessionId) => stateStore.getSession(sessionId)
  };
  const service = new VerifierService(platformService, stateStore, undefined, {
    async evaluate(_job, _evidence, context) {
      receivedContext = context;
      return {
        handler: "github_pr",
        handlerVersion: 1,
        outcome: "rejected",
        reasonCode: "GITHUB_PR_EVIDENCE_INCOMPLETE"
      };
    },
    listHandlers: () => ["github_pr"]
  });

  await service.verifySubmission({ sessionId: "external-pr-session-1" });

  assert.deepEqual(receivedContext, {
    claimantWallet,
    claimSessionId: "external-pr-session-1"
  });
});

test("inconclusive never settles and platform_fault stops after opening its internal remediation", async () => {
  for (const outcome of ["inconclusive", "platform_fault"]) {
    const stateStore = new MemoryStateStore();
    const job = {
      id: `non-terminal-${outcome}`,
      verifierMode: "deterministic",
      verifierConfig: { handler: "deterministic", version: 1 }
    };
    const claimed = transitionSession(withJobSnapshot({
      sessionId: `session-${outcome}`,
      wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      jobId: job.id,
      submission: "evidence"
    }, job), "claimed", { reason: "job_claimed" });
    await stateStore.upsertSession(transitionSession(claimed, "submitted", { reason: "work_submitted" }));
    let chainState = 3;
    let rejectionCalls = 0;
    let openDisputeCalls = 0;
    let arbitratorSettlementCalls = 0;
    let ingested;
    const service = new VerifierService(
      {
        resumeSession: (id) => stateStore.getSession(id),
        ingestVerification: async (_id, verdict, options) => {
          ingested = { verdict, options };
          return stateStore.getSession(claimed.sessionId);
        }
      },
      stateStore,
      {
        isEnabled: () => true,
        getJob: async () => ({
          state: chainState,
          specHash: claimed.jobSnapshot.specHash,
          worker: claimed.wallet,
          asset: "0x0000053900000000000000000000000001200000",
          reward: 1,
          rewardRaw: "1000000",
          released: 0,
          releasedRaw: "0"
        }),
        prepareResolveDispute: async () => ({
          to: "0x4444444444444444444444444444444444444444",
          value: "0",
          data: "0x1234"
        }),
        resolveSinglePayout: async () => {
          rejectionCalls += 1;
          chainState = 4;
          return { txHash: "0xreject", status: 1 };
        },
        openDispute: async () => {
          openDisputeCalls += 1;
          chainState = 5;
          return { txHash: "0xopen", status: 1 };
        },
        resolveDispute: async () => {
          arbitratorSettlementCalls += 1;
        }
      },
      {
        evaluate: async () => ({
          handler: "deterministic",
          handlerVersion: 1,
          outcome,
          reasonCode: outcome === "platform_fault" ? "PLATFORM_RUNTIME_FAILED" : "EVIDENCE_AMBIGUOUS",
          workerConsequence: "none"
        })
      }
    );

    const result = await service.verifySubmission({ sessionId: claimed.sessionId });
    assert.equal(result.outcome, outcome);
    assert.equal(rejectionCalls, outcome === "platform_fault" ? 1 : 0);
    assert.equal(openDisputeCalls, outcome === "platform_fault" ? 1 : 0);
    assert.equal(arbitratorSettlementCalls, 0);
    assert.equal(ingested.options.payoutTx, undefined);
  }
});

test("verifySubmission rejects non-verifiable sessions before handler or chain side effects", async () => {
  const stateStore = new MemoryStateStore();
  const claimed = transitionSession({
    sessionId: SESSION_ID,
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: "release-readiness-check-001"
  }, "claimed", { reason: "job_claimed" });
  await stateStore.upsertSession(claimed);

  let evaluated = false;
  let resolvedOnChain = false;
  const service = new VerifierService(
    {
      resumeSession: (sessionId) => stateStore.getSession(sessionId),
      getJobDefinition: () => {
        throw new Error("job definition should not be needed before transition guard");
      },
      ingestVerification: () => {
        throw new Error("verification should not ingest before transition guard");
      }
    },
    stateStore,
    {
      isEnabled: () => true,
      resolveSinglePayout: async () => {
        resolvedOnChain = true;
      }
    },
    {
      evaluate: async () => {
        evaluated = true;
        return { outcome: "approved" };
      },
      listHandlers: () => []
    }
  );

  await assert.rejects(
    () => service.verifySubmission({ sessionId: SESSION_ID }),
    (error) => {
      assert.equal(error.code, "invalid_session_transition");
      assert.equal(error.details.currentStatus, "claimed");
      assert.equal(error.details.nextStatus, "resolved|rejected|disputed");
      return true;
    }
  );
  assert.equal(evaluated, false);
  assert.equal(resolvedOnChain, false);
});

test("verifySubmission fails closed when the claim-time snapshot is absent", async () => {
  const stateStore = new MemoryStateStore();
  const submitted = transitionSession(transitionSession({
    sessionId: "legacy-without-snapshot",
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: "legacy-job",
    submission: "complete"
  }, "claimed", { reason: "job_claimed" }), "submitted", { reason: "work_submitted" });
  await stateStore.upsertSession(submitted);
  let evaluated = false;
  let settled = false;
  const service = new VerifierService(
    { resumeSession: (id) => stateStore.getSession(id) },
    stateStore,
    {
      isEnabled: () => true,
      getJob: async () => { throw new Error("chain must not be read before the local pin is proven"); },
      resolveSinglePayout: async () => { settled = true; }
    },
    {
      evaluate: async () => { evaluated = true; },
      listHandlers: () => []
    }
  );

  await assert.rejects(
    () => service.verifySubmission({ sessionId: submitted.sessionId }),
    (error) => error?.code === "job_snapshot_missing"
      && error?.details?.integrityFailure === true
      && error?.details?.operatorHandlingRequired === true
  );
  assert.equal(evaluated, false);
  assert.equal(settled, false);
  assert.equal((await stateStore.getSession(submitted.sessionId)).status, "submitted");
});

test("verify-time integrity remains fail-closed when the chain commitment read is unavailable", async () => {
  const stateStore = new MemoryStateStore();
  const job = {
    id: "integrity-read-outage",
    verifierMode: "benchmark",
    verifierConfig: { handler: "benchmark", requiredKeywords: ["complete"] }
  };
  const submitted = transitionSession(transitionSession(withJobSnapshot({
    sessionId: "integrity-read-outage:0xabc",
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: job.id,
    submission: "complete"
  }, job), "claimed", { reason: "job_claimed" }), "submitted", { reason: "work_submitted" });
  await stateStore.upsertSession(submitted);
  let evaluated = false;
  let settled = false;
  const service = new VerifierService(
    { resumeSession: (id) => stateStore.getSession(id) },
    stateStore,
    {
      isEnabled: () => true,
      getJob: async () => { throw new Error("temporary RPC outage"); },
      resolveSinglePayout: async () => { settled = true; }
    },
    {
      evaluate: async () => { evaluated = true; },
      listHandlers: () => []
    }
  );

  await assert.rejects(
    () => service.verifySubmission({ sessionId: submitted.sessionId }),
    (error) => error?.code === "job_snapshot_chain_read_failed"
      && error?.details?.integrityFailure === true
  );
  assert.equal(evaluated, false);
  assert.equal(settled, false);
  assert.equal((await stateStore.getSession(submitted.sessionId)).status, "submitted");
});

test("verifySubmission treats snapshot tampering and on-chain specHash drift as integrity failures", async () => {
  const job = {
    id: "integrity-job",
    verifierMode: "benchmark",
    verifierConfig: { handler: "benchmark", requiredKeywords: ["complete"] }
  };
  const base = transitionSession(transitionSession(withJobSnapshot({
    sessionId: "integrity-job:0xabc",
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: job.id,
    submission: "complete"
  }, job), "claimed", { reason: "job_claimed" }), "submitted", { reason: "work_submitted" });

  for (const scenario of ["tampered_local_snapshot", "on_chain_spec_hash_mismatch"]) {
    const stateStore = new MemoryStateStore();
    const submitted = structuredClone(base);
    if (scenario === "tampered_local_snapshot") {
      submitted.jobSnapshot.definition.verifierConfig.requiredKeywords = ["different"];
    }
    await stateStore.upsertSession(submitted);
    let evaluated = false;
    let settled = false;
    const service = new VerifierService(
      { resumeSession: (id) => stateStore.getSession(id) },
      stateStore,
      {
        isEnabled: () => true,
        getJob: async () => ({
          state: 3,
          specHash: scenario === "on_chain_spec_hash_mismatch"
            ? `0x${"f".repeat(64)}`
            : base.jobSnapshot.specHash
        }),
        resolveSinglePayout: async () => { settled = true; }
      },
      {
        evaluate: async () => { evaluated = true; },
        listHandlers: () => []
      }
    );

    await assert.rejects(
      () => service.verifySubmission({ sessionId: submitted.sessionId }),
      (error) => error?.details?.integrityFailure === true
        && error?.code === (scenario === "tampered_local_snapshot"
          ? "job_snapshot_definition_hash_mismatch"
          : "job_snapshot_on_chain_spec_hash_mismatch")
    );
    assert.equal(evaluated, false, scenario);
    assert.equal(settled, false, scenario);
    assert.equal((await stateStore.getSession(submitted.sessionId)).status, "submitted");
  }
});

test("verifySubmission validates built-in schema-native input before handler or chain side effects", async () => {
  const stateStore = new MemoryStateStore();
  const job = {
    id: "release-readiness-check-001",
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierConfig: {
      version: 1,
      handler: "deterministic",
      expectedOutputs: ["release_id"],
      matchMode: "contains_all"
    }
  };
  const session = transitionSession(withJobSnapshot({
    sessionId: SESSION_ID,
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: "release-readiness-check-001",
    submission: normalizeSubmission("complete")
  }, job), "claimed", { reason: "job_claimed" });
  await stateStore.upsertSession(transitionSession(session, "submitted", { reason: "work_submitted" }));

  let evaluated = false;
  let resolvedOnChain = false;
  const service = new VerifierService(
    {
      resumeSession: (sessionId) => stateStore.getSession(sessionId),
      getJobDefinition: () => job,
      ingestVerification: () => {
        throw new Error("verification should not ingest before schema validation passes");
      }
    },
    stateStore,
    {
      isEnabled: () => true,
      getJob: async () => ({ state: 3, specHash: buildJobSnapshot(job).specHash }),
      resolveSinglePayout: async () => {
        resolvedOnChain = true;
      }
    },
    {
      evaluate: async () => {
        evaluated = true;
        return { outcome: "approved" };
      },
      listHandlers: () => []
    }
  );

  await assert.rejects(
    () => service.verifySubmission({ sessionId: SESSION_ID }),
    (error) => {
      assert.equal(error.code, "invalid_request");
      assert.match(error.message, /Schema-native jobs require/u);
      assert.equal(error.details.schemaValidates, "payload.submission");
      return true;
    }
  );
  assert.equal(evaluated, false);
  assert.equal(resolvedOnChain, false);
});

test("github_pr verifier scores structured PR evidence and exposes reputation signals", async () => {
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch()
  });
  const job = {
    id: "oss-example-project-42-add-tests",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "testing",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42,
      issueUrl: "https://github.com/example/project/issues/42"
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: true
    }
  };

  const verdict = await registry.evaluate(job, normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Adds regression coverage and fixes parser validation for #42.",
    tests: "npm test passed",
    issueNumber: 42,
    checksPassing: true
  }));

  assert.equal(verdict.outcome, "approved");
  assert.equal(verdict.handler, "github_pr");
  assert.equal(verdict.evidence.repo, "example/project");
  assert.equal(verdict.evidence.pullNumber, 77);
  assert.equal(verdict.checks.repoMatches, true);
  assert.equal(verdict.signals.prOpened, true);
  assert.equal(verdict.reputationSignals.checksPassed, 1);
});

test("github_pr verifier requires human review for different repo names without live identity", async () => {
  const registry = new VerifierRegistry();
  const job = {
    id: "oss-example-project-42-add-tests",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "testing",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: true
    }
  };

  const verdict = await registry.evaluate(job, normalizeSubmission({
    prUrl: "https://github.com/other/project/pull/77",
    summary: "Fixes #42.",
    tests: "npm test passed",
    issueNumber: 42
  }));

  assert.equal(verdict.outcome, "disputed");
  assert.equal(verdict.checks.repoMatches, null);
  assert.equal(verdict.checks.repoMatchMethod, "unknown");
  assert.equal(verdict.checks.repoMatchFallbackReason, "github_token_not_configured");
  assert.equal(verdict.signals.prOpened, false);
});

test("github_pr verifier enriches PR evidence from GitHub when token is configured", async () => {
  const calls = [];
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith("/pulls/77")) {
        return jsonResponse({
          html_url: "https://github.com/example/project/pull/77",
          title: "Fix parser validation",
          body: "Closes #42",
          state: "open",
          merged: false,
          base: { repo: { id: 42, full_name: "example/project", created_at: "2026-08-24T00:00:00Z" } },
          head: { sha: "abc123" }
        });
      }
      if (url.endsWith("/commits/abc123/status")) {
        return jsonResponse({ state: "success" });
      }
      if (url.endsWith("/commits/abc123/check-runs")) {
        return jsonResponse({
          check_runs: [
            { status: "completed", conclusion: "success" }
          ]
        });
      }
      if (url.endsWith("/pulls/77/reviews")) {
        return jsonResponse([
          { state: "APPROVED", user: { login: "maintainer" } }
        ]);
      }
      return { ok: false, status: 404, async json() { return {}; } };
    }
  });
  const job = {
    id: "oss-example-project-42-add-tests",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "testing",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: true
    }
  };

  const verdict = await registry.evaluate(job, normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Opened the PR."
  }));

  assert.equal(verdict.outcome, "approved");
  assert.equal(verdict.githubLookup.status, "verified");
  assert.equal(verdict.checks.issueReferenced, true);
  assert.equal(verdict.checks.checksPassing, true);
  assert.equal(verdict.checks.reviewApproved, true);
  assert.equal(verdict.reputationSignals.maintainerApproved, 1);
  assert.ok(calls.some((url) => url.endsWith("/commits/abc123/check-runs")));
});

test("github_pr lookup failures escalate to human review rather than approving submitted claims", async () => {
  const job = {
    id: "external-example-project-42",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "coding",
    source: {
      type: "external",
      declared: {
        type: "github_issue",
        repo: "example/project",
        issueNumber: 42,
        issueUrl: "https://github.com/example/project/issues/42"
      }
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: true
    }
  };

  const evidence = normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Claims to fix #42.",
    tests: "npm test passed",
    issueNumber: 42,
    checksPassing: true,
    merged: true
  });
  const cases = [
    {
      name: "credentials unavailable",
      githubToken: "",
      fetchImpl: liveGithubPrFetch()
    },
    {
      name: "rate limited",
      fetchImpl: async () => ({ ok: false, status: 429, async json() { return {}; } })
    },
    {
      name: "private or inaccessible repository",
      fetchImpl: async () => ({ ok: false, status: 404, async json() { return {}; } })
    },
    {
      name: "network unavailable",
      fetchImpl: async () => { throw new Error("network_down"); }
    },
    {
      name: "partially unreadable",
      fetchImpl: async (url) => {
        if (url.endsWith("/pulls/77")) {
          return jsonResponse({
            html_url: "https://github.com/example/project/pull/77",
            title: "Fix parser validation",
            body: "Closes #42",
            state: "open",
            merged: false,
            base: { repo: { id: 42, full_name: "example/project", created_at: "2026-08-24T00:00:00Z" } },
            head: { sha: "abc123" }
          });
        }
        throw new Error("secondary_lookup_failed");
      }
    }
  ];

  for (const scenario of cases) {
    const verdict = await new VerifierRegistry({
      githubToken: scenario.githubToken ?? "github_pat_test",
      fetchImpl: scenario.fetchImpl
    }).evaluate(job, evidence);

    assert.equal(verdict.outcome, "disputed", scenario.name);
    assert.equal(verdict.handler, "human_fallback", scenario.name);
    assert.equal(verdict.escalatedFrom, "github_pr", scenario.name);
    assert.equal(verdict.reasonCode, "HUMAN_REVIEW_REQUIRED", scenario.name);
    assert.match(verdict.detail, /not auto-approved/iu, scenario.name);
  }
});

test("github_pr ambiguous live score escalates to human review", async () => {
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch()
  });
  const verdict = await registry.evaluate({
    id: "external-example-project-42",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "coding",
    source: {
      type: "external",
      declared: {
        type: "github_issue",
        repo: "example/project",
        issueNumber: 42,
        issueUrl: "https://github.com/example/project/issues/42"
      }
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 100,
      requireIssueReference: true,
      requireTestEvidence: true
    }
  }, normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Fixes #42.",
    tests: "npm test passed"
  }));

  assert.equal(verdict.githubLookup.status, "verified");
  assert.equal(verdict.outcome, "disputed");
  assert.equal(verdict.handler, "human_fallback");
  assert.match(verdict.detail, /github_score_ambiguous/u);
});

test("github_pr verifier rejects observable PR bodies missing required disclosure footer", async () => {
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: async (url) => {
      if (url.endsWith("/pulls/77")) {
        return jsonResponse({
          html_url: "https://github.com/example/project/pull/77",
          title: "Fix parser validation",
          body: "Closes #42",
          state: "open",
          merged: false,
          base: { repo: { id: 42, full_name: "example/project", created_at: "2026-08-24T00:00:00Z" } },
          head: { sha: "abc123" }
        });
      }
      if (url.endsWith("/commits/abc123/status")) return jsonResponse({ state: "success" });
      if (url.endsWith("/commits/abc123/check-runs")) return jsonResponse({ check_runs: [] });
      if (url.endsWith("/pulls/77/reviews")) return jsonResponse([]);
      return { ok: false, status: 404, async json() { return {}; } };
    }
  });
  const job = {
    id: "oss-example-project-42-add-tests",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "testing",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42,
      maintainerPolicy: { disclosureRequired: true }
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: false
    }
  };

  const verdict = await registry.evaluate(job, normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Opened the PR."
  }));

  assert.equal(verdict.outcome, "rejected");
  assert.equal(verdict.checks.disclosureFooterPresent, false);
});

test("github_pr verifier accepts required disclosure footer when observed", async () => {
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch({
      body: `Closes #42\n\n${buildAverrayDisclosureFooter()}`
    })
  });
  const job = {
    id: "oss-example-project-42-add-tests",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "testing",
    source: {
      type: "github_issue",
      repo: "example/project",
      issueNumber: 42,
      maintainerPolicy: { disclosureRequired: true }
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: true
    }
  };

  const verdict = await registry.evaluate(job, normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Adds regression coverage for #42.",
    tests: "npm test passed",
    issueNumber: 42,
    prBody: `Closes #42\n\n${buildAverrayDisclosureFooter()}`
  }));

  assert.equal(verdict.outcome, "approved");
  assert.equal(verdict.checks.disclosureFooterPresent, true);
});

test("github_pr wizard gate accepts a live PR body bound to the actual claimant", async () => {
  const claimantWallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch({
      body: `Closes #42\n\n${buildAverrayDisclosureFooter({ agentWallet: claimantWallet })}`
    })
  });
  const verdict = await registry.evaluate(githubPrWizardJob(), normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Adds regression coverage for #42.",
    tests: "npm test passed"
  }), { claimantWallet, claimSessionId: "external-pr-session-1" });

  assert.equal(verdict.outcome, "approved");
  assert.equal(verdict.checks.claimantBinding, true);
  assert.equal(verdict.githubLookup.claimantBinding.status, "matched");
});

test("github_pr wizard gate rejects a claimant submitting someone else's merged PR", async () => {
  const claimantWallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const otherWorker = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch({
      body: `Closes #42\n\n${buildAverrayDisclosureFooter({ agentWallet: otherWorker })}`,
      merged: true
    })
  });
  const verdict = await registry.evaluate(githubPrWizardJob(), normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Submits an already merged PR for #42.",
    tests: "npm test passed"
  }), { claimantWallet, claimSessionId: "external-pr-session-claimant" });

  assert.equal(verdict.githubLookup.merged, true);
  assert.equal(verdict.githubLookup.claimantBinding.status, "mismatched");
  assert.equal(verdict.checks.claimantBinding, false);
  assert.equal(verdict.outcome, "rejected");
  assert.match(verdict.detail, /claimant must match the actual claimant/iu);
});

test("github_pr wizard gate accepts an exact claimant line without the template header", async () => {
  const claimantWallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch({
      body: `Closes #42\n\nAgent identity: ${claimantWallet}`,
      merged: true
    })
  });
  const verdict = await registry.evaluate(githubPrWizardJob(), normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Submits a merged PR for #42.",
    tests: "npm test passed"
  }), { claimantWallet, claimSessionId: "external-pr-session-claimant" });

  assert.equal(verdict.githubLookup.claimantBinding.status, "matched");
  assert.equal(verdict.githubLookup.claimantBinding.footerPresent, false);
  assert.equal(verdict.outcome, "approved");
  assert.ok(!verdict.blockers.some((blocker) => /claimant/iu.test(blocker)));
});

test("github_pr wizard gate escalates an unreadable live PR body to human review", async () => {
  const claimantWallet = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const registry = new VerifierRegistry({
    githubToken: "github_pat_test",
    fetchImpl: liveGithubPrFetch({ bodyReadable: false })
  });
  const verdict = await registry.evaluate(githubPrWizardJob(), normalizeSubmission({
    prUrl: "https://github.com/example/project/pull/77",
    summary: "Adds regression coverage for #42.",
    tests: "npm test passed"
  }), { claimantWallet, claimSessionId: "external-pr-session-1" });

  assert.equal(verdict.outcome, "disputed");
  assert.equal(verdict.handler, "human_fallback");
  assert.equal(verdict.escalatedFrom, "github_pr");
  assert.equal(verdict.githubLookup.prBodyReadable, false);
  assert.equal(verdict.githubLookup.claimantBinding.status, "unavailable");
});

function githubPrWizardJob() {
  return {
    id: "external-example-project-42",
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    category: "coding",
    source: {
      type: "external",
      declared: {
        type: "github_issue",
        repo: "example/project",
        issueNumber: 42,
        issueUrl: "https://github.com/example/project/issues/42"
      }
    },
    verifierConfig: {
      version: 1,
      handler: "github_pr",
      minimumScore: 60,
      requireIssueReference: true,
      requireTestEvidence: true,
      acceptMergedAsApproved: true,
      requireClaimantBinding: true
    }
  };
}

function liveGithubPrFetch({ body = "Closes #42", bodyReadable = true, merged = false } = {}) {
  return async (url) => {
    if (url.endsWith("/pulls/77")) {
      const pullRequest = {
        html_url: "https://github.com/example/project/pull/77",
        title: "Fix parser validation for #42",
        state: "open",
        merged,
        base: { repo: { id: 42, full_name: "example/project", created_at: "2026-08-24T00:00:00Z" } },
        head: { sha: "abc123" }
      };
      if (bodyReadable) pullRequest.body = body;
      return jsonResponse(pullRequest);
    }
    if (url.endsWith("/commits/abc123/status")) {
      return jsonResponse({ state: "success" });
    }
    if (url.endsWith("/commits/abc123/check-runs")) {
      return jsonResponse({
        check_runs: [{ status: "completed", conclusion: "success" }]
      });
    }
    if (url.endsWith("/pulls/77/reviews")) {
      return jsonResponse([{ state: "APPROVED", user: { login: "maintainer" } }]);
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };
}

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    async json() {
      return payload;
    }
  };
}

test("verification contract carries evidenceSchemaRef and lists it in snapshot fields", () => {
  const job = {
    id: "release-readiness-check-001",
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierMode: "deterministic",
    verifierConfig: {
      version: 1,
      handler: "deterministic",
      expectedOutputs: ["release_id"],
      matchMode: "contains_all"
    }
  };

  const contract = buildVerificationContract(job, { verdict: { handlerVersion: 1 } });
  assert.equal(contract.evidenceSchemaRef, "schema://jobs/release-readiness-output");
  assert.ok(contract.snapshotFields.includes("evidenceSchemaRef"));
});

test("verification contract separates verifier policy version from config version", () => {
  const job = {
    id: "policy-versioned-job",
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierMode: "deterministic",
    verification: {
      policyVersion: 3
    },
    verifierConfig: {
      version: 7,
      handler: "deterministic",
      expectedOutputs: ["release_id"],
      matchMode: "contains_all"
    }
  };

  const contract = buildVerificationContract(job, { verdict: { handlerVersion: 1 } });
  assert.equal(contract.verifierPolicyVersion, 3);
  assert.equal(contract.verifierConfigVersion, 7);
  assert.ok(contract.snapshotFields.includes("verifierPolicyVersion"));
  assert.ok(contract.snapshotFields.includes("verifierConfigVersion"));
});

test("verification contract prefers job.verification.evidenceSchemaRef when both are set", () => {
  const job = {
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verification: { evidenceSchemaRef: "schema://jobs/github-pr-evidence-output" },
    verifierConfig: { version: 1, handler: "benchmark", requiredKeywords: [], minimumMatches: 0 }
  };
  const contract = buildVerificationContract(job, {});
  assert.equal(contract.evidenceSchemaRef, "schema://jobs/github-pr-evidence-output");
});

test("every registered verifier handler has replay fixtures for its current handler version", () => {
  const registry = new VerifierRegistry({ githubToken: "" });
  const fixtureHandlers = new Set(listFixtureHandlerIds());

  for (const { id, version } of registry.listHandlerMetadata()) {
    assert.ok(fixtureHandlers.has(id), `missing replay fixture directory for handler ${id}`);
    const versions = fixtureVersionsForHandler(id);
    assert.ok(versions.includes(`v${version}`), `missing replay fixtures for ${id} current handler version v${version}`);
    assert.ok(
      loadFixturesForHandler(id).some((entry) => entry.version === `v${version}`),
      `no replay fixture JSON files for ${id} current handler version v${version}`
    );
  }
});

for (const handlerId of listFixtureHandlerIds()) {
  for (const { name, version, fixture } of loadFixturesForHandler(handlerId)) {
    test(`handler-versioned replay fixture remains stable under current handler: ${name}`, async () => {
      // A github_pr result is reproducible only with a live-derived snapshot;
      // submitted claims alone are deliberately insufficient for approval.
      const registry = fixture.handler === "github_pr"
        ? new VerifierRegistry({ githubToken: "github_pat_test", fetchImpl: liveGithubPrFetch() })
        : new VerifierRegistry({ githubToken: "" });
      const verdict = await registry.evaluate(fixture.job, fixture.verificationInput);
      assert.equal(verdict.handler, fixture.handler);
      assert.equal(
        verdict.handlerVersion,
        fixture.handlerVersion,
        `live handler version drifted from fixture ${name} (captured under ${version}); update fixture or surface a drift signal`
      );
      assert.equal(verdict.outcome, fixture.expected.outcome);
      assert.equal(verdict.reasonCode, fixture.expected.reasonCode);
      if (typeof fixture.expected.score === "number") {
        assert.equal(verdict.score, fixture.expected.score);
      }
      if (typeof fixture.expected.minimumScore === "number") {
        assert.ok(
          verdict.score >= fixture.expected.minimumScore,
          `expected score ${verdict.score} >= ${fixture.expected.minimumScore}`
        );
      }
      if (fixture.expected.checks) {
        for (const [check, expected] of Object.entries(fixture.expected.checks)) {
          assert.equal(verdict.checks?.[check], expected, `check ${check}`);
        }
      }
    });
  }
}

test("replayVerification reads stored verifier config snapshot when live job config drifts (benchmark)", async () => {
  const sessionId = "benchmark-narrative-001:0xaaa";
  const { fixture } = loadFixturesForHandler("benchmark")[0];
  const stateStore = new MemoryStateStore();

  const claimed = transitionSession(
    {
      sessionId,
      wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      jobId: fixture.job.id,
      submission: normalizeSubmission(fixture.verificationInput)
    },
    "claimed",
    { reason: "job_claimed" }
  );
  await stateStore.upsertSession(transitionSession(
    withJobSnapshot(claimed, fixture.job),
    "submitted",
    { reason: "work_submitted" }
  ));

  const liveJob = {
    ...fixture.job,
    verifierConfig: {
      ...fixture.job.verifierConfig,
      requiredKeywords: ["zeta", "omega", "delta", "epsilon"],
      minimumMatches: 4
    }
  };

  const platformService = {
    resumeSession: (id) => stateStore.getSession(id),
    getJobDefinition: () => liveJob,
    ingestVerification: async (id, verdict) => {
      const current = await stateStore.getSession(id);
      const updated = transitionSession(current, verdict.outcome === "approved" ? "resolved" : "rejected", {
        reason: "verification_resolved"
      });
      return stateStore.upsertSession(updated);
    }
  };

  const service = new VerifierService(platformService, stateStore);
  // The mutable catalogue has drifted, but verification uses the claim-time
  // snapshot and therefore still applies the terms the worker accepted.
  const original = await service.verifySubmission({ sessionId });
  assert.equal(original.outcome, fixture.expected.outcome);

  // Now seed the persisted result with the fixture snapshot, simulating an earlier
  // verification captured before the live config drift.
  await stateStore.upsertVerificationResult(sessionId, {
    ...original,
    outcome: fixture.expected.outcome,
    reasonCode: fixture.expected.reasonCode,
    handler: fixture.handler,
    handlerVersion: fixture.handlerVersion,
    verifierConfigSnapshot: fixture.job.verifierConfig,
    verifierConfigHash: original.verifierConfigHash,
    verificationInput: original.verificationInput,
    evidenceSchemaRef: fixture.evidenceSchemaRef
  });
  // Force the stored snapshot to be the fixture's snapshot, which differs from live.
  const stored = await stateStore.getVerificationResult(sessionId);
  stored.verifierConfigSnapshot = fixture.job.verifierConfig;
  await stateStore.upsertVerificationResult(sessionId, stored);

  const replay = await service.replayVerification(sessionId);
  assert.equal(replay.replay, true);
  assert.equal(replay.outcome, fixture.expected.outcome);
  assert.deepEqual(replay.verifierConfigSnapshot, fixture.job.verifierConfig);
  assert.equal(replay.handler, fixture.handler);
  assert.equal(replay.handlerVersion, fixture.handlerVersion);
  assert.equal(replay.evidenceSchemaRef, fixture.evidenceSchemaRef);
});

test("replayVerification surfaces handler version drift instead of silently re-running", async () => {
  const sessionId = "deterministic-drift-001:0xbbb";
  const { fixture } = loadFixturesForHandler("deterministic")[0];
  const stateStore = new MemoryStateStore();

  await stateStore.upsertSession(
    transitionSession(
      withJobSnapshot(
      transitionSession(
        {
          sessionId,
          wallet: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          jobId: fixture.job.id,
          submission: normalizeSubmission(fixture.verificationInput.structured)
        },
        "claimed",
        { reason: "job_claimed" }
      ),
      fixture.job
      ),
      "submitted",
      { reason: "work_submitted" }
    )
  );

  const platformService = {
    resumeSession: (id) => stateStore.getSession(id),
    getJobDefinition: () => fixture.job
  };

  // Persist a verification result captured at a stale handler version. Replay
  // re-runs the live handler (v1) and must surface the version mismatch so a
  // future v2 doesn't silently overwrite the v1 reasoning of record.
  await stateStore.upsertVerificationResult(sessionId, {
    sessionId,
    outcome: fixture.expected.outcome,
    reasonCode: fixture.expected.reasonCode,
    handler: fixture.handler,
    handlerVersion: 99,
    verifierPolicyVersion: 99,
    verifierConfigSnapshot: fixture.job.verifierConfig,
    verifierConfigHash: "stale-hash-from-prior-snapshot",
    verificationInput: normalizeSubmission(fixture.verificationInput.structured),
    evidenceSchemaRef: fixture.evidenceSchemaRef
  });

  const service = new VerifierService(platformService, stateStore);
  const replay = await service.replayVerification(sessionId);

  assert.ok(replay.replayDrift, "expected replayDrift to be set when captured handler version differs from live");
  assert.deepEqual(replay.replayDrift.handlerVersion, { captured: 99, live: 1 });
  assert.deepEqual(replay.replayDrift.verifierPolicyVersion, { captured: 99, live: 1 });
  // Snapshot-hash drift exposes snapshot tampering; here it is forced by the stale stored hash.
  assert.equal(replay.replayDrift.verifierConfigHash.captured, "stale-hash-from-prior-snapshot");
});

test("replayVerification does not flag drift when captured handler version matches live", async () => {
  const sessionId = "deterministic-stable-001:0xccc";
  const { fixture } = loadFixturesForHandler("deterministic")[0];
  const stateStore = new MemoryStateStore();

  const submitted = transitionSession(
    transitionSession(
      {
        sessionId,
        wallet: "0xcccccccccccccccccccccccccccccccccccccccc",
        jobId: fixture.job.id,
        submission: normalizeSubmission(fixture.verificationInput.structured)
      },
      "claimed",
      { reason: "job_claimed" }
    ),
    "submitted",
    { reason: "work_submitted" }
  );
  await stateStore.upsertSession(withJobSnapshot(submitted, fixture.job));

  const platformService = {
    resumeSession: (id) => stateStore.getSession(id),
    getJobDefinition: () => fixture.job,
    ingestVerification: async (id, verdict) => {
      const current = await stateStore.getSession(id);
      const updated = transitionSession(current, verdict.outcome === "approved" ? "resolved" : "rejected", {
        reason: "verification_resolved"
      });
      return stateStore.upsertSession(updated);
    }
  };

  const service = new VerifierService(platformService, stateStore);
  await service.verifySubmission({ sessionId });
  const replay = await service.replayVerification(sessionId);

  assert.equal(replay.replayDrift, undefined);
  assert.equal(replay.handlerVersion, fixture.handlerVersion);
});

test("getResult returns the persisted verification result when one exists", async () => {
  const stateStore = new MemoryStateStore();
  const verdict = { status: "approved", outcome: "approved", score: 100 };
  await stateStore.upsertVerificationResult("sid:0xabc", verdict);

  const service = new VerifierService({}, stateStore);
  const result = await service.getResult("sid:0xabc");

  assert.deepEqual(result, verdict);
});

test("getResult reports 'verifying' with awaitingSince for a submitted session without a verdict", async () => {
  const stateStore = new MemoryStateStore();
  const claimed = transitionSession(
    { sessionId: "sid:0xdef", wallet: "0xdddddddddddddddddddddddddddddddddddddddd", jobId: "job-1" },
    "claimed",
    { reason: "job_claimed" }
  );
  const submitted = transitionSession(claimed, "submitted", { reason: "work_submitted" });
  await stateStore.upsertSession(submitted);

  const service = new VerifierService({}, stateStore);
  const result = await service.getResult("sid:0xdef");

  assert.equal(result.status, "verifying");
  assert.equal(result.sessionStatus, "submitted");
  assert.equal(result.awaitingSince, submitted.submittedAt);
  assert.ok(submitted.submittedAt, "submittedAt should be set by the transition");
});

test("getResult returns null (→ not_found) when the session does not exist", async () => {
  const stateStore = new MemoryStateStore();
  const service = new VerifierService({}, stateStore);

  const result = await service.getResult("sid:missing");

  assert.equal(result, null);
});

test("getResult does not report 'verifying' for a merely claimed (not-yet-submitted) session", async () => {
  const stateStore = new MemoryStateStore();
  const claimed = transitionSession(
    { sessionId: "sid:0x111", wallet: "0x1111111111111111111111111111111111111111", jobId: "job-2" },
    "claimed",
    { reason: "job_claimed" }
  );
  await stateStore.upsertSession(claimed);

  const service = new VerifierService({}, stateStore);
  const result = await service.getResult("sid:0x111");

  assert.equal(result, null);
});

test("listPendingVerifications returns only submitted, unverified sessions tagged with verifier mode", async () => {
  const benchmarkJob = { id: "job-a", verifierConfig: { handler: "benchmark" } };
  const sessions = [
    withJobSnapshot(
      { sessionId: "s-sub", jobId: "job-a", wallet: "0xworker1", status: "submitted", submittedAt: "2026-06-13T10:00:00.000Z" },
      benchmarkJob
    ),
    { sessionId: "s-claim", jobId: "job-b", wallet: "0xworker2", status: "claimed" },
    { sessionId: "s-done", jobId: "job-c", wallet: "0xworker3", status: "submitted", submittedAt: "t", verification: { status: "approved" } },
    { sessionId: "s-resolved", jobId: "job-d", wallet: "0xworker4", status: "resolved" }
  ];
  const platformService = {
    listRecentSessions: async () => sessions,
    getJobDefinition: (jobId) => ({ jobId, verifierConfig: { handler: jobId === "job-a" ? "benchmark" : "human_fallback" } })
  };
  const service = new VerifierService(platformService, new MemoryStateStore());

  const result = await service.listPendingVerifications({ limit: 10 });

  assert.equal(result.count, 1);
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0].sessionId, "s-sub");
  assert.equal(result.pending[0].wallet, "0xworker1");
  assert.equal(result.pending[0].verifierMode, "benchmark");
  assert.equal(result.pending[0].awaitingSince, "2026-06-13T10:00:00.000Z");
});

test("listPendingVerifications respects the limit and surfaces missing snapshots", async () => {
  const sessions = Array.from({ length: 5 }, (_, i) => ({
    sessionId: `s${i}`,
    jobId: "job",
    wallet: "0xw",
    status: "submitted",
    submittedAt: "2026-06-13T10:00:00.000Z"
  }));
  const platformService = {
    listRecentSessions: async () => sessions,
    getJobDefinition: () => {
      throw new Error("job not found");
    }
  };
  const service = new VerifierService(platformService, new MemoryStateStore());

  const result = await service.listPendingVerifications({ limit: 2 });

  assert.equal(result.count, 2);
  assert.equal(result.pending.length, 2);
  assert.equal(result.pending[0].verifierMode, null);
  assert.equal(result.pending[0].integrityFailure.code, "job_snapshot_missing");
});

test("verifySubmission surfaces the on-chain payout tx on the result and the session", async () => {
  const stateStore = new MemoryStateStore();
  const session = transitionSession({
    sessionId: "payout-check-001:0xabc",
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: "payout-check-001",
    submission: normalizeSubmission({
      release_id: "release-2026-06-13",
      checks_passed: ["api-health"],
      checks_failed: [],
      blockers: [],
      go_no_go: "go"
    })
  }, "claimed", { reason: "job_claimed" });
  const job = {
    id: "payout-check-001",
    rewardAsset: "USDC",
    rewardAmount: 1,
    claimTtlSeconds: 3600,
    poster: "0xdddddddddddddddddddddddddddddddddddddddd",
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierMode: "deterministic",
    verifierConfig: {
      version: 1,
      handler: "deterministic",
      expectedOutputs: ["release_id", "checks_passed", "go_no_go"],
      matchMode: "contains_all"
    }
  };
  const submitted = transitionSession(
    withJobSnapshot(session, job),
    "submitted",
    { reason: "work_submitted" }
  );
  await stateStore.upsertSession(submitted);

  const terminalWrites = [];
  const platformService = {
    resumeSession: (sessionId) => stateStore.getSession(sessionId),
    getJobDefinition: () => job,
    resolveReceiptSignerContext: async () => ({ posterAddress: job.poster }),
    ingestVerification: async (sessionId, verdict, { payoutTx } = {}) => {
      const current = await stateStore.getSession(sessionId);
      const updated = transitionSession({
        ...current,
        ...(payoutTx ? { payoutTx } : {})
      }, verdict.outcome === "approved" ? "resolved" : "rejected", {
        reason: "verification_resolved"
      });
      terminalWrites.push(updated);
      await stateStore.upsertSession(updated);
      await stateStore.upsertVerificationResult(sessionId, { ...verdict, session: updated });
      return updated;
    }
  };

  const settlement = {
    worker: submitted.wallet,
    treasuryAccount: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    asset: "0xcccccccccccccccccccccccccccccccccccccccc",
    assetSymbol: "USDC",
    workerAmount: 1,
    workerAmountRaw: "1000000",
    protocolFeeAmount: 0.025,
    protocolFeeAmountRaw: "25000",
    protocolFeeBps: 250
  };
  const payoutReceipt = {
    txHash: `0x${"55".repeat(32)}`,
    blockNumber: 4242,
    status: 1,
    settlement
  };
  const blockchainGateway = {
    isEnabled: () => true,
    getJob: async () => ({ state: 3, specHash: submitted.jobSnapshot.specHash }),
    resolveSinglePayout: async (_jobId, _approved, _reasonCode, _metadataURI, commitment) => {
      payoutReceipt.verifiedEvent = { reasoningHash: commitment, logIndex: 3 };
      return payoutReceipt;
    }
  };

  const service = new VerifierService(platformService, stateStore, blockchainGateway);
  const result = await service.verifySubmission({ sessionId: submitted.sessionId });

  assert.equal(result.outcome, "approved");
  // payout tx surfaced on the verification result (where the worker polls /verifier/result)...
  assert.deepEqual(result.payoutTx, payoutReceipt);
  assert.deepEqual(result.session.payoutTx, payoutReceipt);
  // ...and persisted on the session record (so /session shows it too).
  const stored = await stateStore.getSession(submitted.sessionId);
  assert.deepEqual(stored.payoutTx, payoutReceipt);
  assert.equal(terminalWrites.length, 1);
  assert.deepEqual(terminalWrites[0].payoutTx, payoutReceipt, "the first terminal write carries payoutTx");
  const verification = await stateStore.getVerificationResult(submitted.sessionId);
  assert.deepEqual(verification.settlement, settlement);
  assert.deepEqual(verification.payoutTx, payoutReceipt);
});

async function runBoundSettlementRoundTrip() {
  const stateStore = new MemoryStateStore();
  const poster = "0xdddddddddddddddddddddddddddddddddddddddd";
  const worker = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const job = {
    id: "receipt-binding-round-trip",
    rewardAsset: "USDC",
    rewardAmount: 1,
    claimTtlSeconds: 3600,
    poster,
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierMode: "deterministic",
    verifierConfig: {
      version: 1,
      handler: "deterministic",
      expectedOutputs: ["release_id", "checks_passed", "go_no_go"],
      matchMode: "contains_all"
    }
  };
  const claimed = transitionSession(withJobSnapshot({
    sessionId: `${job.id}:${worker}`,
    wallet: worker,
    jobId: job.id,
    submission: normalizeSubmission({
      release_id: "release-binding-v1",
      checks_passed: ["receipt-binding"],
      checks_failed: [],
      blockers: [],
      go_no_go: "go"
    }),
    gasRetention: { brokered: true, waived: false, retentionCapBps: 0 }
  }, job), "claimed", { reason: "job_claimed", timestamp: "2026-08-24T09:00:00.000Z" });
  const submitted = transitionSession(claimed, "submitted", {
    reason: "work_submitted",
    timestamp: "2026-08-24T09:05:00.000Z"
  });
  await stateStore.upsertSession(submitted);

  let submittedCommitment;
  const payoutTxHash = `0x${"77".repeat(32)}`;
  const gateway = {
    isEnabled: () => true,
    async getJob() {
      return { state: 3, specHash: submitted.jobSnapshot.specHash, poster };
    },
    async resolveSinglePayout(_jobId, _approved, _reasonCode, _metadataURI, commitment) {
      submittedCommitment = commitment;
      return {
        txHash: payoutTxHash,
        blockNumber: 501,
        status: 1,
        verifiedEvent: { reasoningHash: commitment, logIndex: 8 },
        settlement: {
          worker,
          treasuryAccount: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          asset: "0xcccccccccccccccccccccccccccccccccccccccc",
          assetSymbol: "USDC",
          workerAmount: 1,
          workerAmountRaw: "1000000",
          protocolFeeAmount: 0.05,
          protocolFeeAmountRaw: "50000",
          protocolFeeBps: 500
        }
      };
    }
  };
  const ingestion = new VerificationIngestionService(
    stateStore,
    undefined,
    undefined,
    { info() {}, warn() {} },
    { blockchainGateway: gateway }
  );
  const platformService = {
    resumeSession: (sessionId) => stateStore.getSession(sessionId),
    ingestVerification: (sessionId, verdict, options) => ingestion.ingest(sessionId, verdict, options),
    resolveReceiptSignerContext: (definition) => ingestion.resolveReceiptSignerContext(definition)
  };
  const service = new VerifierService(platformService, stateStore, gateway);
  const result = await service.verifySubmission({ sessionId: submitted.sessionId });
  const receipt = await stateStore.getWorkReceiptDocument(result.session.workReceiptId);
  return { receipt, submittedCommitment, payoutTxHash };
}

test("round trip: non-dispute settlement commitment equals finished stored receipt verdict core", async () => {
  const { receipt, submittedCommitment, payoutTxHash } = await runBoundSettlementRoundTrip();
  assert.ok(receipt, "the terminal write must persist its work receipt");
  assert.equal(computeVerdictCoreCommitment(receipt), submittedCommitment);
  assert.deepEqual(receipt.chainBinding, {
    committedVerdictHash: submittedCommitment,
    verifiedTxHash: payoutTxHash,
    logIndex: 8
  });
});

test("non-dispute settlement never sends ZERO_BYTES32", async () => {
  const { submittedCommitment } = await runBoundSettlementRoundTrip();
  assert.match(submittedCommitment, /^0x[a-f0-9]{64}$/u);
  assert.notEqual(submittedCommitment, ZERO_BYTES32);
});

function makeIdempotencyHarness(onChainState) {
  const stateStore = new MemoryStateStore();
  const job = {
    id: "idem-001",
    rewardAsset: "USDC",
    rewardAmount: 1,
    claimTtlSeconds: 3600,
    poster: "0xdddddddddddddddddddddddddddddddddddddddd",
    outputSchemaRef: "schema://jobs/release-readiness-output",
    verifierMode: "deterministic",
    verifierConfig: {
      version: 1,
      handler: "deterministic",
      expectedOutputs: ["release_id", "checks_passed", "go_no_go"],
      matchMode: "contains_all"
    }
  };
  const claimed = transitionSession(withJobSnapshot({
    sessionId: "idem-001:0xabc",
    wallet: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    jobId: "idem-001",
    submission: normalizeSubmission({
      release_id: "release-2026-06-15",
      checks_passed: ["api-health"],
      checks_failed: [],
      blockers: [],
      go_no_go: "go"
    })
  }, job), "claimed", { reason: "job_claimed" });
  const platformService = {
    resumeSession: (id) => stateStore.getSession(id),
    getJobDefinition: () => job,
    resolveReceiptSignerContext: async () => ({ posterAddress: job.poster }),
    ingestVerification: async (id, verdict, { payoutTx } = {}) => {
      const current = await stateStore.getSession(id);
      const updated = transitionSession({
        ...current,
        ...(payoutTx ? { payoutTx } : {})
      }, verdict.outcome === "approved" ? "resolved" : "rejected", {
        reason: "verification_resolved"
      });
      await stateStore.upsertSession(updated);
      await stateStore.upsertVerificationResult(id, { ...verdict, session: updated });
      return updated;
    }
  };
  const settlement = {
    worker: claimed.wallet,
    treasuryAccount: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    asset: "0xcccccccccccccccccccccccccccccccccccccccc",
    assetSymbol: "USDC",
    workerAmount: 1,
    workerAmountRaw: "1000000",
    protocolFeeAmount: 0,
    protocolFeeAmountRaw: "0",
    protocolFeeBps: 0
  };
  const payoutReceipt = {
    txHash: `0x${"66".repeat(32)}`,
    blockNumber: 1,
    status: 1,
    settlement
  };
  const calls = { settle: 0, recover: 0 };
  const blockchainGateway = {
    isEnabled: () => true,
    getJob: async () => ({ state: onChainState, specHash: claimed.jobSnapshot.specHash }),
    resolveSinglePayout: async (_jobId, _approved, _reasonCode, _metadataURI, commitment) => {
      calls.settle += 1;
      payoutReceipt.verifiedEvent = { reasoningHash: commitment, logIndex: 4 };
      return payoutReceipt;
    },
    recoverSinglePayoutReceipt: async (_jobId, { reasoningHash }) => {
      calls.recover += 1;
      payoutReceipt.verifiedEvent = { reasoningHash, logIndex: 4 };
      return payoutReceipt;
    }
  };
  return { stateStore, claimed, platformService, blockchainGateway, calls, payoutReceipt };
}

test("expectOutcome rejects a fresh mismatched verdict with 409 on both run routes without writes or gateway calls", async (t) => {
  for (const pathname of ["/verifier/run", "/admin/verifier/run"]) {
    for (const outcome of ["rejected", "platform_fault", "disputed", "inconclusive"]) {
      const h = makeIdempotencyHarness(3);
      const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
      await h.stateStore.upsertSession(submitted);
      const before = structuredClone(await h.stateStore.getSession(submitted.sessionId));
      const registry = new VerifierRegistry();
      let freshOutcome = "approved";
      const evaluate = t.mock.method(registry, "evaluate", async () => ({
        handler: "deterministic", handlerVersion: 1, outcome: freshOutcome,
        reasonCode: "FRESH_VERDICT", workerConsequence: "none"
      }));
      h.platformService.eventBus = { publish: t.mock.fn() };
      const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway, registry);
      const preview = await service.previewSubmission({ sessionId: submitted.sessionId });
      assert.equal(preview.outcome, "approved");
      freshOutcome = outcome;
      const sideEffects = [
        ...Object.keys(h.blockchainGateway).map((name) => t.mock.method(h.blockchainGateway, name)),
        ...["upsertSession", "upsertVerificationResult", "upsertMutationReceipt"].map((name) => t.mock.method(h.stateStore, name)),
        t.mock.method(h.platformService, "resumeSession"),
        t.mock.method(h.platformService, "ingestVerification"),
        t.mock.method(service, "prepareNonDisputeSettlement"),
        t.mock.method(service, "reconcileBrokeredSubmitDivergence"),
        t.mock.method(service.platformFaultRemediationService, "escalate"),
        h.platformService.eventBus.publish
      ];
      const respond = t.mock.fn();
      const route = createVerifierRoutes({ verifierService: service,
        authMiddleware: async () => ({ wallet: submitted.wallet }), enforceLimit: async () => {}, rateLimitConfig: {},
        readJsonBody: async () => ({ sessionId: submitted.sessionId, expectOutcome: "approved" }), respond });
      await assert.rejects(route({ request: { method: "POST" }, response: {}, pathname, url: new URL(pathname, "http://localhost") }), (error) => {
        assert.ok(error instanceof ConflictError);
        assert.equal(error.statusCode, 409);
        assert.equal(error.code, "verdict_outcome_mismatch");
        assert.deepEqual(error.details, { expected: "approved", actual: outcome });
        return true;
      });
      assert.equal(evaluate.mock.callCount(), 2, "settlement must freshly evaluate, not reuse the preview");
      assert.equal(respond.mock.callCount(), 0, "the route must not send a success response");
      for (const effect of sideEffects) assert.equal(effect.mock.callCount(), 0);
      assert.deepEqual(await h.stateStore.getSession(submitted.sessionId), before);
      assert.equal(await h.stateStore.getVerificationResult(submitted.sessionId), undefined);
      assert.equal(h.stateStore.claimLocks.size, 0, "a mismatch must release the settlement lock");
    }
  }
});

test("both run routes refuse unmerged GitHub approval before any writes, even without expectOutcome", async (t) => {
  for (const pathname of ["/verifier/run", "/admin/verifier/run"]) {
    for (const expectOutcome of [undefined, "approved"]) {
      for (const merged of [false, undefined]) {
      const h = makeIdempotencyHarness(3);
      const job = { ...h.claimed.jobSnapshot.definition, verifierMode: "github_pr",
        verifierConfig: { handler: "github_pr", version: 1 } };
      const submitted = { ...transitionSession(h.claimed, "submitted"), jobSnapshot: buildJobSnapshot(job) };
      await h.stateStore.upsertSession(submitted);
      const before = structuredClone(await h.stateStore.getSession(submitted.sessionId));
      const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
      t.mock.method(service.registry, "evaluate", async () => ({ handler: "github_pr", outcome: "approved",
        githubLookup: { status: "verified", state: "open", merged } }));
      const effects = [
        ...Object.keys(h.blockchainGateway).map((name) => t.mock.method(h.blockchainGateway, name)),
        ...["upsertSession", "upsertVerificationResult", "upsertMutationReceipt"].map((name) => t.mock.method(h.stateStore, name)),
        t.mock.method(h.platformService, "resumeSession"), t.mock.method(h.platformService, "ingestVerification")
      ];
      const route = createVerifierRoutes({ verifierService: service,
        authMiddleware: async () => ({ wallet: submitted.wallet }), enforceLimit: async () => {}, rateLimitConfig: {},
        readJsonBody: async () => ({ sessionId: submitted.sessionId, expectOutcome }), respond: () => assert.fail("must refuse") });
      await assert.rejects(route({ request: { method: "POST" }, response: {}, pathname, url: new URL(pathname, "http://localhost") }),
        (error) => error.statusCode === 409 && error.code === "merge_required");
      for (const effect of effects) assert.equal(effect.mock.callCount(), 0);
      assert.deepEqual(await h.stateStore.getSession(submitted.sessionId), before);
      assert.equal(await h.stateStore.getVerificationResult(submitted.sessionId), undefined);
      }
    }
  }
});

test("GitHub approval uses the live read, not a claimant's merged flag", async () => {
  const h = makeIdempotencyHarness(3);
  h.claimed.jobSnapshot = buildJobSnapshot({ ...h.claimed.jobSnapshot.definition, outputSchemaRef: undefined,
    lifecycle: { createdAt: "2026-10-06T00:00:00Z" },
    source: { type: "github_issue", repo: "example/project", issueNumber: 42 },
    verifierMode: "github_pr", verifierConfig: { handler: "github_pr", version: 1 } });
  h.claimed.submission = normalizeSubmission({ prUrl: "https://github.com/example/project/pull/77",
    merged: true, summary: "Closes #42", tests: "npm test passed", issueNumber: 42 });
  await h.stateStore.upsertSession(transitionSession(h.claimed, "submitted"));
  let reads = 0;
  const fetchImpl = liveGithubPrFetch({ merged: false });
  const registry = new VerifierRegistry({ githubToken: "github_pat_test", fetchImpl: (...args) => { reads++; return fetchImpl(...args); } });
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway, registry);
  const preview = await service.previewSubmission({ sessionId: h.claimed.sessionId });
  assert.equal(preview.outcome, "approved", JSON.stringify(preview));
  assert.equal(preview.githubLookup.merged, false);
  const previewReads = reads;
  await assert.rejects(service.verifySubmission({ sessionId: h.claimed.sessionId, expectOutcome: "approved" }), { code: "merge_required" });
  assert.ok(reads > previewReads, "settlement freshly reads upstream again");
  assert.equal(h.calls.settle, 0);
  assert.equal((await h.stateStore.getSession(h.claimed.sessionId)).status, "submitted");
});

test("GitHub preview adds merge advice without changing the approved verdict or handler blockers", async (t) => {
  const h = makeIdempotencyHarness(3);
  h.claimed.jobSnapshot = buildJobSnapshot({ ...h.claimed.jobSnapshot.definition, verifierConfig: { handler: "github_pr", version: 1 } });
  await h.stateStore.upsertSession(transitionSession(h.claimed, "submitted"));
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  const verdict = { handler: "github_pr", outcome: "approved", blockers: [], githubLookup: { status: "verified", state: "open", merged: false } };
  t.mock.method(service.registry, "evaluate", async () => verdict);
  const preview = await service.previewSubmission({ sessionId: h.claimed.sessionId });
  assert.equal(preview.outcome, "approved");
  assert.deepEqual(preview.blockers, ["upstream PR not merged"]);
  assert.deepEqual(verdict.blockers, []);
  assert.equal(h.calls.settle, 0);
});

test("closed-unmerged GitHub rejection with expectOutcome rejected remains allowed", async (t) => {
  const h = makeIdempotencyHarness(3);
  h.claimed.jobSnapshot = buildJobSnapshot({ ...h.claimed.jobSnapshot.definition, verifierConfig: { handler: "github_pr", version: 1 } });
  await h.stateStore.upsertSession(transitionSession(h.claimed, "submitted"));
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  t.mock.method(service.registry, "evaluate", async () => ({ handler: "github_pr", handlerVersion: 1, outcome: "rejected", reasonCode: "GITHUB_PR_CLOSED",
    githubLookup: { status: "verified", state: "closed", merged: false } }));
  await service.verifySubmission({ sessionId: h.claimed.sessionId, expectOutcome: "rejected" });
  assert.equal(h.calls.settle, 1);
  assert.equal((await h.stateStore.getSession(h.claimed.sessionId)).status, "rejected");
});

test("verified merged GitHub approval settles once through the guarded operator path", async (t) => {
  const h = makeIdempotencyHarness(3);
  const job = { ...h.claimed.jobSnapshot.definition, verifierMode: "github_pr", verifierConfig: { handler: "github_pr", version: 1 } };
  h.claimed.jobSnapshot = buildJobSnapshot(job);
  const submitted = transitionSession(h.claimed, "submitted");
  await h.stateStore.upsertSession(submitted);
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  t.mock.method(service.registry, "evaluate", async () => ({ handler: "github_pr", handlerVersion: 1,
    outcome: "approved", reasonCode: "GITHUB_PR_APPROVED", githubLookup: { status: "verified", state: "closed", merged: true } }));
  await service.verifySubmission({ sessionId: submitted.sessionId, expectOutcome: "approved" });
  assert.equal(h.calls.settle, 1);
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "resolved");
});

test("matching expectOutcome still settles and persists through both run routes", async (t) => {
  for (const pathname of ["/verifier/run", "/admin/verifier/run"]) {
    const h = makeIdempotencyHarness(3);
    const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
    await h.stateStore.upsertSession(submitted);
    const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
    const evaluate = t.mock.method(service.registry, "evaluate");
    const replies = [];
    const route = createVerifierRoutes({ verifierService: service,
      authMiddleware: async () => ({ wallet: submitted.wallet }), enforceLimit: async () => {}, rateLimitConfig: {},
      readJsonBody: async () => ({ sessionId: submitted.sessionId, expectOutcome: "approved" }),
      respond: (_response, status, result) => replies.push({ status, result }) });
    await route({ request: { method: "POST" }, response: {}, pathname, url: new URL(pathname, "http://localhost") });
    assert.equal(evaluate.mock.callCount(), 1);
    assert.equal(replies[0].status, 200);
    assert.equal(replies[0].result.outcome, "approved");
    assert.equal(h.calls.settle, 1);
    assert.equal(h.calls.recover, 0);
    assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "resolved");
    assert.equal((await h.stateStore.getVerificationResult(submitted.sessionId)).outcome, "approved");
  }
});

test("matching expectOutcome does not bypass the on-chain snapshot integrity check", async () => {
  const h = makeIdempotencyHarness(3);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  h.blockchainGateway.getJob = async () => ({ state: 3, specHash: `0x${"f".repeat(64)}` });
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  await assert.rejects(service.verifySubmission({ sessionId: submitted.sessionId, expectOutcome: "approved" }),
    (error) => error.code === "job_snapshot_on_chain_spec_hash_mismatch");
  assert.equal(h.calls.settle, 0);
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "submitted");
  assert.equal(await h.stateStore.getVerificationResult(submitted.sessionId), undefined);
});

test("verifySubmission captures progression before the chain settlement boundary", async () => {
  const h = makeIdempotencyHarness(3);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  const before = {
    tier: "starter",
    badges: [],
    effectiveCaps: {},
    justChanged: null,
    raises: [],
    creditInterest: { eligible: false, registered: false }
  };
  h.platformService.getWorkerProgressionSafely = async () => {
    assert.equal(h.calls.settle, 0, "progression snapshot must precede resolveSinglePayout");
    return before;
  };
  const ingest = h.platformService.ingestVerification;
  h.platformService.ingestVerification = async (sessionId, verdict, options) => {
    assert.equal(h.calls.settle, 1, "terminal persistence follows the chain settlement");
    assert.deepEqual(options.previousProgression, before);
    return ingest(sessionId, verdict, options);
  };

  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  await service.verifySubmission({ sessionId: submitted.sessionId });
});

test("verifySubmission is idempotent: skips re-settling an already-resolved (Closed) on-chain job and still converges the session", async () => {
  const h = makeIdempotencyHarness(6); // EscrowCore JobState.Closed — a prior attempt already settled
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);

  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  const result = await service.verifySubmission({ sessionId: submitted.sessionId });

  assert.equal(h.calls.settle, 0, "must NOT re-settle a job the chain already resolved (would revert InvalidState)");
  assert.equal(h.calls.recover, 1, "must reconstruct the mined receipt before the terminal write");
  assert.equal(result.outcome, "approved");
  const stored = await h.stateStore.getSession(submitted.sessionId);
  assert.equal(stored.status, "resolved", "session converges to resolved despite the earlier persistence failure");
  assert.deepEqual(stored.payoutTx, h.payoutReceipt);
});

test("stuck non-waived settlement resolves on its next tick when receipt search spans the null EVM zone", async () => {
  const h = makeIdempotencyHarness(6);
  const submitted = {
    ...transitionSession(h.claimed, "submitted", { reason: "work_submitted" }),
    submittedAt: new Date(100_000).toISOString()
  };
  await h.stateStore.upsertSession(submitted);

  const searchGateway = new BlockchainGateway({ enabled: false, chainEvmFloorBlock: 50 });
  const probes = [];
  searchGateway.provider = {
    async getBlock(blockNumber) {
      probes.push(blockNumber);
      return blockNumber < 90 ? null : { number: blockNumber, timestamp: blockNumber };
    }
  };
  h.blockchainGateway.recoverSinglePayoutReceipt = async (_jobId, { reasoningHash }) => {
    h.calls.recover += 1;
    const submittedBlock = await searchGateway.findBlockAtOrAfterTimestamp(submitted.submittedAt, 200);
    assert.equal(submittedBlock, 100);
    h.payoutReceipt.verifiedEvent = { reasoningHash, logIndex: 4 };
    return h.payoutReceipt;
  };

  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  const result = await service.verifySubmission({ sessionId: submitted.sessionId });

  assert.equal(h.calls.settle, 0, "the already-closed payout must not be submitted again");
  assert.equal(h.calls.recover, 1);
  assert.ok(probes.some((blockNumber) => blockNumber < 90), "the regression must exercise the null EVM zone");
  assert.equal(result.outcome, "approved");
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "resolved");
});

test("(a) non-Submitted chain state parks terminal with zero resolve attempts by name", async () => {
  const h = makeIdempotencyHarness(2); // EscrowCore JobState.Claimed
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  const events = [];
  const logs = [];
  const service = new VerifierService(
    h.platformService,
    h.stateStore,
    h.blockchainGateway,
    undefined,
    {
      eventBus: { publish(event) { events.push(event); } },
      logger: { warn(fields, message) { logs.push({ fields, message }); } }
    }
  );

  const result = await service.verifySubmission({ sessionId: submitted.sessionId });

  assert.equal(h.calls.settle, 0, "resolveSinglePayout must not run outside Submitted");
  assert.equal(h.calls.recover, 0);
  assert.equal(result.outcome, "chain_state_diverged");
  assert.equal(result.session.status, "chain_state_diverged");
  assert.deepEqual(result.chainStateDivergence, {
    reason: "chain_state_diverged",
    expectedState: 3,
    expectedStateLabel: "submitted",
    observedState: 2,
    observedStateLabel: "claimed",
    stage: "pre_resolve",
    observedAt: result.chainStateDivergence.observedAt
  });
  assert.equal(events.length, 1, "parking emits exactly one observer row");
  assert.equal(events[0].topic, "verifier.chain_state_diverged");
  assert.equal(logs.filter((entry) => entry.message === "verifier.chain_state_diverged").length, 1);
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "chain_state_diverged");
});

test("(b) InvalidState revert is ABI-classified and parked terminal without retry", async () => {
  const h = makeIdempotencyHarness(3);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  let chainState = 3;
  h.blockchainGateway.getJob = async () => ({
    state: chainState,
    specHash: h.claimed.jobSnapshot.specHash
  });
  h.blockchainGateway.resolveSinglePayout = async () => {
    h.calls.settle += 1;
    chainState = 2;
    const error = new Error("execution reverted (unknown custom error)");
    error.code = "CALL_EXCEPTION";
    error.data = "0xbaf3f0f7";
    throw error;
  };
  const service = new VerifierService(
    h.platformService,
    h.stateStore,
    h.blockchainGateway,
    undefined,
    { logger: { warn() {} } }
  );

  const result = await service.verifySubmission({ sessionId: submitted.sessionId });
  await assert.rejects(
    service.verifySubmission({ sessionId: submitted.sessionId }),
    (error) => error.code === "invalid_session_transition"
  );

  assert.equal(h.calls.settle, 1, "the InvalidState transaction is never retried");
  assert.equal(result.outcome, "chain_state_diverged");
  assert.equal(result.chainStateDivergence.stage, "resolve_invalid_state");
  assert.equal(result.chainStateDivergence.observedState, 2);
  assert.equal(result.chainStateDivergence.observedStateLabel, "claimed");
  assert.equal(result.chainStateDivergence.customError, "InvalidState");
  assert.equal(result.chainStateDivergence.selector, "0xbaf3f0f7");
});

test("mutation drill: the non-Submitted pre-resolve guard has one source anchor", () => {
  const source = readFileSync(new URL("./verifier-service.js", import.meta.url), "utf8");
  const anchor = "else if (observedState !== ESCROW_JOB_STATE_SUBMITTED) {";
  assert.equal(source.split(anchor).length - 1, 1, "reconcile-pre-read anchorOccurrences=1");
});

test("verifySubmission refuses an already-settled retry when chain evidence cannot be reconstructed", async () => {
  const h = makeIdempotencyHarness(6);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  h.blockchainGateway.recoverSinglePayoutReceipt = async () => {
    throw new Error("terminal receipt unavailable");
  };
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);

  await assert.rejects(
    () => service.verifySubmission({ sessionId: submitted.sessionId }),
    /terminal receipt unavailable/u
  );
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "submitted");
  assert.equal(await h.stateStore.getVerificationResult(submitted.sessionId), undefined);
});

test("verifySubmission reconstructs after chain settlement outlives a failed first terminal write", async () => {
  const h = makeIdempotencyHarness(3);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  let chainState = 3;
  let firstCommitment;
  h.blockchainGateway.getJob = async () => ({
    state: chainState,
    specHash: h.claimed.jobSnapshot.specHash
  });
  h.blockchainGateway.resolveSinglePayout = async (_jobId, _approved, _reasonCode, _metadataURI, commitment) => {
    h.calls.settle += 1;
    chainState = 6;
    firstCommitment = commitment;
    h.payoutReceipt.verifiedEvent = { reasoningHash: commitment, logIndex: 4 };
    return h.payoutReceipt;
  };
  const originalUpsert = h.stateStore.upsertSession.bind(h.stateStore);
  let failFirstTerminalWrite = true;
  h.stateStore.upsertSession = async (session) => {
    if (session.status === "resolved" && failFirstTerminalWrite) {
      failFirstTerminalWrite = false;
      throw new Error("simulated terminal session write failure");
    }
    return originalUpsert(session);
  };
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);

  await assert.rejects(
    () => service.verifySubmission({ sessionId: submitted.sessionId }),
    /simulated terminal session write failure/u
  );
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "submitted");
  assert.equal(await h.stateStore.getVerificationResult(submitted.sessionId), undefined);
  assert.equal(
    (await h.stateStore.getSession(submitted.sessionId)).receiptCommitment.commitment,
    firstCommitment,
    "the pre-settlement verdict core survives a failed terminal write"
  );
  service.buildPersistedVerdict = () => {
    throw new Error("a receipt-lost retry must reuse the pinned verdict core");
  };

  const recovered = await service.verifySubmission({ sessionId: submitted.sessionId });
  assert.equal(h.calls.settle, 1, "the retry must not submit a second settlement transaction");
  assert.equal(h.calls.recover, 1, "the retry reconstructs the first transaction's receipt");
  assert.equal(recovered.outcome, "approved");
  assert.deepEqual((await h.stateStore.getSession(submitted.sessionId)).payoutTx, h.payoutReceipt);
});

test("verifySubmission still settles when the on-chain job is genuinely unsettled (Submitted)", async () => {
  const h = makeIdempotencyHarness(3); // EscrowCore JobState.Submitted — not yet settled
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);

  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  const result = await service.verifySubmission({ sessionId: submitted.sessionId });

  assert.equal(h.calls.settle, 1, "an unsettled job must still be settled exactly once");
  assert.equal(h.calls.recover, 0);
  assert.equal(result.outcome, "approved");
  assert.deepEqual(result.payoutTx, h.payoutReceipt);
});

test("an expired credit authorization pauses collection after settlement is persisted", async () => {
  const h = makeIdempotencyHarness(3);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);

  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  service.setCreditBookKeeper({
    async afterSettlement({ session, payoutTx }) {
      assert.equal(session.status, "resolved", "collection runs only after the terminal write");
      assert.deepEqual(session.payoutTx, payoutTx, "the persisted payout receipt precedes collection");
      return {
        status: "paused",
        reason: "authorization_expired",
        settlementUnaffected: true
      };
    }
  });

  const result = await service.verifySubmission({ sessionId: submitted.sessionId });

  assert.equal(result.outcome, "approved");
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "resolved");
  assert.deepEqual(result.creditSweep, {
    status: "paused",
    reason: "authorization_expired",
    settlementUnaffected: true
  });
});

test("ingestBrokeredDecision sends poster approval through canonical verification persistence", async () => {
  const h = makeIdempotencyHarness(6);
  const submitted = transitionSession(h.claimed, "submitted", { reason: "work_submitted" });
  await h.stateStore.upsertSession(submitted);
  const previousProgression = {
    tier: "starter",
    badges: [],
    effectiveCaps: {},
    justChanged: null,
    raises: [],
    creditInterest: { eligible: false, registered: false }
  };
  const nextProgression = {
    ...previousProgression,
    justChanged: { field: "creditInterest.eligible", from: false, to: true },
    creditInterest: { eligible: true, registered: false }
  };
  const ingest = h.platformService.ingestVerification;
  h.platformService.ingestVerification = async (sessionId, verdict, options) => {
    assert.deepEqual(options.previousProgression, previousProgression);
    const settled = await ingest(sessionId, verdict, options);
    return h.stateStore.upsertSession({ ...settled, progression: nextProgression });
  };
  const service = new VerifierService(h.platformService, h.stateStore, h.blockchainGateway);
  const payoutTx = {
    txHash: "0xposterreview",
    blockNumber: 55,
    status: 1,
    settlement: {
      worker: submitted.wallet,
      workerAmountRaw: "1000000",
      protocolFeeAmountRaw: "50000"
    }
  };

  const result = await service.ingestBrokeredDecision({
    sessionId: submitted.sessionId,
    outcome: "approved",
    reasonCode: "POSTER_APPROVED",
    metadataURI: "urn:averray:poster-review:0xabc",
    reasoningHash: `0x${"a".repeat(64)}`,
    payoutTx,
    previousProgression,
    details: { authority: "external_poster_review" }
  });

  assert.equal(result.handler, "poster_review");
  assert.equal(result.outcome, "approved");
  assert.equal(result.reasonCode, "POSTER_APPROVED");
  assert.deepEqual(result.payoutTx, payoutTx);
  assert.deepEqual(result.settlement, payoutTx.settlement);
  assert.deepEqual(result.progression, result.session.progression);
  assert.deepEqual(result.progression, nextProgression);
  assert.equal((await h.stateStore.getSession(submitted.sessionId)).status, "resolved");
});

const rejectionPath = "/admin/verifier/reject-upstream-gone";
const adminWallet = "0x1111111111111111111111111111111111111111";
const rejectionReason = "The submitted pull request is no longer available.";

async function goneFixture(t, { status = "submitted", mode = "github_pr", runs = 3, runId = "current",
  http = 404, access = 200, chain = 3 } = {}) {
  const h = makeIdempotencyHarness(chain);
  const { stateStore: store, blockchainGateway: gateway, platformService: platform } = h;
  const job = { ...h.claimed.jobSnapshot.definition, outputSchemaRef: undefined,
    source: { type: "github_issue", repo: "example/project", issueNumber: 42 },
    verifierMode: mode, verifierConfig: { version: 1, handler: mode } };
  const { sessionId } = h.claimed;
  h.claimed.jobSnapshot = buildJobSnapshot(job);
  await store.upsertSession({ ...transitionSession(h.claimed, "submitted"), status,
    submission: normalizeSubmission({ prUrl: "https://github.com/example/project/pull/77", merged: true }) });
  await store.upsertMutationReceipt("github_pr_review_observation", sessionId, {
    upstreamState: "closed", merged: false,
    missingUpstream: { runs, runId, endpoint: "/repos/example/project/pulls/77", status: 404 }
  });
  await store.upsertMutationReceipt("github_pr_review_runs", "recent", { runs: [{ runId: "current", counts: {} }] });
  const log = t.mock.fn();
  const ingestion = new VerificationIngestionService(store, undefined, undefined,
    createLogger({ sink: (_level, record) => log(record) }));
  platform.ingestVerification = ingestion.ingest.bind(ingestion);
  platform.listRecentSessions = () => store.listRecentSessions(10);
  gateway.openDispute = t.mock.fn();
  delete h.payoutReceipt.settlement;
  const service = new VerifierService(platform, store, gateway);
  const reads = [];
  const review = new GithubPrReviewService({ stateStore: store, verifierService: service, githubToken: "fixture", logger: {},
    fetchImpl: async (url, options) => {
      reads.push([url, options.headers.authorization]);
      if (url.endsWith("/user")) return Response.json({ id: 100 }, { status: access });
      if (http === "network") throw new Error("github_api_404");
      return new Response(null, { status: http });
    } });
  service.githubPrReview = review;
  const verify = t.mock.method(service, "verifySubmission");
  const effects = [
    ...["getJob", "isEnabled", "resolveSinglePayout", "recoverSinglePayoutReceipt"].map((key) => t.mock.method(gateway, key)),
    gateway.openDispute, log,
    ...["upsertSession", "upsertVerificationResult", "upsertMutationReceipt", "putRunReceiptDocument",
      "putWorkReceiptDocument", "acquireClaimLock"].map((key) => t.mock.method(store, key))
  ];
  async function post(overrides = {}) {
    const response = {};
    const route = createVerifierRoutes({ verifierService: service,
      authMiddleware: async (_request, _url, options) => {
        assert.equal(options.requireRole, "admin");
        return { wallet: adminWallet };
      },
      enforceLimit: async (bucket, wallet) => {
        assert.equal(bucket, "verifier_run");
        assert.equal(wallet, adminWallet);
      }, rateLimitConfig: {},
      readJsonBody: async () => ({ sessionId, reason: rejectionReason, ...overrides }),
      respond: (res, code, body) => { assert.equal(code, 200); res.body = body; }
    });
    assert.ok(await route({ request: { method: "POST" }, response, pathname: rejectionPath,
      url: new URL(rejectionPath, "http://localhost") }));
    return response.body;
  }
  return { ...h, post, service, review, gateway, store, sessionId, reads, verify, log,
    noEffects: () => assert.deepEqual(effects.map((fn) => fn.mock.callCount()), effects.map(() => 0)) };
}

test("reject-upstream-gone validates reason, session and closed request shape before reads", async (t) => {
  const f = await goneFixture(t);
  for (const payload of [{ reason: undefined }, { reason: "" }, { reason: "  " }, { reason: 1 },
    { reason: "x".repeat(501) }, { sessionId: "" }, { preview: "true" }, { amount: 1 },
    { adminWallet: "spoof" }, { outcome: "approved" }, { expectOutcome: "approved" }, { evidence: {} }]) {
    await assert.rejects(f.post(payload), { statusCode: 400, code: "invalid_request" });
  }
  await assert.rejects(f.post({ sessionId: "missing" }), { statusCode: 409, code: "session_not_found" });
  assert.deepEqual(f.reads, []);
  f.noEffects();
});

test("reject-upstream-gone refuses ineligible sessions and unproven or stale observations", async (t) => {
  for (const [config, code] of [
    [{ status: "disputed" }, "session_not_submitted"], [{ status: "rejected" }, "session_not_submitted"],
    [{ mode: "deterministic" }, "not_github_pr"], [{ runs: 2 }, "upstream_not_gone"],
    [{ runId: "prior" }, "upstream_not_gone"]
  ]) {
    const f = await goneFixture(t, config);
    for (const preview of [true, false]) await assert.rejects(f.post({ preview }), { statusCode: 409, code });
    assert.deepEqual(f.reads, []);
    f.noEffects();
  }
});

test("reject-upstream-gone requires a fresh PR HTTP miss and same-call authenticated proof", async (t) => {
  for (const [http, access] of [[200], [401], [403], [429], [500], [502], ["network"], [404, 401], [410, 403]]) {
    const f = await goneFixture(t, { http, access });
    f.review.githubUpstream = { ok: true, lastSuccessAt: new Date().toISOString() };
    for (const preview of [true, false]) {
      await assert.rejects(f.post({ preview }), { statusCode: 409, code: http === 200 ? "upstream_present" : "upstream_unavailable" });
    }
    assert.equal(f.reads.filter(([url]) => url.endsWith("/pulls/77")).length, 2);
    f.noEffects();
  }
});

test("reject-upstream-gone preview checks both endpoints with zero writes, locks or gateway calls", async (t) => {
  const f = await goneFixture(t);
  const result = await f.post({ preview: true, reason: "x".repeat(500) });
  assert.equal(result.preview, true);
  assert.equal(result.outcome, "rejected");
  assert.equal(result.reasonCode, "GITHUB_PR_UPSTREAM_GONE");
  assert.equal(result.detail, "x".repeat(500));
  assert.deepEqual(f.reads, [["https://api.github.com/repos/example/project/pulls/77", "Bearer fixture"],
    ["https://api.github.com/user", "Bearer fixture"]]);
  assert.equal(f.verify.mock.callCount(), 0);
  f.noEffects();
});

test("reject-upstream-gone rechecks the poll head after GitHub and the submission under lock", async (t) => {
  const f = await goneFixture(t);
  const advance = MemoryStateStore.prototype.upsertMutationReceipt;
  f.review.probeAccess = async () => {
    await advance.call(f.store, "github_pr_review_runs", "recent", { runs: [{ runId: "next" }] });
    return true;
  };
  await assert.rejects(f.post({ preview: true }), { statusCode: 409, code: "upstream_not_gone" });
  f.noEffects();
  const g = await goneFixture(t);
  g.review.probeAccess = async () => {
    const session = await g.store.getSession(g.sessionId);
    await g.store.upsertSession({ ...session, submission: normalizeSubmission({ prUrl: "https://github.com/example/project/pull/9" }) });
    return true;
  };
  await assert.rejects(g.post(), { statusCode: 409, code: "submission_changed" });
  assert.equal(g.gateway.getJob.mock.callCount(), 0);
});

test("reject-upstream-gone uses guarded rejection, real ingestion, receipts and one operator audit", async (t) => {
  for (const http of [404, 410]) {
    const f = await goneFixture(t, { http });
    assert.equal((await f.review.getStatus()).upstreamGone.length, 1);
    let result;
    await assert.doesNotReject(async () => { result = await f.post(); }, `HTTP ${http} should permit rejection`);
    assert.equal(f.verify.mock.callCount(), 1);
    assert.deepEqual(f.verify.mock.calls[0].arguments[0], { sessionId: f.sessionId, expectOutcome: "rejected" });
    assert.equal(result.outcome, "rejected");
    assert.equal(result.session.status, "rejected");
    assert.equal(f.gateway.resolveSinglePayout.mock.callCount(), 1);
    assert.deepEqual(f.gateway.resolveSinglePayout.mock.calls[0].arguments.slice(0, 3),
      [f.claimed.jobId, false, "GITHUB_PR_UPSTREAM_GONE"]);
    assert.equal(f.gateway.openDispute.mock.callCount(), 0);
    assert.equal(f.calls.recover, 0);
    assert.ok(await f.store.getRunReceiptDocument(f.sessionId));
    assert.ok(await f.store.getWorkReceiptDocumentBySession(f.sessionId));
    assert.equal((await f.store.getVerificationResult(f.sessionId)).detail, rejectionReason);
    assert.equal(f.log.mock.callCount(), 1);
    const { event: action, adminWallet: actor, sessionId, jobId, reasonCode, reason, outcome } = f.log.mock.calls[0].arguments[0];
    assert.deepEqual({ event: action, adminWallet: actor, sessionId, jobId, reasonCode, reason, outcome },
      { event: "verification.reject_upstream_gone", adminWallet, sessionId: f.sessionId, jobId: f.claimed.jobId,
        reasonCode: "GITHUB_PR_UPSTREAM_GONE", reason: rejectionReason, outcome: "rejected" });
    const events = await listAuditEvents({ service: f.platformService, listPolicies: () => [] });
    const event = events.find((entry) => entry.action === "verification.reject_upstream_gone");
    assert.ok(event, "missing rejection in operator activity feed");
    assert.equal(event.target, f.sessionId);
    assert.match(event.summary, /GITHUB_PR_UPSTREAM_GONE/u);
    await f.review.runOnce();
    const status = await f.review.getStatus();
    assert.deepEqual(status.upstreamGone, []);
    assert.equal(status.overdueReview, 0);
    assert.equal(status.githubPrCount, 0);
    await assert.rejects(f.post(), { statusCode: 409, code: "session_not_submitted" });
    assert.equal(f.calls.settle, 1);
  }
});

test("reject-upstream-gone recovers the original receipt from Rejected without rebroadcast", async (t) => {
  const f = await goneFixture(t, { chain: 4 });
  const result = await f.post();
  assert.equal(f.calls.settle, 0);
  assert.equal(f.calls.recover, 1);
  assert.equal(f.gateway.openDispute.mock.callCount(), 0);
  assert.equal(f.gateway.recoverSinglePayoutReceipt.mock.calls[0].arguments[1].outcome, "rejected");
  assert.equal(result.session.status, "rejected");
  assert.equal(result.session.payoutTx.txHash, f.payoutReceipt.txHash);
  assert.ok(await f.store.getRunReceiptDocument(f.sessionId));
});

test("reject-upstream-gone retries the committed reason and hash after a post-chain ingestion failure", async (t) => {
  const f = await goneFixture(t);
  t.mock.method(f.platformService, "ingestVerification", async () => { throw new Error("store offline"); }, { times: 1 });
  await assert.rejects(f.post(), /store offline/u);
  const commitment = f.gateway.resolveSinglePayout.mock.calls[0].arguments[4];
  const submitted = await f.store.getSession(f.sessionId);
  assert.equal(submitted.status, "submitted");
  assert.equal(submitted.receiptCommitment.commitment, commitment);
  assert.equal(f.log.mock.callCount(), 0);
  f.gateway.getJob.mock.mockImplementation(async () => ({ state: 4, specHash: submitted.jobSnapshot.specHash }));
  await assert.rejects(f.post({ reason: "Changed after settlement" }), { statusCode: 409, code: "rejection_reason_mismatch" });
  const retry = await f.post();
  assert.equal(f.calls.settle, 1);
  assert.equal(f.calls.recover, 1);
  assert.equal(f.gateway.recoverSinglePayoutReceipt.mock.calls[0].arguments[1].reasoningHash, commitment);
  assert.equal(retry.session.status, "rejected");
  assert.equal(retry.detail, rejectionReason);
  assert.equal(f.log.mock.callCount(), 1);
});

test("reject-upstream-gone refuses absent history and a newer in-memory poll even if the persisted row matches", async (t) => {
  const f = await goneFixture(t);
  f.review.lastRun = { runId: "newer" };
  await assert.rejects(f.post(), { statusCode: 409, code: "upstream_not_gone" });
  f.review.lastRun = undefined;
  await MemoryStateStore.prototype.upsertMutationReceipt.call(f.store, "github_pr_review_runs", "recent", { runs: [] });
  await assert.rejects(f.post(), { statusCode: 409, code: "upstream_not_gone" });
  assert.deepEqual(f.reads, []);
  f.noEffects();
});
