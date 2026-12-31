import { ingestGithubIssues } from "../jobs/ingest-github-issues.js";
import {
  recordIngestSpecHashRefusal,
  recordIngestVerifierRefusal,
  recordLanePostingRefusal,
  upsertScheduledIngestedJob
} from "./ingested-job-upsert.js";
import {
  DEFAULT_MAINTAINER_DENYLIST,
  DEFAULT_OPEN_PR_CAP_PER_REPO,
  isGithubIssueRepoDenied,
  loadMaintainerDenylistRepos
} from "../core/maintainer-surface-policy.js";
import { GuardedSchedulerLoop, ingestionSchedulerOutcome, schedulerRunTimeoutMs } from "./guarded-scheduler-loop.js";
import { positiveGithubRepoId } from "../core/maintainer-repo-claim-cap.js";
import {
  getMaintainerRepoCooldown,
  incrementMaintainerRepoCooldownCounter,
  loadMaintainerRepoCooldownConfig,
  normalizeMaintainerRepoCooldownConfig,
  readCooldownDecision,
  recordMaintainerStopSignal
} from "../core/maintainer-repo-cooldown.js";

export class GithubIssueIngestionScheduler {
  constructor(platformService, eventBus = undefined, {
    enabled = false,
    dryRun = true,
    intervalMs = 15 * 60 * 1000,
    queries = [],
    minScore = 75,
    maxJobsPerRun = 2,
    maxJobsPerQuery = 2,
    maxOpenJobs = 20,
    openPrCap = DEFAULT_OPEN_PR_CAP_PER_REPO,
    denylistRepos = DEFAULT_MAINTAINER_DENYLIST,
    scanRepoPolicies = false,
    githubToken = undefined,
    retirementBatchSize = 10,
    retirementReadTimeoutMs = 3000,
    fetchImpl = fetch,
    logger = console,
    repoCooldown = undefined
  } = {}) {
    this.platformService = platformService;
    this.eventBus = eventBus;
    this.enabled = enabled;
    this.dryRun = dryRun;
    this.intervalMs = intervalMs;
    this.queries = queries;
    this.minScore = minScore;
    this.maxJobsPerRun = maxJobsPerRun;
    this.maxJobsPerQuery = maxJobsPerQuery;
    this.maxOpenJobs = maxOpenJobs;
    this.openPrCap = openPrCap;
    this.denylistRepos = denylistRepos;
    this.scanRepoPolicies = scanRepoPolicies;
    this.githubToken = githubToken;
    this.retirementBatchSize = Math.min(10, parsePositiveInt(retirementBatchSize, 10));
    this.retirementReadTimeoutMs = Math.min(3000, parsePositiveInt(retirementReadTimeoutMs, 3000));
    this.upstreamReads = new Map();
    this.upstreamReadSequence = 0;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.repoCooldown = normalizeMaintainerRepoCooldownConfig(
      repoCooldown ?? loadMaintainerRepoCooldownConfig(process.env)
    );
    this.timer = undefined;
    this.running = false;
    this.lastRun = undefined;
    this.schedulerLoop = new GuardedSchedulerLoop({
      host: this,
      name: "github-issue-ingestion-scheduler",
      intervalMs: this.intervalMs,
      runTimeoutMs: schedulerRunTimeoutMs(this.intervalMs),
      runOnce: (now) => this.runOnce(now),
      evaluateOutcome: (summary) => ingestionSchedulerOutcome(summary, {
        noInputReasons: ["no_queries_configured"],
        emptySourceState: "github_issue_queries_empty_repeated",
        emptySourceMessage: "Configured GitHub searches produced no eligible issues for three consecutive runs."
      }),
      logger: this.logger
    });
  }

  start() {
    if (!this.enabled || this.running) {
      return;
    }
    this.running = true;
    void this.runOnceAndSchedule();
  }

  stop() {
    this.running = false;
    this.schedulerLoop.stop();
  }

  async getStatus() {
    return {
      enabled: this.enabled,
      running: this.running,
      dryRun: this.dryRun,
      intervalMs: this.intervalMs,
      queryCount: this.queries.length,
      minScore: this.minScore,
      maxJobsPerRun: this.maxJobsPerRun,
      maxJobsPerQuery: this.maxJobsPerQuery,
      maxOpenJobs: this.maxOpenJobs,
      openPrCap: this.openPrCap,
      denylistRepoCount: this.denylistRepos.length,
      scanRepoPolicies: this.scanRepoPolicies,
      currentOpenJobs: this.countOpenGithubJobs(),
      lastRun: this.lastRun,
      ...this.schedulerLoop.getStatus()
    };
  }

  async runOnce(now = new Date()) {
    const startedAt = now.toISOString();
    const openGithubJobs = this.countOpenGithubJobs();
    const summary = {
      startedAt,
      finishedAt: undefined,
      dryRun: this.dryRun,
      openGithubJobs,
      candidateCount: 0,
      createdCount: 0,
      ingestRefusedSpecHashMismatchCount: 0,
      upstreamCheckedCount: 0,
      upstreamUnknownCount: 0,
      retiredCount: 0,
      wouldRetireCount: 0,
      skipped: [],
      errors: [],
      queries: []
    };

    if (!this.enabled) {
      summary.skipped.push({ reason: "disabled" });
      return this.finishRun(summary);
    }
    if (!this.queries.length) {
      summary.skipped.push({ reason: "no_queries_configured" });
      return this.finishWithRetirement(summary, now);
    }
    if (openGithubJobs >= this.maxOpenJobs) {
      summary.skipped.push({ reason: "max_open_jobs_reached", openGithubJobs, maxOpenJobs: this.maxOpenJobs });
      return this.finishWithRetirement(summary, now);
    }

    let remaining = Math.max(0, Math.min(this.maxJobsPerRun, this.maxOpenJobs - openGithubJobs));
    const seenSources = this.existingGithubIssueKeys();
    for (const query of this.queries) {
      if (remaining <= 0) break;
      const queryLimit = Math.min(remaining, this.maxJobsPerQuery);
      try {
        const result = await ingestGithubIssues({
          query,
          limit: queryLimit,
          minScore: this.minScore,
          githubToken: this.githubToken,
          fetchImpl: this.fetchImpl,
          maintainerPolicy: {
            denylistRepos: this.denylistRepos,
            scanRepoPolicies: this.scanRepoPolicies,
            openPrCap: this.openPrCap
          },
          logger: this.logger
        });
        summary.candidateCount += result.count;
        const querySummary = {
          query,
          candidates: result.count,
          created: 0,
          maxJobsPerQuery: queryLimit,
          skipped: []
        };
        querySummary.skipped.push(...(result.skippedDetails ?? []));
        await this.recordIngestStopSignals(result.skippedDetails ?? [], now);
        for (const job of result.jobs) {
          if (remaining <= 0) break;
          const sourceKey = githubIssueKey(job);
          if (sourceKey && seenSources.has(sourceKey)) {
            querySummary.skipped.push({ id: job.id, reason: "source_already_ingested" });
            continue;
          }
          if (this.platformService.getJobDefinition) {
            try {
              this.platformService.getJobDefinition(job.id);
              querySummary.skipped.push({ id: job.id, reason: "job_already_exists" });
              continue;
            } catch {
              // Missing jobs are expected and created below.
            }
          }
          let cooldownSkip = null;
          try {
            cooldownSkip = await this.maintainerRepoCooldownSkip(job, now);
          } catch {
            this.logger?.warn?.({
              event: "maintainer_repo_cooldown_counter_persist_failed",
              surface: "ingest",
              repoId: positiveGithubRepoId(job?.source?.githubRepoId)
            }, "maintainer_repo_cooldown_counter_persist_failed");
          }
          if (cooldownSkip) {
            querySummary.skipped.push(cooldownSkip);
            if (cooldownSkip.enforced) continue;
          }
          try {
            await upsertScheduledIngestedJob(this.platformService, job, { dryRun: this.dryRun, now });
          } catch (error) {
            if (recordLanePostingRefusal(summary, job, error)) continue;
            if (recordIngestSpecHashRefusal(summary, job, error)) continue;
            if (recordIngestVerifierRefusal(summary, job, error)) continue;
            throw error;
          }
          seenSources.add(sourceKey);
          querySummary.created += 1;
          summary.createdCount += 1;
          remaining -= 1;
          this.eventBus?.publish?.({
            id: `platform-github-ingest-${job.id}-${Date.now()}`,
            topic: "jobs.ingest.github",
            jobId: job.id,
            timestamp: new Date().toISOString(),
            data: {
              dryRun: this.dryRun,
              jobId: job.id,
              source: job.source
            }
          });
        }
        summary.queries.push(querySummary);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        summary.errors.push({ query, message });
        this.logger.warn?.({ query, err: error }, "github_ingest.run_failed");
      }
    }

    return this.finishWithRetirement(summary, now);
  }

  async recordIngestStopSignals(skippedDetails, now) {
    for (const detail of skippedDetails) {
      await this.recordOneIngestStopSignal(detail, now);
    }
  }

  async recordOneIngestStopSignal(detail, now) {
    if (detail?.reason !== "maintainer_stop_signal" || detail.escalates !== true) return;
    const stateStore = this.platformService?.stateStore;
    const repoId = positiveGithubRepoId(detail.repoId);
    const sources = Array.isArray(detail.stopSources) ? detail.stopSources : [];
    if (!repoId || sources.length === 0) {
      try {
        await incrementMaintainerRepoCooldownCounter(stateStore, "ambiguous", this.logger, {
          event: "maintainer_repo_cooldown_ambiguous",
          surface: "ingest",
          reason: "repo_unattributed"
        });
      } catch {
        this.logger?.warn?.({
          event: "maintainer_repo_cooldown_counter_persist_failed",
          surface: "ingest",
          reason: "repo_unattributed"
        }, "maintainer_repo_cooldown_counter_persist_failed");
      }
      return;
    }
    for (const source of sources) {
      try {
        await recordMaintainerStopSignal({
          stateStore,
          repoId,
          fullName: detail.repo,
          source,
          now,
          logger: this.logger
        });
      } catch {
        this.logger?.warn?.({
          event: "maintainer_repo_cooldown_observe_failed",
          repoId,
          code: "maintainer_repo_cooldown_observe_failed"
        }, "maintainer_repo_cooldown_observe_failed");
      }
    }
  }

  async maintainerRepoCooldownSkip(job, now) {
    const repoId = positiveGithubRepoId(job?.source?.githubRepoId);
    const stateStore = this.platformService?.stateStore;
    if (!repoId || typeof stateStore?.getServiceState !== "function") return null;
    let record;
    try {
      record = await getMaintainerRepoCooldown(stateStore, repoId);
    } catch {
      return null;
    }
    const decision = readCooldownDecision(record, now);
    if (!decision.active) return null;
    const entry = {
      id: job.id,
      repoId,
      reason: "maintainer_repo_cooldown",
      cooldownUntil: decision.cooldownUntil
    };
    if (this.repoCooldown.mode !== "enforce") {
      await incrementMaintainerRepoCooldownCounter(stateStore, "wouldRefuse", this.logger, {
        event: "maintainer_repo_cooldown_would_refuse",
        surface: "ingest",
        repoId,
        cooldownUntil: decision.cooldownUntil,
        reason: decision.reason
      });
      return { ...entry, wouldSkip: true, enforced: false };
    }
    return { ...entry, enforced: true };
  }

  async finishWithRetirement(summary, now) {
    // Lifecycle retirement hides future supply; it never deletes definitions or
    // mutates sessions. A worker's own merged PR may have closed the upstream.
    await this.retireDenylistedGithubJobs(summary, now);
    const listed = this.platformService.listJobs().filter((job) =>
      job.source?.type === "github_issue");
    const ids = new Set(listed.map(({ id }) => id));
    for (const id of this.upstreamReads.keys()) {
      if (!ids.has(id)) this.upstreamReads.delete(id);
    }
    // Least-recently-checked first: a capped pass must not starve the tail.
    listed.sort((a, b) => (this.upstreamReads.get(a.id)?.sequence ?? 0)
      - (this.upstreamReads.get(b.id)?.sequence ?? 0));
    for (const job of listed.slice(0, this.retirementBatchSize)) {
      const previous = this.upstreamReads.get(job.id);
      const read = { sequence: ++this.upstreamReadSequence, etag: previous?.etag };
      this.upstreamReads.set(job.id, read);
      summary.upstreamCheckedCount += 1;
      let upstream;
      try {
        upstream = await this.readUpstreamIssue(job, previous);
        read.etag = upstream.etag;
        read.state = upstream.state;
        read.closeReason = upstream.closeReason;
      } catch {
        // An outage, rate limit, malformed body or timeout is not a closed issue.
        // Drop the cached validator after an unknown read; next tick asks afresh.
        read.etag = undefined;
        summary.upstreamUnknownCount += 1;
        this.logger.warn?.({ jobId: job.id }, "catalogue.upstream_unknown");
        continue;
      }
      if (upstream.state !== "closed") continue;
      if (this.dryRun) {
        summary.wouldRetireCount += 1;
        continue;
      }
      const data = { jobId: job.id, repo: job.source.repo, issueNumber: job.source.issueNumber,
        closeReason: upstream.closeReason };
      try {
        await this.platformService.updateJobLifecycle(job.id, {
          action: "archive", reason: `upstream_closed:${upstream.closeReason}`
        });
        summary.retiredCount += 1;
        this.eventBus?.publish?.({ id: `catalogue-upstream-retired-${job.id}-${now.getTime()}`,
          topic: "catalogue.upstream_retired", jobId: job.id, timestamp: now.toISOString(), data });
        this.logger.info?.(data, "catalogue.upstream_retired");
      } catch (error) {
        summary.errors.push({ jobId: job.id, message: "upstream_retirement_failed" });
        this.logger.warn?.({ jobId: job.id, err: error }, "catalogue.upstream_retirement_failed");
      }
    }
    return this.finishRun(summary);
  }

  async retireDenylistedGithubJobs(summary, now) {
    const listed = this.platformService.listJobs().filter((job) =>
      isGithubIssueRepoDenied(job, this.denylistRepos));
    for (const job of listed) {
      if (this.dryRun) {
        summary.wouldRetireCount += 1;
        continue;
      }
      const data = {
        jobId: job.id,
        repo: job.source.repo,
        issueNumber: job.source.issueNumber,
        closeReason: "repo_denylisted"
      };
      try {
        await this.platformService.updateJobLifecycle(job.id, {
          action: "archive",
          reason: "repo_denylisted"
        });
        summary.retiredCount += 1;
        this.eventBus?.publish?.({
          id: `catalogue-denylist-retired-${job.id}-${now.getTime()}`,
          topic: "catalogue.upstream_retired",
          jobId: job.id,
          timestamp: now.toISOString(),
          data
        });
        this.logger.info?.(data, "catalogue.denylist_retired");
      } catch (error) {
        summary.errors.push({ jobId: job.id, message: "denylist_retirement_failed" });
        this.logger.warn?.({ jobId: job.id, err: error }, "catalogue.denylist_retirement_failed");
      }
    }
  }

  async readUpstreamIssue(job, previous) {
    const { repo, issueNumber } = job.source;
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repo) || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      throw new Error("invalid_upstream_reference");
    }
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        (async () => {
          const response = await this.fetchImpl(`https://api.github.com/repos/${repo}/issues/${issueNumber}`, {
            signal: controller.signal,
            headers: { Accept: "application/vnd.github+json",
              ...(this.githubToken ? { Authorization: `Bearer ${this.githubToken}` } : {}),
              ...(previous?.etag ? { "If-None-Match": previous.etag } : {}) }
          });
          if (response.status === 304 && previous?.etag && previous?.state) return previous;
          if (response.status !== 200) throw new Error("upstream_unknown");
          const body = await response.json();
          if (body?.state !== "open" && body?.state !== "closed") throw new Error("upstream_unknown");
          return { state: body.state, closeReason: typeof body.state_reason === "string" ? body.state_reason : "unspecified",
            etag: response.headers?.get?.("etag") };
        })(),
        new Promise((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("upstream_timeout")); }, this.retirementReadTimeoutMs);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async runOnceAndSchedule() {
    return this.schedulerLoop.runOnceAndSchedule();
  }

  finishRun(summary) {
    summary.finishedAt = new Date().toISOString();
    this.lastRun = summary;
    return summary;
  }

  countOpenGithubJobs() {
    return this.platformService.listJobs()
      .filter((job) => job.source?.type === "github_issue")
      .filter((job) => !job.recurring)
      .length;
  }

  existingGithubIssueKeys() {
    return new Set(
      this.platformService.listJobs()
        // Legacy report-only definitions for the same issue must not suppress
        // their immutable-ID github_pr replacements during this migration.
        .filter((job) => job.verifierMode === "github_pr")
        .map((job) => githubIssueKey(job))
        .filter(Boolean)
    );
  }
}

export function loadGithubIssueIngestionConfig(env = process.env) {
  const queries = parseQueries(env.GITHUB_INGEST_QUERIES_JSON ?? env.GITHUB_INGEST_QUERIES);
  return {
    enabled: parseBooleanEnv(env.GITHUB_INGEST_ENABLED),
    dryRun: env.GITHUB_INGEST_DRY_RUN === undefined ? true : parseBooleanEnv(env.GITHUB_INGEST_DRY_RUN),
    intervalMs: parsePositiveInt(env.GITHUB_INGEST_INTERVAL_MS, 15 * 60 * 1000),
    queries,
    minScore: parsePositiveInt(env.GITHUB_INGEST_MIN_SCORE, 75),
    maxJobsPerRun: parsePositiveInt(env.GITHUB_INGEST_MAX_JOBS_PER_RUN, 2),
    maxJobsPerQuery: parsePositiveInt(env.GITHUB_INGEST_MAX_JOBS_PER_QUERY, 2),
    maxOpenJobs: parsePositiveInt(env.GITHUB_INGEST_MAX_OPEN_JOBS, 20),
    openPrCap: parsePositiveInt(env.MAINTAINER_OPEN_PR_CAP ?? env.GITHUB_INGEST_OPEN_PR_CAP, DEFAULT_OPEN_PR_CAP_PER_REPO),
    denylistRepos: loadMaintainerDenylistRepos(env),
    scanRepoPolicies: parseBooleanEnv(env.GITHUB_INGEST_POLICY_SCAN_ENABLED),
    githubToken: env.GITHUB_TOKEN?.trim() || undefined
  };
}

function githubIssueKey(job) {
  const source = job?.source;
  if (source?.type !== "github_issue" || !source.repo || !source.issueNumber) {
    return undefined;
  }
  return `${String(source.repo).toLowerCase()}#${Number(source.issueNumber)}`;
}

function parseQueries(raw) {
  if (!raw || typeof raw !== "string") {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((query) => String(query).trim()).filter(Boolean);
    }
  } catch {
    // Fall through to newline/comma parsing.
  }
  return raw
    .split(/\n|,/u)
    .map((query) => query.trim())
    .filter(Boolean);
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function parseBooleanEnv(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return false;
  }
  return ["1", "true", "yes", "on"].includes(String(raw).trim().toLowerCase());
}
