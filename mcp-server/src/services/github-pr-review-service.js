import { createHash, randomUUID } from "node:crypto";
import { GITHUB_GONE_RUNS, githubReviewDisposition } from "../core/github-review-disposition.js";
import { ConflictError } from "../core/errors.js";
import { submittedGithubPullRequest } from "./verifier-handlers.js";
import { boundGithubAuthor } from "./github-author-visibility.js";
import { requireJobSnapshot } from "../core/job-snapshot.js";
import { AUTO_DECIDABLE_MODES } from "./submitted-job-auto-verifier.js";
import { GuardedSchedulerLoop, summaryErrorsOutcome } from "./guarded-scheduler-loop.js";
import {
  loadMaintainerRepoCooldownConfig,
  normalizeMaintainerRepoCooldownConfig,
  observeMaintainerPullRequest
} from "../core/maintainer-repo-cooldown.js";
import {
  decideGithubPrSelfMerge,
  GITHUB_PR_SELF_MERGE_REASON,
  incrementGithubPrSelfMergeCounter,
  indexPersonLinks,
  loadGithubPersonLinks,
  loadGithubPrSelfMergeConfig
} from "../core/github-claim-guardrails.js";

function currentMissingUpstream(observation, lastRun) {
  const missing = observation?.missingUpstream;
  return lastRun?.runId && missing?.runId === lastRun.runId && missing.runs >= GITHUB_GONE_RUNS
    ? missing : undefined;
}

export class GithubPrReviewService {
  constructor({ stateStore, verifierService, githubToken = process.env.GITHUB_TOKEN,
    fetchImpl = globalThis.fetch,
    slaHours = positive(process.env.GITHUB_PR_REVIEW_SLA_HOURS, 48),
    intervalMs = positive(process.env.GITHUB_PR_REVIEW_POLL_MINUTES, 30) * 60_000, logger = console,
    repoCooldown = undefined, selfMerge = undefined, loadPersonLinks = loadGithubPersonLinks }) {
    Object.assign(this, { stateStore, verifierService, slaHours, intervalMs, logger, loadPersonLinks });
    this.repoCooldown = normalizeMaintainerRepoCooldownConfig(
      repoCooldown ?? loadMaintainerRepoCooldownConfig(process.env)
    );
    this.selfMerge = selfMerge?.mode === "enforce" || selfMerge?.mode === "log"
      ? { mode: selfMerge.mode }
      : loadGithubPrSelfMergeConfig(process.env);
    this.githubRead = (path) => fetchImpl(`https://api.github.com${path}`, {
      headers: { authorization: `Bearer ${githubToken.trim()}`, accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(5000), redirect: "error"
    });
    this.probeAccess = async () => {
      try {
        // /user requires authentication, unlike an anonymous rate-limit read.
        const response = await this.githubRead("/user");
        return response.status === 200 && Number.isSafeInteger((await response.json()).id);
      } catch {
        return false;
      }
    };
    this.enabled = Boolean(githubToken?.trim());
    this.githubUpstream = { ok: false, lastSuccessAt: null,
      lastError: this.enabled ? "github_not_checked" : "github_token_unconfigured" };
    this.running = false;
    this.schedulerLoop = new GuardedSchedulerLoop({ host: this, name: "github-pr-review", intervalMs,
      runTimeoutMs: Math.max(intervalMs, 180_000), runOnce: (now) => this.runOnce(now),
      evaluateOutcome: (summary) => summaryErrorsOutcome(summary, "github_pr_review_errors"), logger });
  }

  async requireCurrentGone(sessionId) {
    // Re-read the persisted head too. Another process may have polled
    // since this instance loaded its history.
    const observation = await this.stateStore.getMutationReceipt("github_pr_review_observation", sessionId);
    const history = await this.stateStore.getMutationReceipt("github_pr_review_runs", "recent");
    const latest = history?.runs?.[0];
    if (!currentMissingUpstream(observation, latest) || (this.lastRun && this.lastRun.runId !== latest.runId)) {
      throw new ConflictError("The latest GitHub poll does not confirm this session as gone.", "upstream_not_gone");
    }
  }

  async confirmMissingPullRequest(session) {
    await this.requireCurrentGone(session.sessionId);
    const { parsedPr } = submittedGithubPullRequest(session.submission);
    let status;
    if (this.enabled && parsedPr) {
      try {
        const response = await this.githubRead(`/repos/${parsedPr.repo}/pulls/${parsedPr.pullNumber}`);
        status = response.status;
        await response.body?.cancel();
      } catch {
        throw new ConflictError("GitHub pull request read failed.", "upstream_unavailable");
      }
    }
    if (status === 200) throw new ConflictError("The pull request is readable again.", "upstream_present");
    if (![404, 410].includes(status) || !await this.probeAccess()) {
      throw new ConflictError("Cannot confirm the pull request is missing.", "upstream_unavailable");
    }
    // The poll may have advanced while GitHub was responding.
    await this.requireCurrentGone(session.sessionId);
  }

  async pending({ now = new Date(), upstream = true } = {}) {
    const items = [];
    const seen = new Set();
    // No recent-window cutoff: an old worker waiting behind new claims is the
    // session the operator most needs to see.
    for (let offset = 0; ; offset += 100) {
      const page = await this.stateStore.listRecentSessions(100, offset);
      for (const session of page) {
        if (seen.has(session.sessionId)) continue;
        seen.add(session.sessionId);
        if (session.status !== "submitted") continue;
        let job, integrityError;
        try { ({ job } = requireJobSnapshot(session)); } catch (error) { integrityError = error.code ?? error.message; }
        const mode = job?.verifierConfig?.handler ?? job?.verifierMode ?? null;
        if (AUTO_DECIDABLE_MODES.includes(mode)) continue;
        let githubLookup, previewOutcome, previewReasonCode = null, workerAction = null, previewError = false;
        if (upstream && mode === "github_pr") {
          try {
            const preview = await this.verifierService.previewSubmission({ sessionId: session.sessionId });
            githubLookup = pollLookup(preview);
            previewOutcome = preview.outcome;
            previewReasonCode = preview.reasonCode ?? null;
            if (completeGithubRead(githubLookup) && githubLookup.prBodyReadable === true
              && preview.evidence?.claimantBindingRequired === true) {
              const status = githubLookup.claimantBinding?.status;
              if (status === "missing" || status === "mismatched") workerAction = "claimant_line_" + status;
            }
          }
          catch (error) {
            previewError = true;
            githubLookup = { status: "unavailable", reason: error.code ?? error.message };
          }
        }
        const submittedAt = session.submittedAt ?? null;
        const ageMs = submittedAt && Number.isFinite(Date.parse(submittedAt)) ? Math.max(0, now - Date.parse(submittedAt)) : null;
        const submission = session.submission?.structured ?? session.submission;
        items.push({ sessionId: session.sessionId, jobId: session.jobId, jobTitle: job?.title,
          wallet: session.wallet, reward: { amount: job?.rewardAmount ?? null, asset: job?.rewardAsset ?? null },
          verifierMode: mode, submittedAt, ageMs, ageHours: ageMs === null ? null : ageMs / 3_600_000,
          prUrl: githubLookup?.htmlUrl ?? submission?.prUrl ?? null,
          upstream: githubLookup ?? { status: "not_checked" }, previewOutcome, previewReasonCode, workerAction, previewError,
          ...(integrityError ? { integrityError } : {}) });
      }
      if (page.length < 100) break;
    }
    items.sort((a, b) => (b.ageMs ?? -1) - (a.ageMs ?? -1) || a.sessionId.localeCompare(b.sessionId));
    return { items, count: items.length, oldestAgeMs: items[0]?.ageMs ?? null, slaHours: this.slaHours };
  }

  async getStatus(now = new Date()) {
    await this.loadRunHistory();
    const queue = await this.pending({ now, upstream: false });
    const github = queue.items.filter((item) => item.verifierMode === "github_pr");
    const oldestGithubAgeMs = github[0]?.ageMs ?? null;
    const classified = await Promise.all(github.map(async (item) => {
      const observation = await this.stateStore.getMutationReceipt?.("github_pr_review_observation", item.sessionId);
      return { ...item, observation, disposition: githubReviewDisposition(observation) };
    }));
    const upstreamGone = classified.flatMap(({ sessionId, observation }) => {
      const missing = currentMissingUpstream(observation, this.lastRun);
      if (!missing) return [];
      const { endpoint, status, firstSeenAt, runs } = missing;
      return [{ sessionId, endpoint, status, firstSeenAt, runs }];
    });
    const slaMs = this.slaHours * 3_600_000;
    const overdue = classified.filter((item) => item.disposition === "operator_review" && item.ageMs > slaMs);
    const holds = classified.filter((item) => item.disposition === "human_review");
    const holdAgeMs = (item) => {
      const heldAt = Date.parse(item.observation?.heldAt ?? "");
      return Number.isFinite(heldAt) ? Math.max(0, +now - heldAt) : null;
    };
    const holdOverdue = holds.filter((item) => {
      const age = holdAgeMs(item);
      return age != null && age > slaMs;
    }).sort((a, b) => holdAgeMs(b) - holdAgeMs(a));
    return { enabled: this.enabled, running: this.running, intervalMs: this.intervalMs,
      count: queue.count, oldestAgeMs: queue.oldestAgeMs, githubPrCount: github.length,
      upstreamGone,
      githubUpstream: this.getUpstreamHealth(now, github.length),
      oldestGithubAgeMs, slaHours: this.slaHours,
      waitingForMerge: classified.filter((item) => item.disposition === "waiting_for_merge").length,
      overdueReview: overdue.length,
      selfMergeHolds: holds.length,
      selfMergeHoldSessionIds: holds.slice(0, 50).map((item) => item.sessionId),
      warnings: [...(upstreamGone.length ? [{
        code: "github_pr_review_upstream_gone", severity: "warning", count: upstreamGone.length,
        sessionIds: upstreamGone.map((item) => item.sessionId),
        message: "GitHub no longer returns these pull requests or repositories. Operator review required."
      }] : []), ...(overdue.length > 0 ? [{
        code: "github_pr_review_overdue", severity: "warning", oldestAgeMs: overdue[0].ageMs,
        count: overdue.length, sessionIds: overdue.slice(0, 50).map((item) => item.sessionId),
        sessionId: overdue[0].sessionId, message: "GitHub PR review is overdue; operator review required."
      }] : []), ...(holdOverdue.length > 0 ? [{
        code: "github_pr_self_merge_hold_overdue", severity: "warning",
        oldestAgeMs: holdAgeMs(holdOverdue[0]), count: holdOverdue.length,
        message: "A self-merge payout hold is past the review SLA. An operator releases it from the verifier run route."
      }] : []), ...this.runWarnings()],
      ...this.schedulerLoop.getStatus(now), lastRun: this.lastRun, recentRuns: this.recentRuns };
  }

  async runOnce(now = new Date()) {
    const summary = { runId: randomUUID(), startedAt: now.toISOString(), reviewed: [], observed: [], skipped: [], errors: [] };
    try {
      await this.loadRunHistory();
      return await this.reviewQueue(now, summary);
    } catch (error) {
      summary.errors.push(runError(error, "github_pr_review_run_failed"));
      throw error;
    } finally {
      await this.recordRun(summary);
    }
  }

  async reviewQueue(now, summary) {
    if (!this.enabled) return summary;
    let personPairs = [];
    let linksMeasured = false;
    try {
      const loaded = await this.loadPersonLinks(this.stateStore);
      personPairs = loaded.pairs ?? [];
      linksMeasured = loaded.measured === true;
    } catch {
      this.logger?.warn?.({
        event: "github_person_links_unmeasured",
        code: "github_person_links_unmeasured"
      }, "github_person_links_unmeasured");
    }
    const queue = await this.pending({ now });
    const githubItems = queue.items.filter((entry) => entry.verifierMode === "github_pr");
    const access = githubItems.some((item) => completeGithubRead(item.upstream))
      || (githubItems.some(isMissing) && await this.probeAccess());
    if (access) this.githubUpstream.lastSuccessAt = now.toISOString();
    const gone = new Set();
    for (const item of githubItems) {
      if (!access || !isMissing(item)) continue;
      try {
        const previous = await this.stateStore.getMutationReceipt("github_pr_review_observation", item.sessionId);
        const last = previous?.missingUpstream;
        // Link to the immediately preceding poll, even across restarts. A
        // failed walk, lost access or intervening success breaks the streak.
        const endpoint = item.upstream.endpoint ?? pullEndpoint(item.prUrl);
        const prior = last && last.runId === this.lastRun?.runId && last.endpoint === endpoint ? last : null;
        const missingUpstream = { endpoint, status: Number(item.upstream.reason.slice(-3)),
          firstSeenAt: prior?.firstSeenAt ?? summary.startedAt, runs: (prior?.runs ?? 0) + 1, runId: summary.runId };
        await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId,
          { ...previous, missingUpstream });
        if (missingUpstream.runs >= GITHUB_GONE_RUNS) gone.add(item.sessionId);
      } catch (error) {
        summary.errors.push({ sessionId: item.sessionId, ...runError(error, "github_missing_observation_failed") });
      }
    }
    const failedRead = githubItems.find((item) => !completeGithubRead(item.upstream) && !gone.has(item.sessionId));
    if (githubItems.length) {
      delete this.githubUpstream.state;
      this.githubUpstream.ok = !failedRead;
      // Public health gets fixed reason codes, never arbitrary upstream error text.
      this.githubUpstream.lastError = failedRead ? publicGithubError(failedRead.upstream) : null;
    } else {
      this.githubUpstream = { ...this.githubUpstream, ok: true, state: "idle", lastError: null };
    }
    for (const item of githubItems) {
      try {
        const upstream = item.upstream;
        if (!completeGithubRead(upstream)) {
          const prior = await this.stateStore.getMutationReceipt("github_pr_review_observation", item.sessionId);
          if (prior?.workerAction) await this.stateStore.upsertMutationReceipt("github_pr_review_observation",
            item.sessionId, { ...prior, workerAction: null });
        }
        if (gone.has(item.sessionId)) {
          summary.skipped.push({ sessionId: item.sessionId, reason: "upstream_gone" });
          continue;
        }
        if (!completeGithubRead(upstream)) {
          const unavailable = Object.entries(upstream.partial ?? {})
            .filter(([, value]) => value === "unavailable").map(([endpoint]) => endpoint);
          summary.skipped.push({ sessionId: item.sessionId, reason: item.previewError
            ? "preview_error" : "upstream_unavailable:" + (unavailable.join(",") || publicGithubError(upstream)) });
          continue;
        }
        try {
          await this.observeMaintainerCooldown(item, upstream, now);
        } catch (error) {
          summary.errors.push({ sessionId: item.sessionId, ...runError(error, "maintainer_repo_cooldown_observe_failed") });
        }
        if (boundGithubAuthor(upstream)) {
          await this.stateStore.upsertMutationReceipt("github_pr_author", item.sessionId, {
            githubLookup: { status: upstream.status, author: upstream.author,
              claimantBinding: upstream.claimantBinding, merged: upstream.merged === true },
            previewOutcome: item.previewOutcome, observedAt: now.toISOString()
          });
        }
        const fingerprint = createHash("sha256").update(JSON.stringify({
          merged: upstream.merged, state: upstream.state, headSha: upstream.headSha,
          checks: upstream.checkState ?? { ciStatus: upstream.ciStatus, policyGates: upstream.policyGates, ciExclusions: upstream.ciExclusions }
        })).digest("hex");
        const stored = await this.stateStore.getMutationReceipt("github_pr_review_observation", item.sessionId);
        const previous = stored?.missingUpstream ? { ...stored, missingUpstream: null } : stored;
        let observation = { ...previous,
          previousFingerprint: previous?.previousFingerprint ?? previous?.fingerprint ?? null,
          previousObservedAt: previous?.previousObservedAt ?? previous?.observedAt ?? null };
        // Dedupe observations, not admission to settlement: a first observation
        // (or an old receipt written before this fix) may already be approved.
        if (previous?.fingerprint !== fingerprint || previous?.previewOutcome !== item.previewOutcome
          || previous?.workerAction !== item.workerAction || previous?.previewReasonCode !== item.previewReasonCode
          || previous?.merged !== (upstream.merged === true) || previous?.upstreamState !== upstream.state) {
          observation = { ...previous, fingerprint, previewOutcome: item.previewOutcome,
            workerAction: item.workerAction, previewReasonCode: item.previewReasonCode,
            merged: upstream.merged === true, upstreamState: upstream.state, observedAt: now.toISOString(),
            previousFingerprint: previous?.fingerprint ?? null, previousObservedAt: previous?.observedAt ?? null };
          await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId, observation);
          summary.observed.push(item.sessionId);
        } else if (stored?.missingUpstream) {
          // Even a byte-identical recovered PR must clear its missing disposition.
          await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId, previous);
        }
        if (upstream.merged === true && item.previewOutcome === "approved"
          && (await this.stateStore.getSession(item.sessionId))?.status === "submitted") {
          // Pascal's Option 1: only merged + approved may auto-settle.
          // Open green PRs and every other outcome stay with the operator.
          // A recorded hold is released only by POST /admin/verifier/run or
          // POST /verifier/run, which call verifySubmission directly. This
          // poller never calls it again, even when a later link scan is
          // ambiguous or fails.
          if (previous?.holdReason === GITHUB_PR_SELF_MERGE_REASON || observation.holdReason === GITHUB_PR_SELF_MERGE_REASON) {
            summary.skipped.push({ sessionId: item.sessionId, reason: GITHUB_PR_SELF_MERGE_REASON });
            continue;
          }
          const decision = decideGithubPrSelfMerge({
            lookup: upstream,
            wallet: item.wallet,
            links: indexPersonLinks(personPairs.filter((pair) => pair.sessionId !== item.sessionId)),
            linksMeasured
          });
          // An unread link scan is not evidence of a self-merge. Skip this tick
          // and try again on the next poll. Do not record a hold.
          if (this.selfMerge.mode === "enforce" && decision.reason === "links_unmeasured") {
            summary.skipped.push({ sessionId: item.sessionId, reason: "github_person_links_unmeasured" });
            continue;
          }
          const enforceHold = this.selfMerge.mode === "enforce" && decision.action === "hold";
          if (enforceHold) {
            const held = {
              ...observation,
              holdReason: GITHUB_PR_SELF_MERGE_REASON,
              heldAt: observation.heldAt ?? new Date(now).toISOString(),
              selfMergeNote: "hold",
              selfMergeBasis: decision.basis ?? null
            };
            await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId, held);
            if (previous?.selfMergeNote !== "hold") await this.noteSelfMerge("held", item, decision);
            summary.skipped.push({ sessionId: item.sessionId, reason: GITHUB_PR_SELF_MERGE_REASON });
            continue;
          }
          if (decision.action === "hold" && previous?.selfMergeNote !== "hold") {
            await this.noteSelfMerge("wouldHold", item, decision);
            observation = { ...observation, selfMergeNote: "hold", selfMergeWouldHold: true };
            await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId, observation);
          } else if (decision.action === "ambiguous" && previous?.selfMergeNote !== (decision.reason ?? "ambiguous")) {
            await this.noteSelfMerge("ambiguous", item, decision);
            observation = { ...observation, selfMergeNote: decision.reason ?? "ambiguous" };
            await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId, observation);
          }
          const verdict = await this.verifierService.verifySubmission({ sessionId: item.sessionId, expectOutcome: "approved" });
          const session = await this.stateStore.getSession(item.sessionId);
          if (verdict.outcome === "approved" || (session && session.status !== "submitted")) {
            summary.reviewed.push({ sessionId: item.sessionId, outcome: verdict.outcome });
            await this.stateStore.upsertMutationReceipt("github_pr_review_observation", item.sessionId, {
              ...observation, settledAt: new Date().toISOString()
            });
          } else {
            summary.skipped.push({ sessionId: item.sessionId,
              reason: "settlement_deferred:" + boundedCode(verdict.reasonCode, "unknown") });
          }
        } else {
          summary.skipped.push({ sessionId: item.sessionId, reason: upstream.merged !== true ? "not_merged"
            : item.previewOutcome !== "approved" ? "preview_not_approved" : "session_not_submitted" });
        }
      } catch (error) {
        summary.errors.push({ sessionId: item.sessionId, ...runError(error, "github_pr_review_failed") });
        summary.skipped.push({ sessionId: item.sessionId, reason: "review_error" });
      }
    }
    return summary;
  }

  async noteSelfMerge(field, item, decision = {}) {
    try {
      await incrementGithubPrSelfMergeCounter(this.stateStore, field);
    } catch {
      this.logger?.warn?.({
        event: "github_pr_self_merge_counter_persist_failed",
        code: "github_pr_self_merge_counter_persist_failed",
        sessionId: item.sessionId
      }, "github_pr_self_merge_counter_persist_failed");
      return;
    }
    if (field === "ambiguous") return;
    const event = field === "wouldHold" ? "github_pr_self_merge_would_hold" : "github_pr_self_merge_hold";
    this.logger?.info?.({
      event,
      sessionId: item.sessionId,
      basis: decision.basis ?? null,
      mode: this.selfMerge.mode
    }, event);
  }

  async observeMaintainerCooldown(item, upstream, now) {
    const session = await this.stateStore.getSession(item.sessionId);
    let job;
    try {
      ({ job } = requireJobSnapshot(session));
    } catch {
      job = undefined;
    }
    await observeMaintainerPullRequest({
      stateStore: this.stateStore,
      lookup: upstream,
      job,
      sessionStatus: session?.status,
      claimedAt: session?.claimedAt,
      submittedAt: session?.submittedAt,
      now,
      config: this.repoCooldown,
      logger: this.logger
    });
  }

  async loadRunHistory() {
    if (!this.historyPromise) {
      this.historyPromise = Promise.resolve().then(async () => {
        const history = await this.stateStore.getMutationReceipt?.("github_pr_review_runs", "recent");
        this.recentRuns = (history?.runs ?? []).slice(0, 20).map(runCounts);
        this.lastRun = this.recentRuns[0];
      }).catch((error) => { this.historyPromise = undefined; throw error; });
    }
    return this.historyPromise;
  }

  async recordRun(summary) {
    summary.finishedAt = new Date().toISOString();
    summary.counts = { observed: summary.observed.length, reviewed: summary.reviewed.length,
      skipped: summary.skipped.length, errors: summary.errors.length,
      upstreamUnavailable: summary.skipped.filter((item) => item.reason.startsWith("upstream_unavailable:")).length,
      previewErrors: summary.skipped.filter((item) => item.reason === "preview_error").length };
    summary.skipReasons = {};
    for (const { reason } of summary.skipped) {
      const category = reason.split(":", 1)[0];
      summary.skipReasons[category] = (summary.skipReasons[category] ?? 0) + 1;
    }
    summary.consecutiveUpstreamUnavailableRuns = summary.counts.upstreamUnavailable > 0
      ? (this.lastRun?.consecutiveUpstreamUnavailableRuns ?? 0) + 1 : 0;
    summary.consecutivePreviewErrorRuns = summary.counts.previewErrors > 0
      ? (this.lastRun?.consecutivePreviewErrorRuns ?? 0) + 1 : 0;
    this.lastRun = runCounts(summary);
    this.recentRuns = [this.lastRun, ...(this.recentRuns ?? [])].slice(0, 20);
    try {
      await this.stateStore.upsertMutationReceipt?.("github_pr_review_runs", "recent", { runs: this.recentRuns });
    } catch (error) {
      summary.errors.push(runError(error, "github_pr_review_history_write_failed"));
      summary.counts.errors = summary.errors.length;
    } finally {
      // IDs are diagnostic samples, never an unbounded queue dump or persisted history.
      const samples = [...summary.skipped, ...summary.reviewed,
        ...summary.observed.map((sessionId) => ({ sessionId, reason: "observed" }))].slice(0, 25);
      this.logger.info?.({ ...runCounts(summary), samples, errors: summary.errors.slice(0, 25) }, "github_pr_review.run");
    }
  }

  runWarnings() {
    const run = this.lastRun;
    return run && (run.consecutiveUpstreamUnavailableRuns > 2 || run.consecutivePreviewErrorRuns > 2) ? [{
      code: "github_pr_review_read_failures", severity: "warning",
      message: "GitHub PR review reads failed repeatedly; inspect poller logs and upstream access.",
      upstreamUnavailableCount: run.counts.upstreamUnavailable, previewErrorCount: run.counts.previewErrors,
      consecutiveUpstreamUnavailableRuns: run.consecutiveUpstreamUnavailableRuns,
      consecutivePreviewErrorRuns: run.consecutivePreviewErrorRuns
    }] : [];
  }

  getUpstreamHealth(now = new Date(), pendingCount) {
    const health = { ...this.githubUpstream };
    if (this.lastRun && pendingCount === 0) return { ...health, ok: true, state: "idle", lastError: null };
    if (health.state === "idle" && pendingCount > 0) {
      return { ...health, ok: false, state: "pending", lastError: "github_pending_first_poll" };
    }
    if (health.ok && health.state !== "idle" && now - Date.parse(health.lastSuccessAt) > this.intervalMs * 2) {
      return { ...health, ok: false, lastError: "github_read_stale" };
    }
    return health;
  }

  start() {
    if (!this.enabled || this.running) return;
    this.running = true;
    void this.schedulerLoop.runOnceAndSchedule();
  }
  stop() { this.running = false; this.schedulerLoop.stop(); }
}

function positive(value, fallback) { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : fallback; }

function boundedCode(code, fallback) {
  return typeof code === "string" && /^[a-z0-9_]{1,80}$/u.test(code) ? code : fallback;
}

function runError(error, fallback) {
  return { code: boundedCode(error?.code, fallback), message: String(error?.message ?? fallback).slice(0, 256) };
}

function runCounts(run) {
  return { runId: run.runId, startedAt: run.startedAt, finishedAt: run.finishedAt, counts: run.counts,
    skipReasons: run.skipReasons ?? {},
    consecutiveUpstreamUnavailableRuns: run.consecutiveUpstreamUnavailableRuns,
    consecutivePreviewErrorRuns: run.consecutivePreviewErrorRuns };
}

function completeGithubRead(upstream) {
  return upstream?.status === "verified" && !Object.values(upstream.partial ?? {}).includes("unavailable");
}

function publicGithubError(upstream) {
  if (upstream?.status === "verified") return "github_lookup_partial";
  return /^github_api_(?:[1-5]\d{2}|error)$/u.test(upstream?.reason ?? "")
    ? upstream.reason : "github_lookup_unavailable";
}

function pullEndpoint(url) {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/iu.exec(url);
  return match ? `/repos/${match[1]}/pulls/${match[2]}` : "/repos/{owner}/{repo}/pulls/{number}";
}

function isMissing(item) {
  return !item.previewError && item.upstream.status === "unavailable"
    && ["github_api_404", "github_api_410"].includes(item.upstream.reason);
}

function pollLookup({ githubLookup, evidence, checks }) {
  const repoError = evidence?.sourceRepoIdentity?.lookupFailureReason;
  // An optional name lookup can fail while the PR base proves identity.
  // Only a required repository read may override a complete PR read.
  if (completeGithubRead(githubLookup) && checks?.repoMatchMethod === "unknown" && repoError) {
    return { status: "unavailable", reason: repoError, endpoint: `/repos/${evidence.expectedRepo}` };
  }
  if (githubLookup?.status === "unavailable" && evidence?.repo && evidence.pullNumber) {
    return { ...githubLookup, endpoint: `/repos/${evidence.repo}/pulls/${evidence.pullNumber}` };
  }
  return githubLookup;
}
