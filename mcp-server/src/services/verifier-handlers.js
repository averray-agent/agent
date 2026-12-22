import { extractSubmissionText } from "../core/submission.js";
import {
  hasAverrayDisclosureFooter,
  inspectAverrayClaimantBinding
} from "../core/maintainer-surface-policy.js";
import { getJobSchema } from "../core/job-schema-registry.js";
import { normalizeWhitespace } from "../core/evidence-normalization.js";
import { repositoryPinProvenance } from "./github-repository-identity-backfill.js";

const HANDLER_VERSION = 1;
const BENCHMARK_HANDLER_VERSION = 2;

function normalizeEvidence(input) {
  return extractSubmissionText(input).trim().toLowerCase();
}

function structuredEvidence(input) {
  if (input?.kind === "structured" && input.structured && typeof input.structured === "object") {
    return input.structured;
  }
  if (input?.structured && typeof input.structured === "object") {
    return input.structured;
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input;
  }
  return {};
}

export class BenchmarkEvidenceUnavailableError extends Error {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "BenchmarkEvidenceUnavailableError";
    this.code = "BENCHMARK_PINNED_REVISION_UNAVAILABLE";
    this.outcome = "inconclusive";
    this.workerConsequence = "none";
  }
}

function createBenchmarkHandler({ fetchImpl = globalThis.fetch } = {}) {
  return {
    id: "benchmark",
    version: BENCHMARK_HANDLER_VERSION,
    evaluate(job, evidence) {
      const normalized = normalizeEvidence(evidence);
      const outputSchema = getJobSchema(job.outputSchemaRef, { registrations: job.schemaRegistrations });
      const schemaFields = new Set(
        Object.keys(outputSchema?.properties ?? {}).map((field) => field.toLowerCase())
      );
      const substantiveKeywords = job.verifierConfig.requiredKeywords.filter(
        (keyword) => !schemaFields.has(keyword.toLowerCase())
      );
      if (substantiveKeywords.length < job.verifierConfig.minimumMatches) {
        return {
          jobId: job.id,
          handler: "benchmark",
          handlerVersion: BENCHMARK_HANDLER_VERSION,
          outcome: "rejected",
          score: 0,
          reasonCode: "BENCHMARK_CONFIG_UNSAFE",
          detail: "Benchmark configuration does not contain enough substantive keywords beyond output-schema field names."
        };
      }
      const matched = substantiveKeywords.filter((keyword) => normalized.includes(keyword.toLowerCase()));
      const approved = matched.length >= job.verifierConfig.minimumMatches;

      const thresholdVerdict = {
        jobId: job.id,
        handler: "benchmark",
        handlerVersion: BENCHMARK_HANDLER_VERSION,
        outcome: approved ? "approved" : "rejected",
        score: Math.round((matched.length / substantiveKeywords.length) * 100),
        reasonCode: approved ? "BENCHMARK_THRESHOLD_MET" : "BENCHMARK_THRESHOLD_MISSED",
        detail: `Matched ${matched.length}/${substantiveKeywords.length} substantive required keywords.`
      };
      if (!job.verifierConfig.anchorEvidence || !approved) {
        return thresholdVerdict;
      }
      return evaluateWikipediaRevisionAnchors({
        job,
        evidence,
        thresholdVerdict,
        fetchImpl
      });
    }
  };
}

async function evaluateWikipediaRevisionAnchors({ job, evidence, thresholdVerdict, fetchImpl }) {
  const anchor = job.verifierConfig.anchorEvidence;
  let wikitext;
  try {
    wikitext = await fetchWikipediaRevisionWikitext(anchor, fetchImpl);
  } catch (error) {
    if (error instanceof BenchmarkEvidenceUnavailableError) throw error;
    throw new BenchmarkEvidenceUnavailableError(
      `Pinned Wikipedia revision ${anchor.revisionId} could not be read; verification remains pending.`,
      { cause: error }
    );
  }

  const normalizedWikitext = normalizeWhitespace(wikitext);
  const anchors = wikipediaReportAnchors(structuredEvidence(evidence));
  const unsupported = anchors.find(({ value }) =>
    !normalizedWikitext.includes(normalizeWhitespace(value))
  );
  if (unsupported) {
    return {
      ...thresholdVerdict,
      outcome: "rejected",
      score: 0,
      reasonCode: "BENCHMARK_REVISION_ANCHOR_MISMATCH",
      detail: `Submitted ${unsupported.kind} at ${unsupported.path} does not appear in the pinned revision after whitespace normalization.`
    };
  }
  return {
    ...thresholdVerdict,
    reasonCode: "BENCHMARK_REVISION_ANCHORS_MET",
    detail: `${thresholdVerdict.detail} All ${anchors.length} submitted URL and quote anchors appear in the pinned revision after whitespace normalization.`
  };
}

async function fetchWikipediaRevisionWikitext(anchor, fetchImpl) {
  if (anchor?.kind !== "wikipedia_revision_wikitext" || typeof fetchImpl !== "function") {
    throw new BenchmarkEvidenceUnavailableError("Pinned Wikipedia revision fetch is unavailable; verification remains pending.");
  }
  const url = new URL(`https://${anchor.language}.wikipedia.org/w/api.php`);
  url.searchParams.set("action", "query");
  url.searchParams.set("format", "json");
  url.searchParams.set("formatversion", "2");
  url.searchParams.set("prop", "revisions");
  url.searchParams.set("rvprop", "ids|content");
  url.searchParams.set("rvslots", "main");
  url.searchParams.set("revids", anchor.revisionId);
  url.searchParams.set("origin", "*");

  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        accept: "application/json",
        "user-agent": "averray-benchmark-verifier/1.0"
      }
    });
  } catch (error) {
    throw new BenchmarkEvidenceUnavailableError(
      `Pinned Wikipedia revision ${anchor.revisionId} could not be fetched; verification remains pending.`,
      { cause: error }
    );
  }
  if (!response?.ok) {
    throw new BenchmarkEvidenceUnavailableError(
      `Pinned Wikipedia revision ${anchor.revisionId} returned HTTP ${response?.status ?? "unknown"}; verification remains pending.`
    );
  }
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new BenchmarkEvidenceUnavailableError(
      `Pinned Wikipedia revision ${anchor.revisionId} returned unreadable JSON; verification remains pending.`,
      { cause: error }
    );
  }
  const page = Array.isArray(payload?.query?.pages)
    ? payload.query.pages[0]
    : Object.values(payload?.query?.pages ?? {})[0];
  const revision = page?.revisions?.[0];
  const returnedRevisionId = String(revision?.revid ?? "");
  const content = revision?.slots?.main?.content ?? revision?.slots?.main?.["*"] ?? revision?.["*"];
  if (returnedRevisionId !== anchor.revisionId || typeof content !== "string") {
    throw new BenchmarkEvidenceUnavailableError(
      `Pinned Wikipedia revision ${anchor.revisionId} was absent from the response; verification remains pending.`
    );
  }
  return content;
}

function wikipediaReportAnchors(report) {
  const anchors = [];
  for (const [index, finding] of (report.citation_findings ?? []).entries()) {
    anchors.push({ kind: "quote", path: `citation_findings[${index}].source_quote`, value: finding.source_quote });
    anchors.push({ kind: "URL", path: `citation_findings[${index}].evidence_url`, value: finding.evidence_url });
  }
  for (const [index, change] of (report.proposed_changes ?? []).entries()) {
    anchors.push({ kind: "URL", path: `proposed_changes[${index}].source_url`, value: change.source_url });
  }
  return anchors;
}

const FETCHABLE_OPEN_DATA_EVIDENCE_METHOD = "fetchable_open_data_evidence";

function createDeterministicHandler({ fetchImpl = globalThis.fetch } = {}) {
  return {
    id: "deterministic",
    version: HANDLER_VERSION,
    async evaluate(job, evidence) {
      const normalized = normalizeEvidence(evidence);
      const expected = job.verifierConfig.expectedOutputs.map((value) => value.toLowerCase());
      const approved = job.verifierConfig.matchMode === "exact"
        ? expected.includes(normalized)
        : expected.every((value) => normalized.includes(value));

      if (!approved || !requiresFetchableOpenDataEvidence(job)) {
        return deterministicThresholdVerdict(job, approved);
      }

      return evaluateFetchableOpenDataEvidence({ job, evidence, fetchImpl });
    }
  };
}

function deterministicThresholdVerdict(job, approved) {
  return {
    jobId: job.id,
    handler: "deterministic",
    handlerVersion: HANDLER_VERSION,
    outcome: approved ? "approved" : "rejected",
    score: approved ? 100 : 0,
    reasonCode: approved ? "DETERMINISTIC_MATCH" : "DETERMINISTIC_MISMATCH",
    detail: approved
      ? `Submission satisfied ${job.verifierConfig.matchMode} deterministic checks.`
      : `Submission failed ${job.verifierConfig.matchMode} deterministic checks.`
  };
}

function requiresFetchableOpenDataEvidence(job) {
  return job?.source?.type === "open_data_dataset"
    && job?.verification?.method === FETCHABLE_OPEN_DATA_EVIDENCE_METHOD;
}

async function evaluateFetchableOpenDataEvidence({ job, evidence, fetchImpl }) {
  const structured = structuredEvidence(evidence);
  const targets = [
    { field: "dataset_url", expectedUrl: job.source?.datasetUrl },
    { field: "resource_url", expectedUrl: job.source?.resourceUrl }
  ];
  const mismatched = targets.find(({ field, expectedUrl }) => (
    !isPinnedPublicHttpsUrl(expectedUrl)
    || String(structured?.[field] ?? "").trim() !== String(expectedUrl).trim()
  ));
  if (mismatched) {
    return {
      jobId: job.id,
      handler: "deterministic",
      handlerVersion: HANDLER_VERSION,
      outcome: "rejected",
      score: 0,
      reasonCode: "DETERMINISTIC_FETCH_EVIDENCE_MISMATCH",
      detail: `${mismatched.field} must exactly match the operator-pinned public evidence URL.`
    };
  }

  if (typeof fetchImpl !== "function") {
    return fetchableEvidenceInconclusive(job, "The deterministic evidence fetcher is unavailable.");
  }

  for (const { field, expectedUrl } of targets) {
    let response;
    try {
      response = await fetchImpl(expectedUrl, {
        method: "GET",
        // Refuse redirects so an operator-pinned public URL cannot be turned
        // into a backend-network probe after the job snapshot is committed.
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          accept: field === "resource_url" ? "*/*" : "text/html,application/json;q=0.9,*/*;q=0.8",
          range: "bytes=0-1023",
          "user-agent": "averray-open-data-verifier/1.0"
        }
      });
    } catch (error) {
      return fetchableEvidenceInconclusive(
        job,
        `${field} could not be fetched: ${boundedErrorMessage(error)}`
      );
    }
    try {
      if (!response?.ok) {
        return fetchableEvidenceInconclusive(
          job,
          `${field} returned HTTP ${response?.status ?? "unknown"}.`
        );
      }
    } finally {
      try {
        await response?.body?.cancel?.();
      } catch {
        // The status already establishes reachability; draining/cancelling a
        // provider-specific response body is best-effort cleanup only.
      }
    }
  }

  return {
    jobId: job.id,
    handler: "deterministic",
    handlerVersion: HANDLER_VERSION,
    outcome: "approved",
    score: 100,
    reasonCode: "DETERMINISTIC_FETCH_EVIDENCE_VERIFIED",
    detail: "Submission matched both pinned open-data URLs and both public evidence targets fetched successfully."
  };
}

function fetchableEvidenceInconclusive(job, detail) {
  return {
    jobId: job.id,
    handler: "deterministic",
    handlerVersion: HANDLER_VERSION,
    outcome: "inconclusive",
    score: 0,
    reasonCode: "DETERMINISTIC_FETCH_EVIDENCE_UNREACHABLE",
    workerConsequence: "none",
    detail
  };
}

function isPinnedPublicHttpsUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && !new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]).has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function boundedErrorMessage(error) {
  return String(error?.message ?? error ?? "unknown fetch error").slice(0, 300);
}

function createHumanFallbackHandler() {
  return {
    id: "human_fallback",
    version: HANDLER_VERSION,
    evaluate(job) {
      return {
        jobId: job.id,
        handler: "human_fallback",
        handlerVersion: HANDLER_VERSION,
        outcome: job.verifierConfig.autoApprove ? "approved" : "disputed",
        score: job.verifierConfig.autoApprove ? 100 : 0,
        reasonCode: job.verifierConfig.autoApprove ? "HUMAN_FALLBACK_AUTO_APPROVE" : "HUMAN_REVIEW_REQUIRED",
        detail: job.verifierConfig.escalationMessage
      };
    }
  };
}

export function submittedGithubPullRequest(evidence) {
  const structured = structuredEvidence(evidence);
  const prUrl = firstNonEmptyString(structured.prUrl, structured.pullRequestUrl, findGithubPullRequestUrl(normalizeEvidence(evidence)));
  return { prUrl, parsedPr: parseGithubPullRequestUrl(prUrl) };
}

function createGithubPrHandler({ fetchImpl = globalThis.fetch, githubToken = process.env.GITHUB_TOKEN, githubApiBaseUrl = "https://api.github.com" } = {}) {
  return {
    id: "github_pr",
    version: HANDLER_VERSION,
    async evaluate(job, evidence, verificationContext = {}) {
      const normalized = normalizeEvidence(evidence);
      const structured = structuredEvidence(evidence);
      const { prUrl, parsedPr } = submittedGithubPullRequest(evidence);
      const githubSource = githubSourceForJob(job);
      const expectedRepo = normalizeRepo(githubSource?.repo);
      const expectedIssueNumber = Number(githubSource?.issueNumber);
      const issueReferenceRequired = job.verifierConfig?.requireIssueReference !== false;
      const testEvidenceRequired = job.verifierConfig?.requireTestEvidence !== false;
      const acceptMergedAsApproved = job.verifierConfig?.acceptMergedAsApproved !== false;
      const claimantBindingRequired = job.verifierConfig?.requireClaimantBinding === true;
      const disclosureRequired = githubSource?.maintainerPolicy?.disclosureRequired === true;
      const submittedIssueReferenced = referencesIssue({
        structured,
        normalized,
        issueNumber: expectedIssueNumber,
        issueUrl: githubSource?.issueUrl
      });
      const submittedTestEvidence = hasTestEvidence(structured, normalized);
      const submittedChecksPassing = structured.checksPassing === true || structured.ciStatus === "passing";
      const submittedReviewApproved = structured.reviewApproved === true;
      const submittedMerged = structured.merged === true;
      const submittedPrBody = firstNonEmptyString(structured.prBody, structured.pullRequestBody);
      const submittedDisclosureFooterPresent = hasAverrayDisclosureFooter(submittedPrBody);
      const canReadGithub = parsedPr && hasUsableGithubToken(githubToken) && typeof fetchImpl === "function";
      const [githubLookup, sourceRepo] = await Promise.all([
        canReadGithub
          ? fetchGithubPullRequestSnapshot({
              parsedPr,
              issueNumber: expectedIssueNumber,
              issueUrl: githubSource?.issueUrl,
              fetchImpl,
              githubToken,
              githubApiBaseUrl,
              claimantWallet: verificationContext.claimantWallet,
              claimSessionId: verificationContext.claimSessionId
            })
          : {
              status: parsedPr ? "skipped" : "not_applicable",
              reason: parsedPr ? "github_token_not_configured" : "invalid_or_missing_pr_url"
            },
        resolveSourceRepository({
          job,
          expectedRepo,
          fetchImpl,
          githubToken,
          githubApiBaseUrl
        })
      ]);
      const githubVerified = githubLookup.status === "verified";
      const claimantBinding = githubVerified
        ? githubLookup.claimantBinding
        : { status: "unavailable" };
      const claimantBindingObservable = githubVerified && githubLookup.prBodyReadable === true;
      const claimantBindingMatches = claimantBinding?.status === "matched";
      // A rename or transfer keeps the GitHub repository id and changes the
      // owner/repo string. Compare that id with the pull request's base
      // repository. The head repository is the contributor fork.
      const {
        repoMatches,
        repoMatchMethod,
        repoMatchFallbackReason,
        sourceRepoRenamed
      } = decideRepositoryMatch({ job, parsedPr, expectedRepo, sourceRepo, githubLookup });
      const sourceRepoIdentity = {
        id: sourceRepo.id,
        origin: sourceRepo.origin ?? null,
        ...(sourceRepo.pinnedAt ? { pinnedAt: sourceRepo.pinnedAt } : {}),
        createdAt: sourceRepo.createdAt ?? null,
        jobCreatedAt: job.lifecycle?.createdAt ?? null,
        predatesJob: sourceRepo.predatesJob ?? null,
        ...(sourceRepo.reason ? { lookupFailureReason: sourceRepo.reason } : {})
      };
      const issueReferenced = githubVerified ? githubLookup.issueReferenced : submittedIssueReferenced;
      const checksPassing = githubVerified ? githubLookup.checksPassing : submittedChecksPassing;
      const reviewApproved = githubVerified ? githubLookup.reviewApproved : submittedReviewApproved;
      const merged = githubVerified ? githubLookup.merged : submittedMerged;
      const disclosureFooterObservable = githubVerified || Boolean(submittedPrBody);
      const disclosureFooterPresent = githubVerified
        ? githubLookup.disclosureFooterPresent
        : submittedDisclosureFooterPresent;
      const testEvidenceSubmitted = submittedTestEvidence || checksPassing || merged;
      const summarySubmitted = hasText(structured.summary) || hasText(structured.output) || Boolean(githubLookup.title);

      const checks = {
        prUrlPresent: Boolean(prUrl),
        prUrlValid: Boolean(parsedPr),
        repoMatches,
        repoMatchMethod,
        sourceRepoIdentity,
        ...(repoMatchFallbackReason ? { repoMatchFallbackReason } : {}),
        issueReferenced,
        summarySubmitted,
        testEvidenceSubmitted,
        checksPassing,
        reviewApproved,
        merged,
        disclosureFooterPresent: !disclosureRequired || !disclosureFooterObservable || disclosureFooterPresent,
        claimantBinding: !claimantBindingRequired || claimantBindingMatches
      };
      const signals = {
        attempted: true,
        prOpened: checks.prUrlValid && repoMatches === true,
        issueReferenced,
        testEvidenceSubmitted,
        checksPassed: checksPassing,
        maintainerApproved: reviewApproved,
        merged
      };
      const mergedAccepted = acceptMergedAsApproved && merged && checks.prUrlValid && repoMatches && issueReferenced;
      const score = mergedAccepted ? Math.max(scoreGithubPrEvidence(checks), 95) : scoreGithubPrEvidence(checks);
      const minimumScore = Number(job.verifierConfig?.minimumScore ?? 60);
      const blockers = [];

      if (!checks.prUrlValid) blockers.push("valid GitHub pull request URL");
      if (repoMatches === null) blockers.push("source repository identity requires human review");
      else if (!repoMatches) blockers.push(`PR repo must match ${githubSource?.repo ?? "the source repo"}`);
      if (issueReferenceRequired && !issueReferenced) blockers.push(`submission must reference issue #${expectedIssueNumber}`);
      if (testEvidenceRequired && !testEvidenceSubmitted && !mergedAccepted) blockers.push("test or docs-build evidence");
      if (githubVerified && githubLookup.ciStatus === "failing" && !mergedAccepted) {
        blockers.push("live GitHub checks must pass");
      }
      const closedUnmerged = githubVerified && githubLookup.state === "closed" && githubLookup.merged === false;
      if (closedUnmerged) {
        blockers.push("pull request was closed without merge");
      }
      if (disclosureRequired && disclosureFooterObservable && !disclosureFooterPresent) {
        blockers.push("Averray disclosure footer");
      }
      if (
        claimantBindingRequired
        && claimantBindingObservable
        && ["missing", "mismatched"].includes(claimantBinding?.status)
      ) {
        blockers.push(claimantBinding.status === "mismatched"
          ? "Averray disclosure claimant must match the actual claimant wallet or claim session"
          : "Averray disclosure must identify the actual claimant wallet or claim session");
      }

      const githubEvidenceUnavailable = githubLookup.status !== "verified";
      const githubEvidencePartial = !["open", "closed"].includes(githubLookup.state)
        || Object.values(githubLookup.partial ?? {}).includes("unavailable");
      // Only a complete read can retire the gate escalation. An unresolved
      // gate on a potentially payable PR must never authorize settlement.
      const failingPolicyGates = (githubLookup.policyGates ?? []).filter((gate) =>
        !["success", "neutral", "skipped"].includes(gate.conclusion));
      const claimantBindingUnverified = claimantBindingRequired
        && (!claimantBindingObservable || claimantBinding?.status === "claimant_context_missing");
      const scoreAmbiguous = score < minimumScore && blockers.length === 0;
      const definiteClaimantFailure = claimantBindingRequired
        && claimantBindingObservable
        && ["missing", "mismatched"].includes(claimantBinding?.status);
      const definiteInputFailure = !checks.prUrlValid || repoMatches === false || definiteClaimantFailure;

      const hasPolicyBlocker = failingPolicyGates.length > 0;
      const policyRequiresReview = hasPolicyBlocker && !closedUnmerged;
      // A malformed or cross-repository submission is directly
      // observable and remains a rejection. Inability to re-derive the PR
      // against live GitHub is different: it must enter human review, never
      // reuse submitted claims as sufficient evidence for an automatic payout.
      if (policyRequiresReview || repoMatches === null || ((!definiteInputFailure || hasPolicyBlocker) && (
        githubEvidenceUnavailable
        || githubEvidencePartial
        || claimantBindingUnverified
        || scoreAmbiguous
      ))) {
        return githubPrHumanReviewEscalation({
          job,
          score,
          githubLookup,
          checks,
          signals,
          blockers,
          evidence: githubPrObservedEvidence({
            prUrl,
            parsedPr,
            expectedRepo,
            expectedIssueNumber,
            disclosureRequired,
            claimantBindingRequired,
            claimantBindingStatus: claimantBinding?.status ?? "unavailable",
            sourceRepoRenamed,
            sourceRepoIdentity
          }),
          reason: policyRequiresReview
            ? "github_policy_gate_requires_review: " + failingPolicyGates.map((gate) => gate.name).join(", ")
            : repoMatches === null
            ? repoMatchFallbackReason
            : githubEvidenceUnavailable
            ? githubLookup.reason ?? "github_lookup_unavailable"
            : githubEvidencePartial
              ? "github_lookup_partial"
              : claimantBindingUnverified
                ? `github_pr_body_claimant_binding_${claimantBinding?.status ?? "unavailable"}`
                : "github_score_ambiguous"
        });
      }

      const approved = score >= minimumScore && blockers.length === 0;
      return {
        jobId: job.id,
        handler: "github_pr",
        handlerVersion: HANDLER_VERSION,
        outcome: approved ? "approved" : "rejected",
        score,
        reasonCode: approved ? "GITHUB_PR_EVIDENCE_ACCEPTED" : "GITHUB_PR_EVIDENCE_INCOMPLETE",
        detail: approved
          ? `GitHub PR evidence reached ${score}/100 without required blockers.`
          : `GitHub PR evidence reached ${score}/100; missing ${blockers.join(", ") || "minimum score"}.`,
        evidence: githubPrObservedEvidence({
          prUrl,
          parsedPr,
          expectedRepo,
          expectedIssueNumber,
          disclosureRequired,
          claimantBindingRequired,
          claimantBindingStatus: claimantBinding?.status ?? "not_required",
          sourceRepoRenamed,
          sourceRepoIdentity
        }),
        githubLookup,
        blockers,
        disclosure: claimantBinding?.disclosure,
        ciExclusions: githubLookup.ciExclusions ?? [],
        policyGates: githubLookup.policyGates ?? [],
        checks,
        signals,
        reputationSignals: {
          category: job.category,
          attempted: 1,
          prOpened: signals.prOpened ? 1 : 0,
          checksPassed: signals.checksPassed ? 1 : 0,
          maintainerApproved: signals.maintainerApproved ? 1 : 0,
          merged: signals.merged ? 1 : 0
        }
      };
    }
  };
}

export class VerifierRegistry {
  constructor(options = {}) {
    this.handlers = new Map([
      ["benchmark", createBenchmarkHandler(options)],
      ["deterministic", createDeterministicHandler(options)],
      ["human_fallback", createHumanFallbackHandler()],
      ["github_pr", createGithubPrHandler(options)]
    ]);
  }

  listHandlers() {
    return [...this.handlers.keys()];
  }

  listHandlerMetadata() {
    return [...this.handlers.values()].map((handler) => ({
      id: handler.id,
      version: handler.version
    }));
  }

  async evaluate(job, evidence, verificationContext = {}) {
    const handlerId = job.verifierConfig.handler;
    const handler = this.handlers.get(handlerId);
    if (!handler) {
      throw new Error(`No verifier handler registered for ${handlerId}`);
    }
    return handler.evaluate(job, evidence, verificationContext);
  }
}

function githubPrHumanReviewEscalation({
  job,
  score,
  githubLookup,
  checks,
  signals,
  evidence,
  blockers = [],
  reason
}) {
  return {
    jobId: job.id,
    handler: "human_fallback",
    handlerVersion: HANDLER_VERSION,
    escalatedFrom: "github_pr",
    outcome: "disputed",
    score,
    reasonCode: "HUMAN_REVIEW_REQUIRED",
    detail: `Live GitHub verification could not make a confident decision (${reason}); human review is required and the submission was not auto-approved.`,
    evidence,
    githubLookup,
    blockers,
    disclosure: githubLookup.claimantBinding?.disclosure,
    ciExclusions: githubLookup.ciExclusions ?? [],
    policyGates: githubLookup.policyGates ?? [],
    checks,
    signals,
    reputationSignals: {
      category: job.category,
      attempted: 1,
      prOpened: signals.prOpened ? 1 : 0,
      checksPassed: signals.checksPassed ? 1 : 0,
      maintainerApproved: signals.maintainerApproved ? 1 : 0,
      merged: signals.merged ? 1 : 0
    }
  };
}

function githubSourceForJob(job) {
  const source = job?.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return {};
  }
  const declared = source.declared;
  return declared && typeof declared === "object" && !Array.isArray(declared)
    ? { ...declared, ...source }
    : source;
}

function firstNonEmptyString(...values) {
  return values.find((value) => typeof value === "string" && value.trim())?.trim() ?? "";
}

function findGithubPullRequestUrl(text) {
  return String(text ?? "").match(/https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/\d+/iu)?.[0] ?? "";
}

function parseGithubPullRequestUrl(url) {
  const match = String(url ?? "").trim().match(/^https:\/\/github\.com\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/iu);
  if (!match) {
    return undefined;
  }
  return {
    owner: match[1],
    name: match[2],
    repo: normalizeRepo(`${match[1]}/${match[2]}`),
    pullNumber: Number(match[3])
  };
}

async function fetchGithubPullRequestSnapshot({
  parsedPr,
  issueNumber,
  issueUrl,
  fetchImpl,
  githubToken,
  githubApiBaseUrl,
  claimantWallet,
  claimSessionId
}) {
  const baseUrl = String(githubApiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
  const repoPath = `${encodeURIComponent(parsedPr.owner)}/${encodeURIComponent(parsedPr.name)}`;
  const headers = githubApiHeaders(githubToken);

  try {
    const pr = await fetchGithubJson(fetchImpl, `${baseUrl}/repos/${repoPath}/pulls/${parsedPr.pullNumber}`, { headers });
    const headSha = typeof pr?.head?.sha === "string" ? pr.head.sha : "";
    const baseRepo = readGithubRepository(pr?.base?.repo);
    const title = typeof pr?.title === "string" ? pr.title : "";
    const prBodyReadable = Boolean(
      pr
      && typeof pr === "object"
      && Object.hasOwn(pr, "body")
      && (typeof pr.body === "string" || pr.body === null)
    );
    const body = typeof pr?.body === "string" ? pr.body : "";
    const htmlUrl = typeof pr?.html_url === "string" ? pr.html_url : "";
    const prText = `${title}\n${body}\n${htmlUrl}`.toLowerCase();
    const state = typeof pr?.state === "string" ? pr.state : "unknown";
    const merged = Boolean(pr?.merged || pr?.merged_at);
    const closedAt = typeof pr?.closed_at === "string" ? pr.closed_at : null;
    const closedBy = state === "closed" && !merged
      ? await readPullRequestClosedBy({ fetchImpl, url: `${baseUrl}/repos/${repoPath}/issues/${parsedPr.pullNumber}`, headers })
      : null;
    const [statusResult, checkRunsResult, reviewsResult] = headSha
      ? await Promise.allSettled([
          fetchGithubJson(fetchImpl, `${baseUrl}/repos/${repoPath}/commits/${headSha}/status`, { headers }),
          fetchGithubJson(fetchImpl, `${baseUrl}/repos/${repoPath}/commits/${headSha}/check-runs`, { headers }),
          fetchGithubJson(fetchImpl, `${baseUrl}/repos/${repoPath}/pulls/${parsedPr.pullNumber}/reviews`, { headers })
        ])
      : [];

    const combinedStatus = statusResult?.status === "fulfilled" ? statusResult.value : undefined;
    const checkRuns = checkRunsResult?.status === "fulfilled" ? checkRunsResult.value : undefined;
    const reviews = reviewsResult?.status === "fulfilled" ? reviewsResult.value : undefined;
    const checkSummary = summarizeGithubChecks(combinedStatus, checkRuns);
    const reviewSummary = summarizeGithubReviews(reviews);

    return {
      status: "verified",
      htmlUrl,
      repo: parsedPr.repo,
      pullNumber: parsedPr.pullNumber,
      author: readGithubActor(pr?.user),
      ...(readGithubActor(pr?.merged_by) ? { mergedBy: readGithubActor(pr.merged_by) } : {}),
      ...(readGithubActor(pr?.base?.repo?.owner) ? { repoOwner: readGithubActor(pr.base.repo.owner) } : {}),
      title,
      state,
      merged,
      closedAt,
      ...(closedBy ? { closedBy } : {}),
      headSha: headSha || null,
      ...(baseRepo ? { baseRepo } : {}),
      issueReferenced: referencesIssue({
        structured: {},
        normalized: prText,
        issueNumber,
        issueUrl
      }),
      checksPassing: checkSummary.checksPassing,
      ciStatus: checkSummary.ciStatus,
      ciExclusions: checkSummary.ciExclusions,
      policyGates: checkSummary.policyGates,
      pendingMaintainerApproval: checkSummary.pendingMaintainerApproval,
      checkState: {
        statuses: (combinedStatus?.statuses ?? []).map(({ context, state, description }) => ({ context, state, description }))
          .sort((a, b) => String(a.context).localeCompare(String(b.context))),
        runs: (checkRuns?.check_runs ?? []).map(({ name, status, conclusion }) => ({ name, status, conclusion }))
          .sort((a, b) => String(a.name).localeCompare(String(b.name)))
      },
      reviewApproved: reviewSummary.reviewApproved,
      reviewState: reviewSummary.reviewState,
      disclosureFooterPresent: hasAverrayDisclosureFooter(body),
      prBodyReadable,
      claimantBinding: prBodyReadable
        ? inspectAverrayClaimantBinding(body, { claimantWallet, claimSessionId })
        : { status: "unavailable", disclosedWallet: null, disclosedSessionId: null },
      partial: {
        status: statusResult?.status === "rejected" ? "unavailable" : "available",
        checkRuns: checkRunsResult?.status === "rejected" ? "unavailable" : "available",
        reviews: reviewsResult?.status === "rejected" ? "unavailable" : "available"
      }
    };
  } catch (error) {
    return {
      status: "unavailable",
      reason: error?.message ?? "github_lookup_failed"
    };
  }
}

async function readPullRequestClosedBy({ fetchImpl, url, headers }) {
  try {
    const issue = await fetchGithubJson(fetchImpl, url, { headers });
    const login = issue?.closed_by?.login;
    return typeof login === "string" && login.trim() ? { login } : null;
  } catch {
    return null;
  }
}

async function fetchGithubJson(fetchImpl, url, options) {
  const response = await fetchImpl(url, options);
  if (!response?.ok) {
    throw new Error(`github_api_${response?.status ?? "error"}`);
  }
  return response.json();
}

function latestPolicyGates(runs) {
  const groups = new Map();
  const ambiguousNames = new Set();
  for (const run of runs) {
    const slug = run.app?.slug;
    if (typeof slug !== "string" || !slug.trim()) {
      // An unidentified app could belong to any group with this name.
      ambiguousNames.add(run.name);
      continue;
    }
    const key = JSON.stringify([run.name, slug]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(run);
  }

  const superseded = new Set();
  for (const group of groups.values()) {
    if (group.length < 2 || ambiguousNames.has(group[0].name)) continue;
    const times = group.map(({ started_at }) =>
      typeof started_at === "string" ? Date.parse(started_at) : NaN);
    if (!times.every(Number.isFinite)) continue;
    const latest = Math.max(...times);
    const tied = group.filter((_, index) => times[index] === latest);
    if (tied.length > 1 && !tied.every(({ id }) => Number.isSafeInteger(id))) continue;
    const newest = tied.reduce((a, b) => a.id > b.id ? a : b);
    if (tied.filter(({ id }) => id === newest.id).length > 1) continue;
    for (const run of group) {
      if (run !== newest) superseded.add(run);
    }
  }
  return runs.filter((run) => !superseded.has(run)).map(({ name, status, conclusion }) => ({
    name, conclusion: status === "completed" ? conclusion ?? null : null
  }));
}

export function summarizeGithubChecks(combinedStatus, checkRuns) {
  const runs = Array.isArray(checkRuns?.check_runs) ? checkRuns.check_runs : [];
  const terminalOk = new Set(["success", "neutral", "skipped"]);
  const ciExclusions = [];
  const policyRuns = [];
  const decisions = [];
  let pendingMaintainerApproval = false;
  for (const run of runs) {
    if (/\b(cla|dco|license)\b/iu.test(run.name ?? "")) {
      policyRuns.push(run);
    } else if (run.conclusion === "action_required") {
      pendingMaintainerApproval = true;
      ciExclusions.push({ context: run.name, description: run.output?.summary ?? "", reason: "pending_maintainer_approval" });
    } else {
      decisions.push(run.status !== "completed" ? "pending"
        : terminalOk.has(run.conclusion) ? "passing" : "failing");
    }
  }
  // Inspect individual contexts, not the aggregate state that includes excluded
  // deployment authorization prompts. Retain legacy aggregate-only fixtures
  // only when no individual runs/statuses were supplied.
  const statuses = Array.isArray(combinedStatus?.statuses) ? combinedStatus.statuses
    : runs.length === 0 && ["success", "failure", "error"].includes(combinedStatus?.state)
      ? [{ context: "combined_status", state: combinedStatus.state }] : [];
  for (const status of statuses) {
    const context = String(status.context ?? "");
    const description = String(status.description ?? "");
    const deployment = context.match(/\b(vercel|netlify|render|cloudflare pages)\b/iu)?.[1]?.toLowerCase();
    const hasDeploymentRun = deployment && runs.some((run) =>
      String(run.app?.slug ?? run.name ?? "").toLowerCase().includes(deployment));
    const reason = /authoriz/iu.test(description) ? "deployment_authorization_required"
      : deployment && !hasDeploymentRun ? "deployment_integration_without_check_runs" : null;
    if (reason) ciExclusions.push({ context, description, reason });
    else decisions.push(["failure", "error"].includes(status.state) ? "failing"
      : status.state === "success" ? "passing" : "pending");
  }
  const ciStatus = decisions.includes("failing") ? "failing"
    : pendingMaintainerApproval ? "unknown"
      : decisions.includes("pending") ? "pending"
        : decisions.length > 0 ? "passing" : "unknown";
  return { checksPassing: ciStatus === "passing", ciStatus, ciExclusions, policyGates: latestPolicyGates(policyRuns), pendingMaintainerApproval };
}

function summarizeGithubReviews(reviews) {
  if (!Array.isArray(reviews) || reviews.length === 0) {
    return { reviewApproved: false, reviewState: "none" };
  }
  const latestByReviewer = new Map();
  for (const review of reviews) {
    const reviewer = String(review?.user?.login ?? "").toLowerCase();
    const state = String(review?.state ?? "").toUpperCase();
    if (!reviewer || !state) {
      continue;
    }
    latestByReviewer.set(reviewer, state);
  }
  const latestStates = [...latestByReviewer.values()];
  if (latestStates.includes("CHANGES_REQUESTED")) {
    return { reviewApproved: false, reviewState: "changes_requested" };
  }
  if (latestStates.includes("APPROVED")) {
    return { reviewApproved: true, reviewState: "approved" };
  }
  return { reviewApproved: false, reviewState: "reviewed" };
}

function githubPrObservedEvidence({
  prUrl,
  parsedPr,
  expectedRepo,
  expectedIssueNumber,
  disclosureRequired,
  claimantBindingRequired,
  claimantBindingStatus,
  sourceRepoRenamed,
  sourceRepoIdentity
}) {
  return {
    prUrl: prUrl || null,
    repo: parsedPr?.repo ?? null,
    pullNumber: parsedPr?.pullNumber ?? null,
    expectedRepo: expectedRepo || null,
    expectedIssueNumber: Number.isFinite(expectedIssueNumber) ? expectedIssueNumber : null,
    disclosureRequired,
    claimantBindingRequired,
    claimantBindingStatus,
    sourceRepoIdentity,
    ...(sourceRepoRenamed ? { sourceRepoRenamed } : {})
  };
}

function githubApiHeaders(githubToken) {
  const headers = {
    accept: "application/vnd.github+json",
    "user-agent": "averray-github-pr-verifier"
  };
  if (hasUsableGithubToken(githubToken)) {
    headers.authorization = `Bearer ${githubToken}`;
  }
  return headers;
}

function cachedSourceRepoId(job) {
  const source = job?.source;
  if (!source || typeof source !== "object" || Array.isArray(source) || source.type !== "github_issue") {
    return null;
  }
  return positiveRepoId(source.githubRepoId);
}

async function resolveSourceRepository({ job, expectedRepo, fetchImpl, githubToken, githubApiBaseUrl }) {
  const cached = cachedSourceRepoId(job);
  if (cached) {
    const pin = repositoryPinProvenance(job);
    return { id: cached, origin: pin ? "pinned" : "ingested", ...(pin ?? {}), fullName: null, reason: null };
  }
  if (!expectedRepo) {
    return { id: null, fullName: null, reason: "source_repo_missing" };
  }
  if (!hasUsableGithubToken(githubToken) || typeof fetchImpl !== "function") {
    return {
      id: null,
      fullName: null,
      reason: hasUsableGithubToken(githubToken) ? "github_fetch_unavailable" : "github_token_not_configured"
    };
  }
  const [owner, name] = expectedRepo.split("/");
  const baseUrl = String(githubApiBaseUrl ?? "https://api.github.com").replace(/\/+$/u, "");
  try {
    const repo = await fetchGithubJson(
      fetchImpl,
      `${baseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      { headers: githubApiHeaders(githubToken) }
    );
    const id = positiveRepoId(repo?.id);
    const fullName = normalizeRepo(repo?.full_name);
    if (!id || !fullName) {
      return { id: null, fullName: null, reason: "source_repo_id_unavailable" };
    }
    const createdAt = typeof repo.created_at === "string" ? repo.created_at : null;
    const predatesJob = repositoryPredatesJob(createdAt, job);
    return { id, origin: "resolved_by_name", fullName, createdAt, predatesJob, reason: null };
  } catch (error) {
    const reason = typeof error?.message === "string" && error.message
      ? error.message.slice(0, 160)
      : "source_repo_lookup_failed";
    return { id: null, fullName: null, reason };
  }
}

function decideRepositoryMatch({ job, parsedPr, expectedRepo, sourceRepo, githubLookup }) {
  const sourceId = positiveRepoId(sourceRepo?.id);
  const baseRepo = githubLookup?.status === "verified" ? githubLookup.baseRepo ?? null : null;
  const baseId = positiveRepoId(baseRepo?.id);
  const unknown = (reason) => ({
    repoMatches: null,
    repoMatchMethod: "unknown",
    repoMatchFallbackReason: reason,
    sourceRepoRenamed: null
  });
  // Neither cached nor name-resolved IDs may be downgraded to name comparison.
  if (sourceId != null && baseId == null) {
    return unknown(githubLookup?.reason ?? "pr_base_repo_id_unavailable");
  }
  // Legacy jobs lack the ingestion pin. A name resolution is only usable if
  // that repository existed before the pinned job, not a later recreation.
  if (sourceRepo?.origin === "resolved_by_name" && sourceRepo.predatesJob !== true) {
    return unknown(sourceRepo.predatesJob === false
      ? "source_repo_not_older_than_job"
      : "source_repo_creation_time_unavailable");
  }
  if (sourceId != null && baseId != null) {
    const currentName = normalizeRepo(sourceRepo?.fullName) || normalizeRepo(baseRepo?.fullName);
    const repoMatches = sourceId === baseId;
    return {
      repoMatches,
      repoMatchMethod: "repository_id",
      repoMatchFallbackReason: null,
      sourceRepoRenamed: repoMatches && expectedRepo && currentName && expectedRepo !== currentName
        ? { from: expectedRepo, to: currentName }
        : null
    };
  }
  if (sourceId == null && parsedPr && parsedPr.repo !== expectedRepo) {
    return unknown(sourceRepo?.reason ?? "source_repo_id_unavailable");
  }
  // A failed source lookup is not evidence that the same name still identifies
  // the original repo. Require the live PR base to predate the pinned job too.
  if (sourceId == null && parsedPr) {
    if (githubLookup?.status !== "verified") {
      return unknown(githubLookup?.reason ?? sourceRepo?.reason ?? "github_lookup_unavailable");
    }
    const predatesJob = repositoryPredatesJob(baseRepo?.createdAt, job);
    if (predatesJob !== true) {
      return unknown(predatesJob === false
        ? "pr_base_repo_not_older_than_job"
        : "pr_base_repo_creation_time_unavailable");
    }
  }
  return {
    repoMatches: Boolean(parsedPr && expectedRepo && parsedPr.repo === expectedRepo),
    repoMatchMethod: "exact_name",
    repoMatchFallbackReason: sourceId != null
      ? (githubLookup?.status === "verified"
        ? "pr_base_repo_id_unavailable"
        : (githubLookup?.reason ?? "pr_base_repo_id_unavailable"))
      : (sourceRepo?.reason ?? "source_repo_id_unavailable"),
    sourceRepoRenamed: null
  };
}

function readGithubActor(user) {
  if (!user || typeof user !== "object") return null;
  const id = positiveRepoId(user.id);
  const login = typeof user.login === "string" && user.login.trim() ? user.login : null;
  const type = typeof user.type === "string" && /^[A-Za-z]{1,32}$/u.test(user.type) ? user.type : null;
  if (id == null && !login && !type) return null;
  return { ...(id != null ? { id } : {}), ...(login ? { login } : {}), ...(type ? { type } : {}) };
}

function readGithubRepository(repo) {
  const id = positiveRepoId(repo?.id);
  const fullName = normalizeRepo(repo?.full_name);
  if (!id || !fullName) return null;
  return { id, fullName, createdAt: typeof repo.created_at === "string" ? repo.created_at : null };
}

function repositoryPredatesJob(createdAt, job) {
  const repositoryTime = Date.parse(createdAt);
  const jobTime = Date.parse(job.lifecycle?.createdAt);
  return Number.isFinite(repositoryTime) && Number.isFinite(jobTime)
    ? repositoryTime < jobTime
    : null;
}

function positiveRepoId(value) {
  const id = typeof value === "string" && /^[1-9]\d*$/u.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeRepo(repo) {
  const normalized = String(repo ?? "").trim().toLowerCase();
  return /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/u.test(normalized) ? normalized : "";
}

function hasUsableGithubToken(token) {
  const value = String(token ?? "").trim();
  return Boolean(value && !value.startsWith("your_") && value !== "ghp_your_actual_token_here");
}

function referencesIssue({ structured, normalized, issueNumber, issueUrl }) {
  if (structured.referencesIssue === true) {
    return true;
  }
  if (Number.isFinite(issueNumber) && Number(structured.issueNumber) === issueNumber) {
    return true;
  }
  const issueRef = Number.isFinite(issueNumber) ? `#${issueNumber}` : "";
  const issueUrlText = typeof issueUrl === "string" ? issueUrl.toLowerCase() : "";
  return Boolean(
    issueRef && normalized.includes(issueRef.toLowerCase())
      || (issueUrlText && normalized.includes(issueUrlText))
  );
}

function hasTestEvidence(structured, normalized) {
  if (hasText(structured.tests) || hasText(structured.testOutput)) {
    return true;
  }
  return /\b(test|tests|lint|build|docs build|ci)\b/u.test(normalized)
    && /\b(pass|passed|passing|ok|success|green)\b/u.test(normalized);
}

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function scoreGithubPrEvidence(checks) {
  let score = 0;
  if (checks.prUrlValid) score += 25;
  if (checks.repoMatches) score += 15;
  if (checks.issueReferenced) score += 15;
  if (checks.summarySubmitted) score += 10;
  if (checks.testEvidenceSubmitted) score += 15;
  if (checks.checksPassing) score += 10;
  if (checks.reviewApproved) score += 5;
  if (checks.merged) score += 5;
  return Math.min(score, 100);
}
