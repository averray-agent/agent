import { getCatalogueDailyBudgetStatusSafely } from "./catalogue-daily-budget.js";
import { createStateStore } from "./state-store.js";
import { matchesPublicJobId } from "./public-job-identity.js";
import { createGithubAuthorsProvider } from "../services/github-author-visibility.js";
import { requireJobSnapshot } from "./job-snapshot.js";
import { githubPrWorkerDefinition, isGithubPrJob } from "./github-pr-worker-contract.js";
import {
  buildAverrayDisclosureFooter,
  buildAverrayDisclosureRequirement,
  inspectAverrayClaimantBinding,
  isGithubIssueRepoDenied,
  loadMaintainerDenylistRepos
} from "./maintainer-surface-policy.js";
import { loadMaintainerRepoClaimCapConfig } from "./maintainer-repo-claim-cap.js";
import {
  clearMaintainerRepoCooldown,
  loadMaintainerRepoCooldownConfig
} from "./maintainer-repo-cooldown.js";
import { readGithubPrSelfMergeStatus } from "./github-claim-guardrails.js";
import { assertIngestedVerifierClassReward } from "./verifier-class-rewards.js";
import { AccountMutationService } from "./account-mutation-service.js";
import { JobCatalogService, explainEligibilityFromPreflight } from "./job-catalog-service.js";
import { CatalogueMutations } from "./catalogue-mutations.js";
import {
  JobExecutionService,
  normalizeSubmitPayloadShape,
  validateSubmissionContract
} from "./job-execution-service.js";
import { VerificationIngestionService } from "../services/verification-ingestion-service.js";
import { ConfigError, ConflictError, InsufficientLiquidityError, NotFoundError, ValidationError } from "./errors.js";
import { normalizeSubmission } from "./submission.js";
import { buildPlatformCapabilities } from "./discovery-manifest.js";
import {
  EXTERNAL_SCHEMA_EIP712_VERSION,
  getBuiltinJobSchema,
  getRegisteredJobSchemaRegistration
} from "./job-schema-registry.js";
import {
  buildSessionLifecycle,
  getSessionStateMachineDefinition
} from "./session-state-machine.js";
import {
  buildChildJobTimelineEntry,
  buildChildSessionTimelineEntry,
  buildDerivativeJobTimelineEntry,
  buildEventBusTimelineEntry,
  buildJobStateTimelineEntry,
  buildSessionTimelineEntries,
  buildVerificationTimelineEntry,
  compareTimelineEntries
} from "./platform-timeline.js";
import {
  buildProviderOperations,
  PROVIDER_STATUS_FALLBACK,
  sanitizeProviderOperations
} from "./provider-operations-status.js";
import {
  buildSubmissionValidationContract,
  decimalToBaseUnits,
  formatBaseUnits,
  getTreasuryPolicyStatusSafely,
  getXcmBalanceObserverStatusSafely,
  getXcmObservationRelayStatusSafely,
  getXcmSettlementWatcherStatusSafely,
  minBalanceRawForAsset,
  sumSubJobRewards,
  validationPathFromError
} from "./platform-service-helpers.js";
import {
  countClaimedSessions,
  DEFAULT_ONBOARDING_WAIVER_CLAIM_COUNT,
  resolveClaimEconomicsDecision
} from "./claim-economics.js";
import { claimStatusFields, isTerminalSession, summarizeJobClaimState } from "./claim-state.js";
import { capabilityMatrix } from "../auth/capabilities.js";
import { normalizeAssetSymbol } from "./assets.js";
import { collectGithubOperatorStatus } from "./github-operator-helper.js";
import { collectHostDiagnostics } from "./host-diagnostics.js";
import { registerExternalSchema, validateSubmissionAgainstRegisteredSchema } from "../services/schema-registry.js";
import { applyIngestionOnboardingWaiverPolicy, resolveOnboardingInventoryHealth } from "./onboarding-inventory.js";
import { LANE_SCHEDULER_HEADROOM_RESERVED } from "./catalogue-lane-discipline.js";
import { assertIngestedCatalogVerifierCanReject } from "./catalog-verifier-integrity.js";
import {
  EXTERNAL_JOB_DELISTED_REASON,
  isExternalJob
} from "./external-job-lifecycle.js";
import { inspectClaimJobDefinitionIntegrity } from "./claim-job-integrity.js";
import { hashCanonicalContent } from "./canonical-content.js";
import { verificationDepthForJob } from "./verification-depth.js";
import {
  evaluateDesignatedClaimant,
  isDesignatedJob,
  restrictDesignatedJobForPublic
} from "./designated-claimants.js";
import { buildEligibilityProgression } from "./worker-progression.js";
import {
  projectExternalPostingClaimability,
  externalPostingObservation,
  sweepExternalPostingClaimability
} from "./external-posting-claimability.js";

const TIMELINE_VERSION = "v2";
export const INGEST_REFUSED_SPEC_HASH_MISMATCH = "ingest_refused_spec_hash_mismatch";

const STARTER_REPUTATION = {
  skill: 0,
  reliability: 0,
  economic: 0,
  tier: "starter"
};

export class PlatformService {
  constructor(
    jobs,
    profiles,
    accounts,
    reputations,
    blockchainGateway = undefined,
    stateStore = createStateStore(),
    eventBus = undefined,
    recurringScheduler = undefined,
    onboardingSubsidyBudget = undefined,
    workerExposurePolicy = undefined,
    workerDailyExposurePolicy = undefined,
    catalogueDailyBudget = undefined,
    depositClaimPriorityPolicy = undefined
  ) {
    this.jobs = jobs;
    this.profiles = profiles;
    this.accounts = accounts;
    this.reputations = reputations;
    this.blockchainGateway = blockchainGateway;
    this.stateStore = stateStore;
    this.eventBus = eventBus;
    this.recurringScheduler = recurringScheduler;
    this.onboardingSubsidyBudget = onboardingSubsidyBudget;
    this.workerExposurePolicy = workerExposurePolicy;
    this.workerDailyExposurePolicy = workerDailyExposurePolicy;
    this.catalogueDailyBudget = catalogueDailyBudget;
    this.depositClaimPriorityPolicy = depositClaimPriorityPolicy;
    this.maintainerDenylistRepos = loadMaintainerDenylistRepos(process.env);
    this.workerProgressionService = undefined;
    this.catalogueLaneDiscipline = undefined;
    this.githubIssueIngestionScheduler = undefined;
    this.wikipediaMaintenanceIngestionScheduler = undefined;
    this.osvAdvisoryIngestionScheduler = undefined;
    this.openDataIngestionScheduler = undefined;
    this.standardsSpecIngestionScheduler = undefined;
    this.openApiSpecIngestionScheduler = undefined;
    this.jobSpecHashSweeper = undefined;
    this.jobStaleSweeper = undefined;
    this.xcmSettlementWatcher = undefined;
    this.xcmBalanceObserver = undefined;
    this.bankXcmRuntime = undefined;
    this.bankXcmDispatcher = undefined;
    this.xcmObservationRelay = undefined;
    this.upstreamStatusPoller = undefined;
    this.bootstrapSelfReportScheduler = undefined;
    this.submittedJobAutoVerifier = undefined;
    this.firstExternalAgentAlert = undefined;
    this.rewardBankHealthProvider = undefined;
    this.firstWithdrawalGasGrantStatusProvider = undefined;
    this.externalPostingClaimability = new Map();
    this.listingEvidence = new Map();
    this.externalPostingRefreshes = new Map();
    this.externalPostingClaimabilitySweep = {
      candidateCount: 0,
      legacyUnclaimableCount: 0
    };
    // Opt-in: pre-fund auto-ingested job rewards on-chain at ingestion time so a
    // job is genuinely funded before it is advertised claimable. Set in bootstrap
    // from INGESTION_PREFUND_ENABLED. Testnet-only is an operational invariant.
    this.prefundIngestedJobs = false;

    this.accountMutationService = new AccountMutationService(
      this.accounts,
      this.blockchainGateway,
      this.getAccountSummary.bind(this)
    );
    this.jobCatalogService = new JobCatalogService(
      this.jobs,
      this.profiles,
      this.getAccountSummary.bind(this),
      this.getReputation.bind(this),
      this.getDefaultClaimStakeBps.bind(this),
      this.getClaimEconomicsPreview.bind(this)
    );
    this.catalogueMutations = new CatalogueMutations(this.jobCatalogService, this.stateStore);
    this.catalogueDailyBudget?.newcomerHolds?.attachRuntime?.({
      eventBus: this.eventBus,
      workerExposurePolicy: this.workerExposurePolicy,
      getJobDefinition: this.getJobDefinition.bind(this),
      newcomerBudgetRaw: this.catalogueDailyBudget.newcomerUnits
    });
    this.jobExecutionService = new JobExecutionService(
      this.stateStore,
      this.blockchainGateway,
      this.getJobDefinition.bind(this),
      this.eventBus,
      this.accountMutationService,
      this.getDefaultClaimStakeBps.bind(this),
      this.getClaimableJobDefinition.bind(this),
      this.getClaimEconomicsConfig.bind(this),
      {
        onboardingSubsidyBudget: this.onboardingSubsidyBudget,
        workerExposurePolicy: this.workerExposurePolicy,
        workerDailyExposurePolicy: this.workerDailyExposurePolicy,
        catalogueDailyBudget: this.catalogueDailyBudget,
        depositClaimPriorityPolicy: this.depositClaimPriorityPolicy,
        repoClaimCap: loadMaintainerRepoClaimCapConfig(process.env),
        repoCooldown: loadMaintainerRepoCooldownConfig(process.env),
        denylistRepos: this.maintainerDenylistRepos
      }
    );
    this.verificationIngestionService = new VerificationIngestionService(
      this.stateStore,
      this.eventBus,
      this.getJobDefinition.bind(this),
      this.logger,
      { blockchainGateway: this.blockchainGateway }
    );
  }

  getPlatformCapabilities({ chainId = undefined } = {}) {
    return buildPlatformCapabilities({ chainId });
  }

  getSessionStateMachine() {
    return {
      timelineVersion: TIMELINE_VERSION,
      statuses: getSessionStateMachineDefinition()
    };
  }

  setWorkerProgressionService(service) {
    this.workerProgressionService = service;
  }

  async getWorkerProgression(wallet, options = {}) {
    return this.workerProgressionService?.getProgression(wallet, options);
  }

  async getWorkerProgressionSafely(wallet, options = {}) {
    try {
      return await this.getWorkerProgression(wallet, options);
    } catch (error) {
      this.logger?.warn?.(
        { wallet, error: error?.message ?? String(error) },
        "worker_progression.read_failed"
      );
      return undefined;
    }
  }

  listJobs(options = {}) {
    return this.jobCatalogService.listJobs(options);
  }

  /**
   * Same as `listJobs`, but joins active-session state onto each row.
   *
   * Today the catalog stores immutable job documents — claiming a job
   * only writes a Session into the state store, never mutates the job
   * itself. That left the public `/jobs` feed with `state`,
   * `claimedBy`, and `sessionId` permanently null even after a worker
   * had locked a job in. The operator queue + ready-to-claim cards
   * also rendered claimed jobs as still claimable.
   *
   * Joining sessions on read keeps the catalog clean and fixes the
   * surface in one place: any list endpoint that wants run-state
   * visibility calls this method instead of `listJobs`.
   */
  async listJobsWithSessions(options = {}) {
    const {
      wallet,
      jobId,
      currentWallet,
      now = new Date(),
      includeDesignatedClaimants = false,
      ...catalogOptions
    } = options;
    const jobs = this.jobCatalogService.listJobs({ ...catalogOptions, now })
      .filter((job) => !jobId || matchesPublicJobId(job, jobId))
      .filter((job) => catalogOptions.includeArchived || !this.isPublicGithubIssueDenied(job));
    await this.refreshExternalPostingClaimability(jobs, { replace: !jobId });
    const rewardBank = jobs.length > 0
      ? await this.resolveRewardBankHealthForClaimability(now)
      : undefined;
    const attached = await Promise.all(
      jobs.map((job) => this.attachClaimState(job, {
        wallet: currentWallet ?? wallet,
        rewardBank,
        now,
        externalClaimabilityRefreshed: true
      }))
    );
    return includeDesignatedClaimants
      ? attached
      : attached.map(restrictDesignatedJobForPublic);
  }

  /**
   * Add serving-only trust metadata. This projection is deliberately kept out
   * of JobCatalogService so neither curated nor external specHash preimages
   * acquire presentation fields.
   */
  async addListingSecurityMetadata(jobs) {
    const rows = Array.isArray(jobs) ? jobs : [jobs];
    const projected = await Promise.all(rows.map((job) => this.addJobListingSecurityMetadata(job)));
    return Array.isArray(jobs) ? projected : projected[0];
  }

  async addJobListingSecurityMetadata(job) {
    const external = isExternalJob(job);
    let draft;
    if (external && typeof this.stateStore.getExternalJobDraftByJobId === "function") {
      draft = await this.stateStore.getExternalJobDraftByJobId(job.id).catch(() => undefined);
    }
    let liveJob;
    if (
      typeof this.blockchainGateway?.getJob === "function"
      && this.blockchainGateway?.isEnabled?.()
      && (!external || !draft?.specHash || !draft?.wallet)
    ) {
      liveJob = this.externalPostingClaimability.get(job.id)?.liveJob
        ?? await this.readListingEvidence(job.id);
    }

    const posterAddress = firstRecordedAddress(
      draft?.wallet,
      job?.source?.poster?.wallet,
      job?.poster?.wallet,
      job?.funding?.wallet,
      liveJob?.poster
    );
    const committedSpecHash = firstRecordedSpecHash(draft?.specHash, liveJob?.specHash);
    // Never label a locally recomputed candidate as the committed hash. The
    // chain (or the hash-pinned external draft) is the provenance authority.
    const specHash = committedSpecHash ?? null;
    const firstSeenAt = draft?.createdAt
      ?? job?.lifecycle?.createdAt
      ?? job?.source?.poster?.fundedAt
      ?? null;
    const postingRoute = external
      ? draft?.fundingRail === "x402" || job?.source?.fundingRail === "x402"
        ? "external-x402"
        : "external-direct-hub"
      : "curated";
    const verificationDepth = verificationDepthForJob(job);

    return {
      ...job,
      ...(verificationDepth ? { verificationDepth } : {}),
      listingStatus: job.claimable === false ? "not_claimable" : "listed",
      contentTrust: external ? "external-unreviewed" : "operator-curated",
      provenance: {
        posterAddress,
        posterTier: external ? "external-self-serve" : "operator-curated",
        postingRoute,
        firstSeenAt,
        specHash
      }
    };
  }

  setRewardBankHealthProvider(provider) {
    this.rewardBankHealthProvider = typeof provider === "function" ? provider : undefined;
  }

  setFirstWithdrawalGasGrantStatusProvider(provider) {
    this.firstWithdrawalGasGrantStatusProvider = provider;
  }

  setCatalogueLaneDiscipline(discipline) {
    this.catalogueLaneDiscipline = discipline;
  }

  async resolveRewardBankHealthForClaimability(now = new Date()) {
    if (
      !this.blockchainGateway?.isEnabled?.()
      || typeof this.rewardBankHealthProvider !== "function"
    ) {
      return undefined;
    }
    try {
      return await this.rewardBankHealthProvider();
    } catch (error) {
      return {
        liquid: null,
        liquidRaw: null,
        decimals: 6,
        asOf: now.toISOString(),
        readable: false,
        stale: true,
        source: "agent_account_position",
        error: error?.code ?? error?.message ?? "read_failed"
      };
    }
  }

  createJob(input) {
    const created = this.jobCatalogService.createJob(input);
    try {
      this.validateJobRewardMinBalance(created);
      return created;
    } catch (error) {
      this.jobCatalogService.removeJob(created.id);
      throw error;
    }
  }

  createExternalJobProjection(draft, confirmation) {
    const existing = this.jobs.find((job) => job.id === draft?.jobId);
    if (existing) {
      if (
        existing?.source?.type === "external"
        && String(existing?.poster?.wallet ?? "").toLowerCase()
          === String(draft?.wallet ?? "").toLowerCase()
      ) {
        return existing;
      }
      throw new ConflictError(
        `Job already exists outside the external projection: ${draft?.jobId}`,
        "external_job_projection_conflict"
      );
    }

    const poster = {
      wallet: String(draft.wallet).toLowerCase(),
      fundedAt: confirmation.fundedAt,
      txHash: confirmation.txHash,
      blockNumber: String(confirmation.blockNumber)
    };
    const declaredSource = draft.definition?.source;
    const created = this.createJob({
      ...draft.definition,
      // External volume is poster-funded business, not curated onboarding
      // inventory. Keep this enforcement at projection time as a second gate
      // even when a legacy or hand-built quote carries unsafe flags.
      requiresSponsoredGas: false,
      onboardingWaiverEligible: false,
      id: draft.jobId,
      source: {
        type: "external",
        poster,
        fundingRail: draft.fundingRail ?? "direct_hub",
        ...(declaredSource ? { declared: declaredSource } : {})
      },
      lifecycle: {
        status: "open",
        createdAt: confirmation.fundedAt,
        updatedAt: confirmation.fundedAt
      }
    });

    created.poster = poster;
    created.funding = {
      source: draft.fundingRail === "x402" ? "external_x402" : "external_escrow",
      rail: draft.fundingRail ?? "direct_hub",
      state: "funded",
      asset: created.rewardAsset,
      amount: created.rewardAmount,
      fundedAt: confirmation.fundedAt,
      txHash: confirmation.txHash,
      blockNumber: String(confirmation.blockNumber)
    };
    created.opsReserve = Number(draft.definition?.opsReserve ?? 0);
    created.contingencyReserve = Number(draft.definition?.contingencyReserve ?? 0);
    if (draft.definition?.input !== undefined) {
      created.input = JSON.parse(JSON.stringify(draft.definition.input));
    }
    return created;
  }

  async createAdminJob(input, { posterWallet = undefined } = {}) {
    assertIngestedVerifierClassReward(input, this.verifierClassRewards);
    assertIngestedCatalogVerifierCanReject(input);
    const jobInput = await this.withRegisteredExternalSchema(input);
    const action = async () => {
      this.catalogueMutations.assertCanIngest(jobInput);
      const created = this.createJob(jobInput);
      try {
        await this.reserveRecurringTemplateFunding(created, posterWallet);
        await this.catalogueMutations.persistOperator(created);
        return created;
      } catch (error) {
        this.jobCatalogService.removeJob(created.id);
        throw error;
      }
    };
    return this.catalogueLaneDiscipline?.post
      ? this.catalogueLaneDiscipline.post(jobInput, action, { origin: "operator" })
      : action();
  }

  async createOperatorImportedJob(input) {
    this.catalogueMutations.assertCanIngest(input);
    const created = this.createJob(input);
    try {
      await this.catalogueMutations.persistOperator(created);
      return created;
    } catch (error) {
      this.jobCatalogService.removeJob(created.id);
      throw error;
    }
  }

  hydrateCatalogue() {
    return this.catalogueMutations.hydrate();
  }

  /**
   * Create an auto-ingested job and, when prefunding is enabled, escrow its
   * reward on-chain immediately by reusing the idempotent gateway.ensureJob.
   * This makes the job genuinely funded before discovery can advertise it
   * claimable. A funding shortfall (e.g. the backend signer is short on a
   * settlement asset that cannot be auto-minted) is the expected steady state
   * until liquidity is topped up out-of-band — it must NEVER abort the ingest
   * run, so the job is kept and stamped funding.state="pending"; the discovery
   * gate (summarizeJobClaimState) then keeps it out of the claimable set.
   */
  async createIngestedJob(input, options = {}) {
    const now = options.now ?? new Date();
    const created = await this.upsertIngestedJob(input, options);
    if (!this.shouldPrefundIngestedJobs()) {
      return created;
    }
    try {
      // claimStake 0: the worker funds their own claim stake at claim time;
      // here we only escrow the reward (totalRequired = rewardAmount).
      await this.blockchainGateway.ensureJob(created, created.id, 0);
      created.funding = {
        source: "ingestion_prefund",
        state: "funded",
        asset: created.rewardAsset,
        amount: created.rewardAmount,
        fundedAt: now.toISOString()
      };
      this.publishIngestionPrefundEvent(created, "funded");
    } catch (error) {
      created.funding = {
        source: "ingestion_prefund",
        state: "pending",
        asset: created.rewardAsset,
        amount: created.rewardAmount,
        reason: error?.code ?? "prefund_failed",
        attemptedAt: now.toISOString()
      };
      this.publishIngestionPrefundEvent(created, "pending", error);
    }
    await this.catalogueMutations.persistIngestedState(created);
    return created;
  }

  async upsertIngestedJob(input, options = {}) {
    assertIngestedVerifierClassReward(input, this.verifierClassRewards);
    this.catalogueMutations.assertCanIngest(input);
    assertIngestedCatalogVerifierCanReject(input);
    const now = options.now ?? new Date();
    const compatibleDefinitions = Array.isArray(options.compatibleDefinitions)
      ? options.compatibleDefinitions
      : [];
    const targetJobId = this.jobCatalogService.normalizeId(input?.id);
    const existing = this.jobs.find((job) => job.id === targetJobId);
    const prepared = applyIngestionOnboardingWaiverPolicy({
      ...input,
      ...(existing?.lifecycle && input?.lifecycle === undefined
        ? { lifecycle: existing.lifecycle }
        : {})
    });
    const candidate = this.jobCatalogService.normalizeJobInput(prepared);
    this.validateJobRewardMinBalance(candidate);
    // Serialize the final write with lifecycle mutations and recheck retirement:
    // an archive can finish while the chain specHash read is in flight.
    const commit = (definition) => this.catalogueMutations.commitIngest(definition);

    if (!this.blockchainGateway?.isEnabled?.()) {
      return commit(prepared);
    }

    const live = Object.hasOwn(options, "liveJob")
      ? options.liveJob
      : await this.blockchainGateway.getJob(candidate.id);
    if (Number(live?.state ?? 0) === 0) {
      return commit(prepared);
    }

    const committedSpecHash = normalizeSpecHash(live?.specHash);
    const candidateSpecHash = hashCanonicalContent(
      this.jobCatalogService.withLifecycle(candidate, now)
    );
    if (committedSpecHash && candidateSpecHash === committedSpecHash) {
      return commit(prepared);
    }

    // Posting migrations may name exact historical definitions. They only
    // hydrate when one independently reproduces the immutable chain hash;
    // an approximate or unrelated fallback still takes the drift path below.
    for (const compatibleInput of compatibleDefinitions) {
      const compatiblePrepared = applyIngestionOnboardingWaiverPolicy(compatibleInput);
      const compatible = this.jobCatalogService.normalizeJobInput(compatiblePrepared);
      if (compatible.id !== candidate.id) continue;
      this.validateJobRewardMinBalance(compatible);
      const compatibleSpecHash = hashCanonicalContent(
        this.jobCatalogService.withLifecycle(compatible, now)
      );
      if (committedSpecHash && compatibleSpecHash === committedSpecHash) {
        return commit(compatiblePrepared);
      }
    }

    const servedSpecHash = existing
      ? hashCanonicalContent(this.jobCatalogService.withLifecycle(existing, now))
      : undefined;
    const detectedAt = now.toISOString();
    const details = {
      jobId: candidate.id,
      committedSpecHash: committedSpecHash ?? null,
      candidateSpecHash,
      servedSpecHash: servedSpecHash ?? null,
      servedDefinitionRetained: Boolean(existing),
      legacyDrift: !existing || servedSpecHash !== committedSpecHash,
      detectedAt,
      recovery: "operator_tombstone_rescue_after_review_window"
    };

    if (details.legacyDrift) {
      this.catalogueMutations.assertCanIngest(input);
      if (!existing) {
        this.jobCatalogService.upsertJob(prepared);
      }
      this.jobCatalogService.markSpecHashDrift(candidate.id, details);
    }

    throw new ConflictError(
      `Ingestion refused to overwrite ${candidate.id}: the refreshed definition does not reproduce its on-chain specHash.`,
      INGEST_REFUSED_SPEC_HASH_MISMATCH,
      details
    );
  }

  markJobSpecHashDrift(jobId, details) {
    return this.jobCatalogService.markSpecHashDrift(jobId, details);
  }

  shouldPrefundIngestedJobs() {
    return this.prefundIngestedJobs === true
      && Boolean(this.blockchainGateway?.isEnabled?.());
  }

  publishIngestionPrefundEvent(job, state, error = undefined) {
    this.eventBus?.publish?.({
      topic: state === "funded"
        ? "funding.ingestion_prefund_funded"
        : "funding.ingestion_prefund_pending",
      jobId: job.id,
      // "pending" is a normal, expected outcome (signer short of liquidity) —
      // emit it at info severity, not as an error.
      severity: "info",
      data: {
        jobId: job.id,
        state,
        asset: job.rewardAsset,
        amount: job.rewardAmount,
        source: job.source,
        ...(error ? { reason: error?.code ?? "prefund_failed" } : {})
      }
    });
  }

  async withRegisteredExternalSchema(input = {}) {
    if (!input?.externalSchema) {
      return input;
    }
    const outputSchemaRef = String(input.outputSchemaRef ?? `schema://jobs/${input.category}-output`).trim();
    const existingTrustPolicy = input.schemaTrustPolicy && typeof input.schemaTrustPolicy === "object"
      ? input.schemaTrustPolicy
      : {};
    const trustedIssuers = Array.isArray(existingTrustPolicy.trustedIssuers)
      ? existingTrustPolicy.trustedIssuers
      : [];
    const external = input.externalSchema;
    const signingDomain = this.blockchainGateway?.isEnabled?.() && this.blockchainGateway?.getExternalSchemaSigningDomain
      ? await this.blockchainGateway.getExternalSchemaSigningDomain()
      : undefined;
    const registration = await registerExternalSchema({
      schemaHash: external.schemaHash,
      schemaUrl: external.schemaUrl,
      schemaIssuer: external.schemaIssuer,
      signature: external.signature ?? external.schemaSignature,
      jobId: input.id,
      chainId: signingDomain?.chainId ?? external.chainId,
      verifyingContract: signingDomain?.verifyingContract ?? external.verifyingContract,
      schemaRef: outputSchemaRef,
      trustedIssuers,
      isTrustedIssuer: this.blockchainGateway?.isEnabled?.() && this.blockchainGateway?.isTrustedSchemaIssuer
        ? (issuer) => this.blockchainGateway.isTrustedSchemaIssuer(issuer)
        : undefined
    });

    return {
      ...input,
      outputSchemaRef,
      schemaTrustPolicy: {
        ...existingTrustPolicy,
        trustedIssuers: [...new Set([...trustedIssuers, registration.schemaIssuer])]
      },
      schemaRegistrations: [
        ...(Array.isArray(input.schemaRegistrations) ? input.schemaRegistrations : []),
        registration
      ]
    };
  }

  updateJobLifecycle(jobId, patch = {}, adminWallet) {
    return this.catalogueMutations.updateLifecycle(jobId, patch, fields =>
      this.logger?.info({ ...fields, adminWallet }, "catalogue.retirement_tombstone"));
  }

  getJobLifecycleSummary() {
    const summary = this.jobCatalogService.getJobLifecycleSummary();
    for (const [jobId, observation] of this.externalPostingClaimability) {
      if (!observation.blocksClaim) continue;
      const job = this.jobs.find((candidate) => candidate.id === jobId);
      if (job && this.jobCatalogService.isClaimableJob(job) && !isDesignatedJob(job)) {
        summary.claimable = Math.max(0, summary.claimable - 1);
      }
    }
    return summary;
  }

  getExternalPostingClaimabilitySweep() {
    return { ...this.externalPostingClaimabilitySweep };
  }

  getRecurringTemplateStatus() {
    return this.jobCatalogService.getRecurringTemplateStatus();
  }

  fireRecurringJob(templateId, options = {}) {
    const action = () => this.jobCatalogService.fireRecurringJob(templateId, options);
    if (!this.catalogueLaneDiscipline?.post) return action();
    const firedAt = options.firedAt ?? new Date();
    const candidate = this.jobCatalogService.getRecurringPostingCandidate(templateId, { firedAt });
    return this.catalogueLaneDiscipline.post(candidate, action, { now: firedAt, origin: options.origin ?? "operator" });
  }

  pauseRecurringTemplate(templateId) {
    return this.jobCatalogService.pauseRecurringTemplate(templateId);
  }

  resumeRecurringTemplate(templateId) {
    return this.jobCatalogService.resumeRecurringTemplate(templateId);
  }

  async runBootstrapSelfReport({ now = new Date() } = {}) {
    if (!this.bootstrapSelfReportScheduler?.runOnce) {
      throw new ValidationError("Bootstrap self-report scheduler is not initialised.");
    }
    const result = await this.bootstrapSelfReportScheduler.runOnce(now);
    const bootstrapSelfReport = await this.bootstrapSelfReportScheduler.getStatus?.();
    return {
      ok: result?.status === "sent",
      result,
      bootstrapSelfReport
    };
  }

  async getGithubAuthors() {
    this.githubAuthorsProvider ??= createGithubAuthorsProvider(this.stateStore, {
      selfIdentityRegistry: this.selfIdentityRegistry
    });
    return this.githubAuthorsProvider();
  }

  async getAdminStatus({ auth = undefined } = {}) {
    await this.refreshExternalPostingClaimability(this.jobCatalogService.listJobs(), { replace: true });
    const [
      policy,
      recurring,
      scheduler,
      githubIngestion,
      wikipediaIngestion,
      osvIngestion,
      openDataIngestion,
      standardsIngestion,
      openApiIngestion,
      upstreamStatus,
      bootstrapSelfReport,
      jobSpecHashSweeper,
      jobStaleSweeper,
      submittedJobAutoVerifier,
      catalogueLanes,
      catalogueDailyBudget,
      recentSessions,
      hostDiagnostics,
      siweAuthTelemetry,
      firstWithdrawalGasGrants
    ] = await Promise.all([
      getTreasuryPolicyStatusSafely(this.blockchainGateway),
      Promise.resolve().then(() => this.jobCatalogService.getRecurringTemplateStatus()),
      this.recurringScheduler?.getStatus?.() ?? { enabled: false, running: false, templates: [] },
      this.githubIssueIngestionScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        intervalMs: 0,
        queryCount: 0,
        minScore: 0,
        maxJobsPerRun: 0,
        maxOpenJobs: 0,
        currentOpenJobs: 0,
        lastRun: undefined
      },
      this.wikipediaMaintenanceIngestionScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        intervalMs: 0,
        language: "en",
        categoryCount: 0,
        minScore: 0,
        maxJobsPerRun: 0,
        maxOpenJobs: 0,
        currentOpenJobs: 0,
        lastRun: undefined
      },
      this.osvAdvisoryIngestionScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        intervalMs: 0,
        packageCount: 0,
        minScore: 0,
        maxJobsPerRun: 0,
        maxOpenJobs: 0,
        currentOpenJobs: 0,
        lastRun: undefined
      },
      this.openDataIngestionScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        intervalMs: 0,
        query: undefined,
        datasetCount: 0,
        minScore: 0,
        maxJobsPerRun: 0,
        maxOpenJobs: 0,
        currentOpenJobs: 0,
        lastRun: undefined
      },
      this.standardsSpecIngestionScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        intervalMs: 0,
        specCount: 0,
        minScore: 0,
        maxJobsPerRun: 0,
        maxOpenJobs: 0,
        currentOpenJobs: 0,
        lastRun: undefined
      },
      this.openApiSpecIngestionScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        intervalMs: 0,
        specCount: 0,
        minScore: 0,
        maxJobsPerRun: 0,
        maxOpenJobs: 0,
        currentOpenJobs: 0,
        lastRun: undefined
      },
      this.upstreamStatusPoller?.getStatus?.() ?? {
        enabled: false,
        running: false,
        intervalMs: 0,
        batchSize: 0,
        lastRun: undefined,
        lastAttemptedAt: undefined,
        lastFinishedAt: undefined,
        lastSuccessfulAt: undefined,
        lastFailureReason: undefined,
        evidencePersistenceNote: "poller not initialised",
        fundedJobs: {
          totalRecords: 0,
          openRecords: 0,
          finalRecords: 0,
          pollableRecords: 0,
          awaitingSubmissionRecords: 0,
          recordsWithUpstreamEvidence: 0,
          byFinalStatus: {},
          bySourceType: {},
          lastFundedAt: undefined,
          lastUpdatedAt: undefined,
          recordLimit: 0
        }
      },
      this.bootstrapSelfReportScheduler?.getStatus?.() ?? {
        enabled: false,
        running: false,
        intervalMs: 0,
        sendOnStart: false,
        from: undefined,
        to: [],
        recipientCount: 0,
        providerConfigured: false,
        nextRunAt: undefined,
        lastRun: undefined,
        lastAttemptedAt: undefined,
        lastSuccessfulAt: undefined,
        lastFailureReason: undefined,
        evidencePersistenceNote: "scheduler not initialised"
      },
      this.jobSpecHashSweeper?.getStatus?.() ?? {
        enabled: false,
        running: false,
        intervalMs: 0,
        initialDelayMs: 0,
        firstRunPending: true,
        pausedForOperator: false,
        lastRun: undefined
      },
      this.jobStaleSweeper?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: true,
        mode: "dry_run",
        intervalMs: 0,
        action: "archive",
        maxJobsPerRun: 0,
        lastRun: undefined
      },
      this.submittedJobAutoVerifier?.getStatus?.() ?? {
        enabled: false,
        running: false,
        dryRun: false,
        mode: "live",
        intervalMs: 0,
        scanLimit: 0,
        maxPerRun: 0,
        candidateTimeoutMs: 0,
        inFlightCount: 0,
        pendingTimeoutCount: 0,
        autoModes: ["benchmark", "deterministic"],
        requireSettlementReady: true,
        nextRunAt: undefined,
        lastSuccessfulRunAt: undefined,
        lastSchedulerError: undefined,
        consecutiveSchedulerFailures: 0,
        liveness: { ok: true, state: "disabled", staleAfterMs: 0 },
        lastRun: undefined
      },
      getCatalogueLaneStatusSafely(this.catalogueLaneDiscipline),
      getCatalogueDailyBudgetStatusSafely(this.catalogueDailyBudget),
      this.jobExecutionService.listRecentSessions(14),
      Promise.resolve().then(() => collectHostDiagnostics()),
      resolveSiweAuthTelemetry(this.stateStore),
      getFirstWithdrawalGasGrantStatusSafely(this.firstWithdrawalGasGrantStatusProvider)
    ]);
    const [xcmSettlementWatcher, xcmObservationRelay, xcmBalanceObserver, bankXcmRuntime] = await Promise.all([
      getXcmSettlementWatcherStatusSafely(this.xcmSettlementWatcher),
      getXcmObservationRelayStatusSafely(this.xcmObservationRelay),
      getXcmBalanceObserverStatusSafely(this.xcmBalanceObserver),
      getBankXcmRuntimeStatusSafely(this.bankXcmRuntime)
    ]);
    const recentEvents = this.eventBus?.replay?.({}, undefined)?.events ?? [];
    const activeStatuses = new Set(["claimed", "submitted", "disputed", "rejected"]);
    const activeSessions = recentSessions.filter((session) => activeStatuses.has(session.status));
    const wallets = new Set(recentSessions.map((session) => session.wallet).filter(Boolean));
    const topJobs = [...recentSessions.reduce((accumulator, session) => {
      const current = accumulator.get(session.jobId) ?? {
        jobId: session.jobId,
        totalRuns: 0,
        activeRuns: 0,
        latestStatus: session.status,
        latestAt: session.updatedAt
      };
      current.totalRuns += 1;
      if (activeStatuses.has(session.status)) {
        current.activeRuns += 1;
      }
      if (String(session.updatedAt ?? "") > String(current.latestAt ?? "")) {
        current.latestAt = session.updatedAt;
        current.latestStatus = session.status;
      }
      accumulator.set(session.jobId, current);
      return accumulator;
    }, new Map()).values()]
      .sort((left, right) => {
        if (right.activeRuns !== left.activeRuns) return right.activeRuns - left.activeRuns;
        if (right.totalRuns !== left.totalRuns) return right.totalRuns - left.totalRuns;
        return String(right.latestAt ?? "").localeCompare(String(left.latestAt ?? ""));
      })
      .slice(0, 5);
    const anomalies = [];
    if (policy?.paused) {
      anomalies.push({
        severity: "high",
        code: "policy_paused",
        message: "Treasury policy is paused."
      });
    }
    if (policy?.error) {
      anomalies.push({
        severity: "medium",
        code: "policy_status_unavailable",
        message: "Treasury policy status is unavailable.",
        details: policy.error
      });
    }
    if (xcmSettlementWatcher?.error) {
      anomalies.push({
        severity: "medium",
        code: "xcm_settlement_watcher_status_unavailable",
        message: "XCM settlement watcher status is unavailable.",
        details: xcmSettlementWatcher.error
      });
    }
    if (xcmObservationRelay?.error) {
      anomalies.push({
        severity: "medium",
        code: "xcm_observation_relay_status_unavailable",
        message: "XCM observation relay status is unavailable.",
        details: xcmObservationRelay.error
      });
    }
    if (xcmBalanceObserver?.error) {
      anomalies.push({
        severity: "medium",
        code: "xcm_balance_observer_status_unavailable",
        message: "XCM venue balance observer status is unavailable.",
        details: xcmBalanceObserver.error
      });
    }
    if (xcmBalanceObserver?.chainEventIngestionError) {
      anomalies.push({
        severity: "high",
        code: "xcm_balance_watch_ingestion_failed",
        message: "An on-chain Bank request event could not arm or update its balance watch.",
        details: xcmBalanceObserver.chainEventIngestionError
      });
    }
    if (xcmBalanceObserver?.readErrorCount > 0) {
      anomalies.push({
        severity: "medium",
        code: "xcm_balance_observation_read_failed",
        message: `${xcmBalanceObserver.readErrorCount} XCM balance observation(s) have unknown/stale venue state.`,
        details: {
          pending: xcmBalanceObserver.pending?.filter((item) => item.lastError)
        }
      });
    }
    if (xcmBalanceObserver?.overdueCount > 0) {
      anomalies.push({
        severity: "high",
        code: "xcm_balance_observation_overdue",
        message: `${xcmBalanceObserver.overdueCount} XCM balance observation(s) exceeded their deadline.`,
        details: {
          oldestPendingAgeMs: xcmBalanceObserver.oldestPendingAgeMs,
          pending: xcmBalanceObserver.pending
        }
      });
    }
    if (bankXcmRuntime?.enabled && !bankXcmRuntime.readyForStaging) {
      anomalies.push({
        severity: "high",
        code: "bank_xcm_runtime_not_ready_for_staging",
        message: "Bank XCM staging is refused until the dispatcher runtime and chain-event observer are ready.",
        details: bankXcmRuntime
      });
    }
    for (const template of scheduler.templates ?? []) {
      if (template.lastResult?.status === "failed" || template.lastResult?.status === "invalid_schedule") {
        anomalies.push({
          severity: "medium",
          code: "recurring_attention",
          templateId: template.templateId,
          message: `Recurring template ${template.templateId} needs attention (${template.lastResult.status}).`
        });
      }
    }
    const providerOperations = buildProviderOperations({
      githubIngestion,
      wikipediaIngestion,
      osvIngestion,
      openDataIngestion,
      standardsIngestion,
      openApiIngestion
    });
    const onboarding = await resolveOnboardingInventoryHealth({
      service: this,
      rewardBank: await this.resolveRewardBankHealthForClaimability()
    });
    // These are refusals in each ingestion scheduler's latest run, not a
    // lifetime counter or a diagnosis of the current inventory. Keep run times
    // visible because schedulers can run at different intervals or be paused.
    const byScheduler = Object.fromEntries(Object.entries({
      githubIngestion, wikipediaIngestion, osvIngestion,
      openDataIngestion, standardsIngestion, openApiIngestion
    }).map(([name, status]) => [name, {
      count: (status.lastRun?.skipped ?? []).filter(
        (entry) => entry.reason === LANE_SCHEDULER_HEADROOM_RESERVED
      ).length,
      lastRunAt: status.lastRun?.startedAt ?? null
    }]));
    const maintainerRepoClaimCap = await this.jobExecutionService.getMaintainerRepoClaimCapStatus();
    const maintainerRepoCooldown = await this.jobExecutionService.getMaintainerRepoCooldownStatus();
    const githubPrSelfMerge = await readGithubPrSelfMergeStatus(this.stateStore);

    return {
      auth: auth
        ? {
            wallet: auth.wallet,
            roles: auth.claims?.roles ?? [],
            capabilities: auth.capabilities ?? []
          }
        : undefined,
      authPolicy: capabilityMatrix(),
      authTelemetry: {
        siwe: siweAuthTelemetry
      },
      anomalies,
      ops: {
        catalogueDailyBudget,
        recentSessions: recentSessions.map((session) => ({
          sessionId: session.sessionId,
          wallet: session.wallet,
          jobId: session.jobId,
          status: session.status,
          outcome: session.verification?.outcome,
          claimStake: session.claimStake ?? 0,
          claimFee: session.claimFee ?? 0,
          totalClaimLock: session.totalClaimLock ?? session.claimStake ?? 0,
          updatedAt: session.updatedAt
        })),
        recentEvents: recentEvents.slice(-10).reverse(),
        activeSessions: activeSessions.length,
        activeWallets: wallets.size,
        totalCapitalAtWork: activeSessions.reduce(
          (sum, session) => sum + (Number(session.totalClaimLock ?? session.claimStake) || 0),
          0
        ),
        resolvedRecently: recentSessions.filter((session) => session.status === "resolved").length,
        firstWithdrawalGasGrants,
        topJobs,
        maintainerRepoClaimCap,
        maintainerRepoCooldown,
        githubPrSelfMerge
      },
      maintenance: {
        policy,
        release: {
          checklistDoc: "https://github.com/averray-agent/agent/blob/main/docs/PRODUCTION_CHECKLIST.md",
          incidentDoc: "https://github.com/averray-agent/agent/blob/main/docs/INCIDENT_RESPONSE.md",
          multisigDoc: "https://github.com/averray-agent/agent/blob/main/docs/MULTISIG_SETUP.md"
        }
      },
      recurring: recurring,
      jobLifecycle: this.getJobLifecycleSummary(),
      externalPostingClaimabilitySweep: this.getExternalPostingClaimabilitySweep(),
      jobSpecHashIntegrity: this.jobCatalogService.getSpecHashIntegrityStatus(),
      jobSpecHashSweeper,
      jobStaleSweeper,
      submittedJobAutoVerifier,
      scheduler,
      rejectedJobFinalizer: this.rejectedJobFinalizer?.getStatus(),
      githubPrReview: await this.githubPrReview?.getStatus?.(),
      githubAuthors: await this.getGithubAuthors(),
      hostDiagnostics,
      providerOperations,
      onboarding: {
        ...onboarding,
        laneSchedulerHeadroomReserved: {
          count: Object.values(byScheduler).reduce((sum, entry) => sum + entry.count, 0),
          scope: "latest_ingestion_run_per_scheduler",
          byScheduler
        }
      },
      catalogueLanes,
      githubIngestion: githubIngestion,
      qualityReview: this.verificationIngestionService.qualityReviewService.config,
      wikipediaIngestion: wikipediaIngestion,
      osvIngestion: osvIngestion,
      openDataIngestion: openDataIngestion,
      standardsIngestion: standardsIngestion,
      openApiIngestion: openApiIngestion,
      upstreamStatus,
      bootstrapSelfReport,
      xcmSettlementWatcher,
      xcmObservationRelay,
      xcmBalanceObserver,
      bankXcmRuntime
    };
  }

  async getGithubOperatorStatus(options = {}) {
    return collectGithubOperatorStatus(options);
  }

  getJobDefinition(jobId) {
    return this.jobCatalogService.getJobDefinition(jobId);
  }

  requireCatalogueNewcomerHolds() {
    const holds = this.catalogueDailyBudget?.newcomerHolds;
    if (!holds) {
      throw new ValidationError("Catalogue newcomer holds are not configured.");
    }
    holds.attachRuntime({
      eventBus: this.eventBus,
      workerExposurePolicy: this.workerExposurePolicy,
      getJobDefinition: this.getJobDefinition.bind(this),
      newcomerBudgetRaw: this.catalogueDailyBudget.newcomerUnits
    });
    return holds;
  }

  async createCatalogueNewcomerHold(input, adminWallet) {
    return this.requireCatalogueNewcomerHolds().createHold({ ...input, adminWallet });
  }

  async revokeCatalogueNewcomerHold(holdId, input, adminWallet) {
    return this.requireCatalogueNewcomerHolds().revokeHold(holdId, { ...input, adminWallet });
  }

  async listCatalogueNewcomerHolds(filters = {}) {
    return this.requireCatalogueNewcomerHolds().listActiveHolds(filters);
  }

  /**
   * Synchronous lookup of every child job posted from a given parent
   * session. Used by HTTP routes that need a slim sub-contracting
   * view (public agent profile, badge lineage block) without paying
   * for `getSubJobLineage`'s session-history fetches. Roadmap §8.
   */
  listChildJobsByParentSession(parentSessionId) {
    return this.jobCatalogService.listJobsByParentSession(parentSessionId);
  }

  async getPublicJobDefinition(jobId, options = {}) {
    const {
      wallet,
      currentWallet,
      now = new Date(),
      includeArchived = false,
      includePaused = false,
      includeStale = false
    } = options;
    // Visibility and lifecycle describe future supply, not the definition an
    // existing claimant agreed to. A session snapshot survives drift, retirement
    // and reproducible catalogue rows disappearing across a restart.
    const session = await this.stateStore.findSessionByJobId?.(jobId);
    const definition = session?.jobSnapshot
      ? { ...requireJobSnapshot(session).job, definitionSource: "claim_snapshot" }
      : this.jobCatalogService.getPublicJobDefinition(jobId, {
        includeArchived,
        includePaused,
        includeStale,
        now
      });
    if (!session?.jobSnapshot && !includeArchived && this.isPublicGithubIssueDenied(definition)) {
      throw new NotFoundError(`Unknown job: ${jobId}`, "job_not_found");
    }
    return githubPrWorkerDefinition(restrictDesignatedJobForPublic(await this.attachClaimState(
      definition,
      { wallet: currentWallet ?? wallet, now }
    )));
  }

  async validateJobSubmission(jobId, submissionInput, { wallet, prBody } = {}) {
    const session = await this.stateStore.findSessionByJobId?.(jobId);
    const job = session?.jobSnapshot ? requireJobSnapshot(session).job : this.getJobDefinition(jobId);
    const contract = buildSubmissionValidationContract(job);
    const claimSessionId = session?.wallet?.toLowerCase() === wallet?.toLowerCase() ? session?.sessionId : undefined;
    const hint = buildAverrayDisclosureRequirement({ agentWallet: wallet, claimSessionId: claimSessionId ?? "<claimSessionId>" }).canonicalFooter;
    const body = prBody ?? submissionInput?.prBody;
    const binding = isGithubPrJob(job) && typeof body === "string"
      ? inspectAverrayClaimantBinding(body, { claimantWallet: wallet, claimSessionId }) : undefined;
    const disclosure = isGithubPrJob(job) ? { status: binding?.status ?? "not_checked", hint } : undefined;
    const disclosureUnsafe = Boolean(binding && binding.status !== "matched");
    try {
      const normalized = normalizeSubmission(normalizeSubmitPayloadShape(job.outputSchemaRef, submissionInput, {
        registrations: job.schemaRegistrations
      }));
      const registration = getRegisteredJobSchemaRegistration(job.outputSchemaRef, job.schemaRegistrations);
      if (registration?.registrationVersion === EXTERNAL_SCHEMA_EIP712_VERSION) {
        await validateSubmissionAgainstRegisteredSchema(normalized, job.id, {
          schemaRef: job.outputSchemaRef,
          registrations: job.schemaRegistrations
        });
      } else {
        validateSubmissionContract(job.outputSchemaRef, normalized, { registrations: job.schemaRegistrations });
      }
      return {
        jobId,
        valid: true,
        submitSafe: !disclosureUnsafe,
        ...(disclosure ? { disclosure } : {}),
        ...(disclosureUnsafe ? { code: "disclosure_binding_missing" } : {}),
        ...contract,
        schemaRef: job.outputSchemaRef,
        submissionKind: normalized.kind,
        normalizedSubmission: normalized.kind === "structured" ? normalized.structured : normalized.rawText
      };
    } catch (error) {
      const path = validationPathFromError(error);
      return {
        jobId,
        valid: false,
        submitSafe: false,
        ...contract,
        schemaRef: job.outputSchemaRef,
        code: error?.code ?? "invalid_submission",
        message: error?.message ?? "Invalid submission.",
        ...(path ? { path, errorPaths: [path] } : {}),
        details: error?.details
      };
    }
  }

  getClaimableJobDefinition(jobId) {
    return this.jobCatalogService.getClaimableJobDefinition(jobId);
  }

  async recommendJobs(wallet) {
    const recommendations = (await this.jobCatalogService.recommendJobs(wallet))
      .filter((recommendation) => !this.isPublicGithubIssueDenied(this.getJobDefinition(recommendation.jobId)));
    return this.depositClaimPriorityPolicy
      ? recommendations.map((recommendation) => ({
        ...recommendation,
        ...this.depositClaimPriorityPolicy.listingFor(
          this.getJobDefinition(recommendation.jobId)
        )
      }))
      : recommendations;
  }

  isPublicGithubIssueDenied(job) {
    return isGithubIssueRepoDenied(job, this.maintainerDenylistRepos);
  }

  async tierLadder(wallet) {
    return this.jobCatalogService.tierLadder(wallet);
  }

  async preflightJob(wallet, jobId) {
    const rawJob = this.getJobDefinition(jobId);
    const [preflight, job] = await Promise.all([
      this.jobCatalogService.preflightJob(wallet, jobId),
      this.attachClaimState(rawJob, { wallet })
    ]);
    const sourcePayment = await this.jobExecutionService.assessPaidSourceClaim(rawJob, wallet);
    const designation = evaluateDesignatedClaimant(rawJob, wallet);
    const claimStateEligible = designation.applies
      ? job.currentWalletCanClaim === true
      : job.claimable === true && job.currentWalletCanClaim !== false;
    const priorityListing = this.depositClaimPriorityPolicy?.listingFor(rawJob) ?? {};
    const priorityDecision = claimStateEligible && this.depositClaimPriorityPolicy
      ? await this.depositClaimPriorityPolicy.assessClaim({ wallet, job: rawJob })
      : undefined;
    const fundingBlocked = claimStateEligible && preflight.claimFundingSufficient === false;
    const subsidyBlocked = preflight.reason === "onboarding_subsidy_exhausted";
    const result = {
      ...preflight,
      catalogEligible: preflight.catalogEligible ?? preflight.eligible,
      eligible: preflight.eligible && claimStateEligible,
      claimStatus: job.claimStatus,
      claimState: job.claimState,
      claimable: job.claimable,
      currentWalletCanClaim: job.currentWalletCanClaim,
      reason: fundingBlocked || subsidyBlocked ? preflight.reason : job.reason,
      claimedBy: job.claimedBy,
      claimedAt: job.claimedAt,
      claimExpiresAt: job.claimExpiresAt,
      retryLimit: job.retryLimit,
      sessionId: job.sessionId,
      ...priorityListing
    };
    if (!sourcePayment.eligible) {
      return {
        ...result,
        eligible: false,
        currentWalletCanClaim: false,
        reason: sourcePayment.reason,
        reasonMessage: sourcePayment.message,
        sourcePayment,
        failureStates: [...new Set([...(result.failureStates ?? []), sourcePayment.reason])]
      };
    }
    if (designation.applies && designation.eligible) {
      result.designatedClaimants = [...rawJob.designatedClaimants];
      result.progressionValvesBypassed = true;
    }
    const delisting = isExternalJob(job)
      ? await this.stateStore.getExternalJobDelisting?.(jobId)
      : undefined;
    if (!delisting) {
      if (priorityDecision?.eligible === false) {
        return {
          ...result,
          eligible: false,
          reason: priorityDecision.reason,
          reasonMessage: priorityDecision.message,
          openAt: priorityDecision.openAt,
          priorityWindow: priorityDecision.priorityWindow,
          priorityQualification: priorityDecision.qualification,
          failureStates: [
            ...new Set([
              ...(Array.isArray(result.failureStates) ? result.failureStates : []),
              priorityDecision.reason
            ])
          ]
        };
      }
      if (priorityDecision?.qualification) {
        result.priorityQualification = priorityDecision.qualification;
      }
      if (result.eligible !== true) {
        return result;
      }
      const claimEconomics = {
        claimEconomicsWaived: preflight.claimEconomicsWaived,
        claimFeeRetainedOnSuccess: preflight.claimFeeRetainedOnSuccess,
        gasRetentionSupported: preflight.gasRetentionSupported,
        gasRetention: preflight.gasRetention
      };
      const claimableJob = this.getClaimableJobDefinition(jobId);
      const jobDefinitionIntegrity = await inspectClaimJobDefinitionIntegrity({
        job: claimableJob,
        claimEconomics,
        stateStore: this.stateStore,
        blockchainGateway: this.blockchainGateway
      });
      if (jobDefinitionIntegrity.decision.eligible !== true) {
        return {
          ...result,
          eligible: false,
          reason: jobDefinitionIntegrity.decision.reason,
          reasonMessage: jobDefinitionIntegrity.decision.message,
          jobDefinitionIntegrity: jobDefinitionIntegrity.decision,
          failureStates: [
            ...new Set([
              ...(Array.isArray(result.failureStates) ? result.failureStates : []),
              jobDefinitionIntegrity.decision.reason
            ])
          ]
        };
      }
      if (isDesignatedJob(rawJob)) {
        return { ...result, jobDefinitionIntegrity: jobDefinitionIntegrity.decision };
      }
      if (!this.workerExposurePolicy && !this.workerDailyExposurePolicy && !this.catalogueDailyBudget) {
        return { ...result, jobDefinitionIntegrity: jobDefinitionIntegrity.decision };
      }
      const workerExposure = this.workerExposurePolicy
        ? await this.workerExposurePolicy.evaluate({ wallet, job, claimEconomics })
        : undefined;
      const dailyExposure = this.workerDailyExposurePolicy && workerExposure?.eligible !== false
        ? await this.workerDailyExposurePolicy.evaluate({ wallet, job, claimEconomics, workerExposure })
        : undefined;
      const catalogueDailyBudget = this.catalogueDailyBudget
        && workerExposure?.eligible !== false
        && dailyExposure?.eligible !== false
        ? await this.catalogueDailyBudget.evaluate({ wallet, job, workerExposure, catalogueAccess: dailyExposure?.catalogueAccess })
        : undefined;
      const exposureDecision = workerExposure?.eligible === false
        ? workerExposure
        : dailyExposure?.eligible === false
          ? dailyExposure
          : catalogueDailyBudget ?? dailyExposure ?? workerExposure;
      return {
        ...result,
        eligible: exposureDecision?.eligible === true,
        reason: exposureDecision?.eligible === true ? result.reason : exposureDecision?.reason,
        reasonMessage: exposureDecision?.eligible === true
          ? result.reasonMessage
          : exposureDecision?.message,
        jobDefinitionIntegrity: jobDefinitionIntegrity.decision,
        ...(workerExposure ? { workerExposure } : {}),
        ...(dailyExposure ? {
          dailyExposure,
          dailyExposureRemaining: dailyExposure.dailyExposureRemaining,
          dailyAllowance: dailyExposure.dailyAllowance,
          catalogueAccess: dailyExposure.catalogueAccess
        } : {}),
        ...(catalogueDailyBudget ? { catalogueDailyBudget } : {}),
        ...(catalogueDailyBudget?.newcomerHold ? { newcomerHold: catalogueDailyBudget.newcomerHold } : {}),
        failureStates: exposureDecision?.eligible === true
          ? result.failureStates
          : [
              ...new Set([
                ...(Array.isArray(result.failureStates) ? result.failureStates : []),
                exposureDecision?.reason
              ])
            ]
      };
    }
    return {
      ...result,
      catalogEligible: false,
      eligible: false,
      claimable: false,
      currentWalletCanClaim: false,
      reason: EXTERNAL_JOB_DELISTED_REASON,
      delisted: true,
      delistedAt: delisting.delistedAt,
      delistReason: delisting.reason,
      failureStates: [
        ...new Set([
          ...(Array.isArray(preflight.failureStates) ? preflight.failureStates : []),
          EXTERNAL_JOB_DELISTED_REASON
        ])
      ]
    };
  }

  async explainEligibility(wallet, jobId) {
    const preflight = await this.preflightJob(wallet, jobId);
    const explanation = explainEligibilityFromPreflight(preflight);
    const progression = await this.getWorkerProgressionSafely(wallet);
    return {
      ...explanation,
      ...buildEligibilityProgression({ preflight, progression })
    };
  }

  async estimateNetReward(wallet, jobId) {
    return this.jobCatalogService.estimateNetReward(wallet, jobId);
  }

  async claimJob(wallet, jobId, protocol, idempotencyKey, claimContext = undefined) {
    const session = await this.jobExecutionService.claimJob(wallet, jobId, protocol, idempotencyKey, claimContext);
    if (!session?.jobSnapshot || !isGithubPrJob(requireJobSnapshot(session).job)) return session;
    return { ...session, disclosureFooter: buildAverrayDisclosureFooter({
      agentWallet: session.wallet, claimSessionId: session.sessionId,
      jobSpecUrl: `https://api.averray.com/jobs/definition?jobId=${encodeURIComponent(jobId)}`
    }) };
  }

  async submitWork(sessionId, protocol, evidence = "submitted-via-service") {
    return this.jobExecutionService.submitWork(sessionId, protocol, evidence);
  }

  async reconcileBrokeredSubmit(sessionId, options = {}) {
    return this.jobExecutionService.reconcileBrokeredSubmit(sessionId, options);
  }

  async reconcileClaimSession(sessionId, options = {}) {
    return this.jobExecutionService.reconcileClaimSession(sessionId, options);
  }

  async resumeSession(sessionId) {
    return this.attachWorkerProgression(await this.jobExecutionService.resumeSession(sessionId));
  }

  async attachClaimState(job, options = {}) {
    const { wallet = undefined, now = new Date() } = options;
    const rewardBank = Object.hasOwn(options, "rewardBank")
      ? options.rewardBank
      : await this.resolveRewardBankHealthForClaimability(now);
    const session = await this.stateStore.findSessionByJobId?.(job.id);
    const refreshedSession = session
      ? await this.jobExecutionService.materializeExpiredClaim(session, job, now)
      : undefined;
    const sessions = await this.stateStore.listSessionsByJob?.(job.id, 100) ?? (
      refreshedSession ? [refreshedSession] : []
    );
    const claimStatus = summarizeJobClaimState({
      job,
      session: refreshedSession,
      sessions,
      wallet,
      rewardBank,
      now
    });
    const attached = {
      ...job,
      ...claimStatusFields(claimStatus),
      ...(refreshedSession?.status === "resolved"
        ? { lifecycle: { ...job.lifecycle, state: "closed", status: "closed" } } : {})
    };
    if (
      isExternalJob(job)
      && this.blockchainGateway?.isEnabled?.()
      && (!this.externalPostingClaimability.has(job.id)
        || (!options.externalClaimabilityRefreshed
          && Date.now() - (this.externalPostingClaimability.get(job.id).observedAtMs ?? 0) >= 30_000))
    ) {
      await this.refreshExternalPostingClaimability([job]);
    }
    const prioritised = this.depositClaimPriorityPolicy?.projectListing(attached) ?? attached;
    return projectExternalPostingClaimability(
      prioritised,
      this.externalPostingClaimability.get(job.id)
    );
  }

  async refreshExternalPostingClaimability(jobs, { replace = false } = {}) {
    if (replace) {
      const ids = new Set(jobs.map((job) => job.id));
      for (const key of this.externalPostingClaimability.keys()) if (!ids.has(key)) this.externalPostingClaimability.delete(key);
      for (const key of this.listingEvidence.keys()) if (!ids.has(key)) this.listingEvidence.delete(key);
    }
    const external = jobs.filter(isExternalJob);
    const stale = external.filter((job) => {
      const cached = this.externalPostingClaimability.get(job.id);
      return !this.externalPostingRefreshes.has(job.id)
        && (!cached || Date.now() - cached.observedAtMs >= 30_000);
    });
    if (stale.length) {
      const before = new Map(stale.map((job) => [job.id, this.externalPostingClaimability.get(job.id)]));
      const pending = sweepExternalPostingClaimability({ jobs: stale, blockchainGateway: this.blockchainGateway })
        .then((sweep) => {
          for (const [jobId, observation] of sweep.observations) {
            // Never overwrite newer event evidence with a late read.
            if (this.externalPostingClaimability.get(jobId) === before.get(jobId))
              this.externalPostingClaimability.set(jobId, { ...observation, observedAtMs: Date.now() });
          }
        }).finally(() => {
          for (const job of stale) if (this.externalPostingRefreshes.get(job.id) === pending)
            this.externalPostingRefreshes.delete(job.id);
        });
      for (const job of stale) this.externalPostingRefreshes.set(job.id, pending);
    }
    await Promise.all([...new Set(external.map((job) => this.externalPostingRefreshes.get(job.id)).filter(Boolean))]);
    this.externalPostingClaimabilitySweep = {
      candidateCount: this.externalPostingClaimability.size,
      legacyUnclaimableCount: [...this.externalPostingClaimability.values()].filter((row) => row.legacyPostingUnclaimable
        || row.reason === "legacy_posting_unclaimable").length
    };
    return this.getExternalPostingClaimabilitySweep();
  }

  async readListingEvidence(jobId) {
    let entry = this.listingEvidence.get(jobId);
    if (!entry || Date.now() - entry.at >= 30_000) {
      entry = { at: Date.now(), value: Promise.resolve().then(() => this.blockchainGateway.getJob(jobId)).catch(() => undefined) };
      this.listingEvidence.set(jobId, entry);
    }
    return entry.value;
  }

  observeEscrowJob({ chainJobId, job, escrowAddress }) {
    for (const definition of this.jobCatalogService.listJobs()) {
      if (!isExternalJob(definition) || !matchesPublicJobId(definition, chainJobId)) continue;
      this.externalPostingClaimability.set(definition.id, {
        ...externalPostingObservation(this.blockchainGateway, { ...job, escrowAddress }),
        observedAtMs: Date.now()
      });
      this.listingEvidence.delete(definition.id);
    }
  }

  async listSessionHistory({ wallet = undefined, limit = 10, jobId = undefined, progression = true } = {}) {
    const sessions = await this.jobExecutionService.listSessionHistory({ wallet, limit, jobId });
    return progression ? this.attachListingProgression(sessions) : sessions;
  }

  // Identity-only consumers must not hydrate verification or wallet progression.
  async listRecentSessionRecords(limit = 10) {
    if (typeof this.stateStore.listRecentSessions !== "function") {
      throw new ConfigError("Session store must implement listRecentSessions.");
    }
    return this.stateStore.listRecentSessions(limit);
  }

  async listRecentSessions(limit = 10, { progression = true } = {}) {
    const sessions = await this.jobExecutionService.listRecentSessions(limit);
    return progression ? this.attachListingProgression(sessions) : sessions;
  }

  async attachListingProgression(sessions) {
    // Share only history reads within this listing. Each settlement still gets
    // its own overlay and justChanged calculation; no cross-request cache.
    const sessionHistoryCache = new Map();
    return Promise.all(sessions.map((session) => this.attachWorkerProgression(session, { sessionHistoryCache })));
  }

  async attachWorkerProgression(session, { sessionHistoryCache } = {}) {
    if (!session || session.status !== "resolved" || !this.workerProgressionService) return session;
    if (session.progression) return session;
    const progression = await this.getWorkerProgressionSafely(session.wallet, {
      settlementSessionId: session.sessionId,
      settlementSession: session,
      sessionHistoryCache
    });
    return progression ? { ...session, progression } : session;
  }

  async getSessionTimeline(sessionId) {
    const session = await this.jobExecutionService.resumeSession(sessionId);
    const verification = await this.stateStore.getVerificationResult(sessionId)
      ?? (session.verificationSummary
        ? {
            ...session.verificationSummary,
            session: {
              sessionId: session.sessionId,
              jobId: session.jobId,
              wallet: session.wallet,
              status: session.status,
              updatedAt: session.updatedAt,
              resolvedAt: session.resolvedAt
            }
          }
        : undefined);
    const subJobLineage = await this.getSubJobLineage(sessionId);
    const childJobs = subJobLineage.childJobs;
    const childRuns = await Promise.all(
      childJobs.map(async (job) => ({
        job,
        sessions: await this.jobExecutionService.listSessionHistory({ jobId: job.id, limit: 10 })
      }))
    );
    const lifecycle = buildSessionLifecycle(session, verification);

    const transitions = buildSessionTimelineEntries(session, { correlationId: sessionId });
    const verificationEvents = [buildVerificationTimelineEntry(session, verification, { correlationId: sessionId })]
      .filter(Boolean);
    const childEvents = childRuns.flatMap(({ job, sessions }) => ([
      buildChildJobTimelineEntry(job, { correlationId: sessionId }),
      ...sessions.map((childSession) => buildChildSessionTimelineEntry(childSession, { correlationId: sessionId }))
    ]));

    const timeline = [...transitions, ...verificationEvents, ...childEvents]
      .sort(compareTimelineEntries);

    return {
      timelineVersion: TIMELINE_VERSION,
      session,
      lifecycle,
      verification,
      childJobs,
      lineage: {
        parentSessionId: session.parentSessionId,
        childJobIds: childJobs.map((job) => job.id),
        childSessionIds: childRuns.flatMap(({ sessions }) => sessions.map((childSession) => childSession.sessionId)),
        subJobBudget: subJobLineage.budget,
        subJobPolicy: subJobLineage.policy
      },
      stateMachine: this.getSessionStateMachine(),
      timeline
    };
  }

  async getJobTimeline(jobId, {
    wallet = undefined,
    now = new Date(),
    limit = 100,
    topics = undefined,
    sources = undefined,
    phases = undefined,
    severities = undefined,
    correlationId = undefined,
    eventWallet = undefined
  } = {}) {
    const baseJob = this.jobCatalogService.getJobDefinition(jobId);
    const [job, sessions] = await Promise.all([
      this.attachClaimState(baseJob, { wallet, now }),
      this.jobExecutionService.listSessionHistory({ jobId, limit })
    ]);

    const childRunsBySession = await Promise.all(
      sessions.map(async (session) => {
        const childJobs = this.jobCatalogService.listJobsByParentSession(session.sessionId);
        const childRuns = await Promise.all(
          childJobs.map(async (childJob) => ({
            job: childJob,
            sessions: await this.jobExecutionService.listSessionHistory({ jobId: childJob.id, limit: 10 })
          }))
        );
        return { session, childRuns };
      })
    );
    const childRuns = childRunsBySession.flatMap(({ childRuns: runs }) => runs);
    const childJobs = childRuns.map(({ job }) => job);
    const childSessions = childRuns.flatMap(({ sessions: childSessionRows }) => childSessionRows);
    const derivativeJobs = job.recurring
      ? this.jobCatalogService
          .listJobs({ includePaused: true, includeArchived: true, includeStale: true, now })
          .filter((candidate) => candidate.templateId === job.id)
      : [];
    const parentSession = job.parentSessionId
      ? await this.stateStore.getSession?.(job.parentSessionId)
      : undefined;
    const eventFilter = { jobId, wallet: eventWallet, topics, sources, phases, severities, correlationId };
    const eventBusReplay = this.eventBus?.replayDurable
      ? await this.eventBus.replayDurable(eventFilter, undefined, { limit })
      : (this.eventBus?.replay?.(eventFilter, undefined) ?? { events: [], gap: false });

    const sessionEvents = sessions.flatMap((session) => buildSessionTimelineEntries(session));
    const verificationEvents = sessions
      .map((session) => buildVerificationTimelineEntry(session))
      .filter(Boolean);
    const childEvents = childRuns.flatMap(({ job: childJob, sessions: childSessionRows }) => ([
      buildChildJobTimelineEntry(childJob),
      ...childSessionRows.map((childSession) => buildChildSessionTimelineEntry(childSession))
    ]));
    const derivativeEvents = derivativeJobs.map((derivative) => buildDerivativeJobTimelineEntry(derivative));
    const eventBusEvents = eventBusReplay.events.map((event, index) => buildEventBusTimelineEntry(event, index));

    const timeline = [
      buildJobStateTimelineEntry(job, sessions),
      ...sessionEvents,
      ...verificationEvents,
      ...childEvents,
      ...derivativeEvents,
      ...eventBusEvents
    ]
      .filter(Boolean)
      .sort(compareTimelineEntries);

    return {
      timelineVersion: TIMELINE_VERSION,
      job,
      lineage: {
        templateId: job.templateId ?? null,
        recurringTemplate: Boolean(job.recurring),
        derivativeJobIds: derivativeJobs.map((derivative) => derivative.id),
        parentSessionId: job.parentSessionId ?? null,
        parentSession: parentSession
          ? {
              sessionId: parentSession.sessionId,
              jobId: parentSession.jobId,
              wallet: parentSession.wallet,
              status: parentSession.status,
              updatedAt: parentSession.updatedAt
            }
          : null,
        sessionIds: sessions.map((session) => session.sessionId),
        childJobIds: childJobs.map((childJob) => childJob.id),
        childSessionIds: childSessions.map((childSession) => childSession.sessionId)
      },
      summary: {
        sessionCount: sessions.length,
        activeSessionIds: sessions
          .filter((session) => !isTerminalSession(session))
          .map((session) => session.sessionId),
        terminalSessionIds: sessions
          .filter((session) => isTerminalSession(session))
          .map((session) => session.sessionId),
        childJobCount: childJobs.length,
        derivativeJobCount: derivativeJobs.length,
        eventCount: timeline.length,
        eventBusGap: Boolean(eventBusReplay.gap),
        eventFilters: {
          topics: topics ?? [],
          sources: sources ?? [],
          phases: phases ?? [],
          severities: severities ?? [],
          correlationId: correlationId ?? null,
          wallet: eventWallet ?? null
        },
        latestSessionStatus: sessions[0]?.status ?? null
      },
      timeline
    };
  }

  async collectSessionHistory(wallet, options = {}) {
    return this.jobExecutionService.collectSessionHistory(wallet, options);
  }

  async listSubJobs(parentSessionId) {
    const lineage = await this.getSubJobLineage(parentSessionId);
    const jobs = lineage.childJobs;
    return Promise.all(
      jobs.map(async (job) => ({
        ...job,
        sessions: await this.jobExecutionService.listSessionHistory({ jobId: job.id, limit: 10 })
      }))
    );
  }

  async createSubJob(parentSessionId, wallet, input) {
    const parentSession = await this.jobExecutionService.resumeSession(parentSessionId);
    if (parentSession.wallet.toLowerCase() !== wallet.toLowerCase()) {
      throw new ValidationError("parentSessionId must belong to the authenticated wallet.");
    }
    if (parentSession.status !== "claimed" && parentSession.status !== "submitted") {
      throw new ValidationError("parent session must be active before creating sub-jobs.");
    }
    const parentJob = this.jobCatalogService.getJobDefinition(parentSession.jobId);
    const parentDepth = await this.resolveDelegationDepth(parentJob);
    const policy = this.resolveDelegationPolicy(parentJob);
    const childDepth = parentDepth + 1;
    if (childDepth > policy.maxDepth) {
      throw new ConflictError("Sub-job delegation depth exceeded.", "subjob_depth_exceeded", {
        parentSessionId,
        parentJobId: parentJob.id,
        parentDepth,
        childDepth,
        maxDepth: policy.maxDepth
      });
    }

    const existingSubJobs = this.jobCatalogService.listJobsByParentSession(parentSessionId);
    if (existingSubJobs.length >= policy.maxSubJobs) {
      throw new ConflictError("Sub-job count limit exceeded.", "subjob_count_exceeded", {
        parentSessionId,
        maxSubJobs: policy.maxSubJobs,
        existingSubJobCount: existingSubJobs.length
      });
    }

    const rewardAmount = Number(input?.rewardAmount ?? 0);
    const rewardAsset = normalizeAssetSymbol(input?.rewardAsset ?? parentJob.rewardAsset);
    if (!Number.isFinite(rewardAmount) || rewardAmount <= 0) {
      throw new ValidationError("Sub-job rewardAmount must be greater than zero.");
    }
    if (rewardAsset !== policy.budgetAsset) {
      throw new ValidationError("Sub-job rewardAsset must match the parent delegation budget asset.");
    }
    const usedBudgetAmount = sumSubJobRewards(existingSubJobs, policy.budgetAsset);
    const nextUsedBudgetAmount = usedBudgetAmount + rewardAmount;
    if (nextUsedBudgetAmount > policy.budgetAmount) {
      throw new ConflictError("Sub-job delegation budget exceeded.", "subjob_budget_exceeded", {
        parentSessionId,
        parentJobId: parentJob.id,
        budgetAsset: policy.budgetAsset,
        budgetAmount: policy.budgetAmount,
        usedBudgetAmount,
        requestedRewardAmount: rewardAmount,
        remainingBudgetAmount: Math.max(policy.budgetAmount - usedBudgetAmount, 0)
      });
    }

    const account = await this.getAccountSummary(wallet);
    const liquid = Number(account?.liquid?.[rewardAsset] ?? 0);
    if (liquid < rewardAmount) {
      throw new InsufficientLiquidityError(rewardAsset, {
        wallet,
        requiredAmount: rewardAmount,
        availableAmount: liquid,
        parentSessionId
      });
    }

    const createdAt = new Date().toISOString();
    const child = this.createJob({
      ...input,
      rewardAsset,
      parentSessionId,
      lineage: {
        ...(typeof input?.lineage === "object" && input.lineage && !Array.isArray(input.lineage) ? input.lineage : {}),
        kind: "sub_job",
        parentSessionId,
        parentJobId: parentJob.id,
        parentWallet: wallet,
        depth: childDepth,
        createdBy: wallet,
        createdAt,
        budget: {
          asset: policy.budgetAsset,
          parentBudgetAmount: policy.budgetAmount,
          usedBeforeAmount: usedBudgetAmount,
          usedAfterAmount: nextUsedBudgetAmount,
          remainingAfterAmount: Math.max(policy.budgetAmount - nextUsedBudgetAmount, 0)
        }
      }
    });
    await this.reserveForJob(wallet, rewardAsset, rewardAmount);
    child.lineage = {
      ...(child.lineage ?? {}),
      funding: {
        reservedAt: new Date().toISOString(),
        wallet,
        asset: rewardAsset,
        amount: rewardAmount,
        source: "parent_wallet"
      }
    };
    return child;
  }

  async getSubJobLineage(parentSessionId) {
    const parentSession = await this.jobExecutionService.resumeSession(parentSessionId);
    const parentJob = this.jobCatalogService.getJobDefinition(parentSession.jobId);
    const childJobs = this.jobCatalogService.listJobsByParentSession(parentSessionId);
    const policy = this.resolveDelegationPolicy(parentJob);
    const usedBudgetAmount = sumSubJobRewards(childJobs, policy.budgetAsset);
    const childRuns = await Promise.all(
      childJobs.map(async (job) => ({
        job,
        sessions: await this.jobExecutionService.listSessionHistory({ jobId: job.id, limit: 10 })
      }))
    );
    return {
      parentSession,
      parentJob,
      policy,
      budget: {
        asset: policy.budgetAsset,
        budgetAmount: policy.budgetAmount,
        usedAmount: usedBudgetAmount,
        remainingAmount: Math.max(policy.budgetAmount - usedBudgetAmount, 0)
      },
      childJobs,
      childSessionIds: childRuns.flatMap(({ sessions }) => sessions.map((session) => session.sessionId))
    };
  }

  resolveDelegationPolicy(parentJob) {
    const raw = parentJob?.delegationPolicy ?? {};
    return {
      maxDepth: Number.isInteger(raw.maxDepth) ? raw.maxDepth : 1,
      maxSubJobs: Number.isInteger(raw.maxSubJobs) ? raw.maxSubJobs : 5,
      budgetAmount: Number.isFinite(Number(raw.budgetAmount)) ? Number(raw.budgetAmount) : Number(parentJob?.rewardAmount ?? 0),
      budgetAsset: normalizeAssetSymbol(raw.budgetAsset ?? parentJob?.rewardAsset)
    };
  }

  async resolveDelegationDepth(job, seen = new Set()) {
    if (!job?.parentSessionId) {
      return 0;
    }
    if (seen.has(job.id)) {
      throw new ConflictError("Sub-job lineage cycle detected.", "subjob_lineage_cycle", { jobId: job.id });
    }
    seen.add(job.id);
    const parentSession = await this.stateStore.getSession?.(job.parentSessionId);
    if (!parentSession?.jobId) {
      return 1;
    }
    const parentJob = this.jobCatalogService.getJobDefinition(parentSession.jobId);
    return 1 + await this.resolveDelegationDepth(parentJob, seen);
  }

  async getAccountSummary(wallet) {
    if (this.blockchainGateway?.isEnabled()) {
      return this.accountMutationService.attachStoredTreasuryMetadata(
        wallet,
        await this.blockchainGateway.getAccountSummary(wallet)
      );
    }
    return this.accounts.get(wallet) ?? {
      wallet,
      liquid: {},
      reserved: {},
      strategyAllocated: {},
      strategyShares: {},
      strategyActivity: {},
      strategyAccounting: {},
      treasuryTimeline: [],
      collateralLocked: {},
      jobStakeLocked: {},
      debtOutstanding: {}
    };
  }

  async getAccountPosition(wallet, asset) {
    if (!this.blockchainGateway?.isEnabled() || typeof this.blockchainGateway.getAccountPosition !== "function") {
      throw new ValidationError("Account position reads require the blockchain gateway.");
    }
    return this.blockchainGateway.getAccountPosition(wallet, asset);
  }

  async fundAccount(wallet, asset, amount) {
    if (this.blockchainGateway?.isEnabled()) {
      this.accountMutationService.attachStoredTreasuryMetadata(
        wallet,
        await this.blockchainGateway.fundAccount(wallet, asset, amount)
      );
      await this.accountMutationService.recordTreasuryMutation(wallet, {
        type: "fund",
        asset,
        amount: Number(amount)
      });
      return this.getAccountSummary(wallet);
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new ValidationError("Funding amount must be greater than zero.");
    }

    const account = await this.getAccountSummary(wallet);
    account.liquid[asset] = (account.liquid[asset] ?? 0) + numericAmount;
    this.accounts.set(wallet, account);
    await this.accountMutationService.recordTreasuryMutation(wallet, {
      type: "fund",
      asset,
      amount: numericAmount
    });
    return account;
  }

  async getDefaultClaimStakeBps() {
    if (this.blockchainGateway?.isEnabled()) {
      return this.blockchainGateway.getDefaultClaimStakeBps();
    }
    return 500;
  }

  async getClaimEconomicsConfig(options = undefined) {
    if (this.blockchainGateway?.isEnabled() && typeof this.blockchainGateway.getClaimEconomicsConfig === "function") {
      return this.blockchainGateway.getClaimEconomicsConfig(options);
    }
    return {};
  }

  async getClaimEconomicsPreview(wallet, job) {
    const decision = await resolveClaimEconomicsDecision({
      wallet,
      job,
      blockchainGateway: this.blockchainGateway,
      getDefaultClaimStakeBps: this.getDefaultClaimStakeBps.bind(this),
      getClaimEconomicsConfig: this.getClaimEconomicsConfig.bind(this),
      getLocalPriorClaimCount: async () => countClaimedSessions(
        await this.jobExecutionService.collectSessionHistory(wallet)
      ),
      onboardingSubsidyBudget: this.onboardingSubsidyBudget
    });
    return decision.economics;
  }

  async getOnboardingSubsidyStatus() {
    return this.onboardingSubsidyBudget?.getStatus?.();
  }

  async getReputation(wallet) {
    if (this.blockchainGateway?.isEnabled()) {
      const live = await this.blockchainGateway.getReputation(wallet);
      const skill = live.skill;
      return {
        ...live,
        tier: skill >= 200 ? "elite" : skill >= 100 ? "pro" : "starter"
      };
    }
    return this.reputations.get(wallet) ?? STARTER_REPUTATION;
  }

  async reserveForJob(wallet, asset, amount) {
    return this.accountMutationService.reserveForJob(wallet, asset, amount);
  }

  async reserveRecurringTemplateFunding(job, posterWallet) {
    const reserveAmount = Number(job?.recurringPolicy?.reserveAmount);
    if (!job?.recurring || !Number.isFinite(reserveAmount) || reserveAmount <= 0) {
      return undefined;
    }
    const wallet = String(posterWallet ?? "").trim();
    if (!wallet) {
      throw new ValidationError("Recurring templates with finite reserves require a poster wallet.");
    }
    const asset = normalizeAssetSymbol(job.recurringPolicy.reserveAsset ?? job.rewardAsset);
    const rewardAmount = Number(job.rewardAmount);
    const maxRuns = Number.isInteger(job.recurringPolicy.maxRuns)
      ? job.recurringPolicy.maxRuns
      : Math.floor(reserveAmount / rewardAmount);
    const feeQuote = (
      job.onboardingWaiverEligible !== true
      && this.blockchainGateway?.isEnabled()
      && typeof this.blockchainGateway.previewProtocolFeeForAsset === "function"
    )
      ? await this.blockchainGateway.previewProtocolFeeForAsset(asset, rewardAmount)
      : undefined;
    const protocolFeeReserveAmount = Number(feeQuote?.protocolFeeAmount ?? 0) * maxRuns;
    const totalReserveAmount = reserveAmount + protocolFeeReserveAmount;
    const receipt = await this.accountMutationService.reserveRecurringTemplateFunding(
      wallet,
      asset,
      totalReserveAmount,
      job.id
    );
    const reservedAt = new Date().toISOString();
    job.recurringPolicy = {
      ...job.recurringPolicy,
      funding: {
        source: "recurring_template_reserve",
        wallet,
        asset,
        amount: reserveAmount,
        totalReservedAmount: totalReserveAmount,
        protocolFeeReserveAmount,
        protocolFeeBps: Number(feeQuote?.protocolFeeBps ?? 0),
        reservedAt,
        ...(receipt?.amountRaw ? { amountRaw: receipt.amountRaw } : {}),
        ...(receipt?.templateKey ? { templateKey: receipt.templateKey } : {})
      }
    };
    this.jobCatalogService.updateRecurringTemplateRuntime(job.id, {
      reserve: this.jobCatalogService.buildRecurringReserveStatus(job),
      funding: job.recurringPolicy.funding
    });
    return receipt;
  }

  validateJobRewardMinBalance(job) {
    const asset = this.resolveSupportedSettlementAsset(job?.rewardAsset);
    const minBalanceRaw = minBalanceRawForAsset(asset);
    if (minBalanceRaw === undefined) {
      return;
    }
    const decimals = Number(asset.decimals);
    const rewardRaw = decimalToBaseUnits(job.rewardAmount, decimals, "rewardAmount");
    if (rewardRaw >= minBalanceRaw) {
      return;
    }
    throw new ValidationError(
      `Job reward below asset minBalance: asset=${asset.symbol} minBalance=${minBalanceRaw} base units ` +
      `(${formatBaseUnits(minBalanceRaw, decimals)} ${asset.symbol}); reward=${job.rewardAmount} ${asset.symbol} ` +
      `= ${rewardRaw} base units.`,
      {
        asset: asset.symbol,
        assetClass: asset.assetClass,
        assetId: asset.assetId,
        rewardAmount: job.rewardAmount,
        rewardRaw: rewardRaw.toString(),
        minBalanceRaw: minBalanceRaw.toString()
      }
    );
  }

  resolveSupportedSettlementAsset(rewardAsset) {
    const symbol = normalizeAssetSymbol(rewardAsset);
    const assets = this.blockchainGateway?.config?.supportedAssets ?? [];
    return assets.find((asset) => normalizeAssetSymbol(asset.symbol) === symbol);
  }

  async sendToAgent(from, recipient, asset, amount, authorization = undefined) {
    return this.accountMutationService.agentTransfer(from, recipient, asset, amount, authorization);
  }

  async allocateIdleFunds(wallet, asset, amount, strategyId = "default-low-risk", strategy = undefined, options = {}) {
    if (strategy?.executionMode === "async_xcm") {
      return this.accountMutationService.requestStrategyDeposit(wallet, asset, amount, strategyId, strategy, options);
    }
    return this.accountMutationService.allocateIdleFunds(wallet, asset, amount, strategyId);
  }

  async deallocateIdleFunds(wallet, asset, amount, strategyId = "default-low-risk", strategy = undefined, options = {}) {
    if (strategy?.executionMode === "async_xcm") {
      return this.accountMutationService.requestStrategyWithdraw(wallet, asset, amount, strategyId, strategy, options);
    }
    return this.accountMutationService.deallocateIdleFunds(wallet, asset, amount, strategyId);
  }

  async recordStrategySnapshots(wallet, snapshots = []) {
    return this.accountMutationService.recordStrategySnapshots(wallet, snapshots);
  }

  async getBorrowCapacity(wallet, asset) {
    return this.accountMutationService.getBorrowCapacity(wallet, asset);
  }

  async borrow(wallet, asset, amount) {
    return this.accountMutationService.borrow(wallet, asset, amount);
  }

  async repay(wallet, asset, amount) {
    return this.accountMutationService.repay(wallet, asset, amount);
  }

  async getXcmRequest(requestId) {
    if (!this.blockchainGateway?.isEnabled()) {
      throw new ValidationError("XCM request lookup requires the blockchain gateway.");
    }
    return this.blockchainGateway.getXcmRequest(requestId);
  }

  async getXcmRequestAdapterRegistration(requestId, strategyId) {
    if (!this.blockchainGateway?.isEnabled()) {
      throw new ValidationError("XCM request adapter lookup requires the blockchain gateway.");
    }
    return this.blockchainGateway.getXcmRequestAdapterRegistration(requestId, strategyId);
  }

  async finalizeXcmRequest(requestId, outcome) {
    if (!this.blockchainGateway?.isEnabled()) {
      throw new ValidationError("XCM request finalization requires the blockchain gateway.");
    }
    const finalized = await this.blockchainGateway.finalizeXcmRequest(requestId, outcome);
    if (finalized?.strategyRequest?.account) {
      await this.accountMutationService.recordAsyncStrategySettlement(finalized);
    }
    return finalized;
  }

  async preflightXcmSettlementOutcome(requestId, outcome) {
    if (!this.blockchainGateway?.isEnabled()) {
      throw new ValidationError("XCM settlement preflight requires the blockchain gateway.");
    }
    if (typeof this.blockchainGateway.preflightXcmSettlementOutcome !== "function") {
      return { requestId, ok: true, strategyBacked: false };
    }
    return this.blockchainGateway.preflightXcmSettlementOutcome(requestId, outcome);
  }

  async observeXcmOutcome(requestId, outcome) {
    if (!this.xcmSettlementWatcher) {
      throw new ValidationError("XCM outcome observation requires the settlement watcher.");
    }
    return this.xcmSettlementWatcher.observeOutcome(requestId, {
      ...outcome,
      wrapperAddress: outcome?.wrapperAddress ?? this.blockchainGateway?.config?.xcmWrapperAddress
    });
  }

  async listXcmFinalizeExhausted(limit = 50) {
    if (!this.xcmSettlementWatcher) {
      throw new ValidationError("XCM finalize exhaustion listing requires the settlement watcher.");
    }
    return this.xcmSettlementWatcher.listFinalizeExhausted(limit);
  }

  async backfillBankXcmWatch(requestId, options = {}) {
    if (!this.bankXcmRuntime) {
      throw new ValidationError("Bank v2.2 runtime is disabled; watch backfill is unavailable.");
    }
    return this.bankXcmRuntime.backfillStagedRequestWatch({ requestId, ...options });
  }

  async dispatchBankXcmLeg(requestId, leg) {
    if (!this.bankXcmDispatcher) {
      throw new ValidationError("Bank v2.2 runtime is disabled; dispatch is unavailable.");
    }
    return this.bankXcmDispatcher.dispatch({ requestId, leg });
  }

  async clearMaintainerRepoCooldown({ repoId, actor, reason, now } = {}) {
    return clearMaintainerRepoCooldown({
      stateStore: this.stateStore,
      repoId,
      actor,
      reason,
      now,
      logger: this.logger
    });
  }

  async ingestVerification(sessionId, verdict, options = undefined) {
    const suppliedPreviousProgression = options
      && Object.prototype.hasOwnProperty.call(options, "previousProgression");
    const before = this.workerProgressionService && !suppliedPreviousProgression
      ? await this.stateStore.getSession(sessionId)
      : undefined;
    const previousProgression = suppliedPreviousProgression
      ? options.previousProgression
      : before
        ? await this.getWorkerProgressionSafely(before.wallet)
        : undefined;
    const settled = await this.verificationIngestionService.ingest(sessionId, verdict, options);
    if (!this.workerProgressionService || settled?.status !== "resolved") return settled;
    const progression = await this.getWorkerProgressionSafely(settled.wallet, {
      settlementSessionId: settled.sessionId,
      settlementSession: settled,
      previousProgression
    });
    if (!progression) return settled;
    try {
      const persisted = await this.stateStore.upsertSession({ ...settled, progression });
      const timestamp = persisted.resolvedAt ?? persisted.updatedAt ?? new Date().toISOString();
      if (progression.justChanged?.field === "tier") {
        this.eventBus?.publish?.({
          id: `wallet-graduated-${persisted.sessionId}`,
          topic: "ops.wallet_graduated",
          wallet: String(persisted.wallet ?? "").toLowerCase(),
          wallets: [String(persisted.wallet ?? "").toLowerCase()],
          sessionId: persisted.sessionId,
          jobId: persisted.jobId,
          timestamp,
          data: {
            from: progression.justChanged.from,
            to: progression.justChanged.to
          }
        });
      }
      if (
        persisted.claimEconomicsWaivedAtClaim === true
        && Number(persisted.claimNumber) === DEFAULT_ONBOARDING_WAIVER_CLAIM_COUNT
      ) {
        this.eventBus?.publish?.({
          id: `waiver-window-exhausted-${persisted.sessionId}`,
          topic: "ops.waiver_window_exhausted",
          wallet: String(persisted.wallet ?? "").toLowerCase(),
          wallets: [String(persisted.wallet ?? "").toLowerCase()],
          sessionId: persisted.sessionId,
          jobId: persisted.jobId,
          timestamp,
          data: { waiverSlotsTotal: DEFAULT_ONBOARDING_WAIVER_CLAIM_COUNT }
        });
      }
      return persisted;
    } catch (error) {
      this.logger?.warn?.(
        { sessionId, error: error?.message ?? String(error) },
        "worker_progression.persist_failed"
      );
      return settled;
    }
  }

  async resolveReceiptSignerContext(job) {
    return this.verificationIngestionService.resolveReceiptSignerContext(job);
  }

  /**
   * Return a platform-fault claimant's combined local claim lock. Local claims
   * debit claimStake + claimFee into one jobStakeLocked ledger bucket, so the
   * no-consequence return must move totalClaimLock back to liquid together.
   *
   * Chain-enabled runtimes are an explicit no-op: their claim economics are
   * held by EscrowCore and release remains part of arbitrator-only
   * resolveDispute. This method never calls a gateway money mutation.
   */
  async returnPlatformFaultClaimEconomics(session, job) {
    const custody = session?.claimStakeCustody;
    // Only the claim-time marker may authorize a local ledger release. Legacy
    // sessions predate that marker, and unknown future values must follow the
    // conservative chain-escrow path rather than infer custody from today's
    // runtime configuration.
    if (custody !== "backend_ledger") {
      return {
        custody: "chain_escrow",
        returned: false,
        reason: "arbitrator_resolution_required"
      };
    }

    const amount = session?.totalClaimLock === undefined
      ? Number(session?.claimStake ?? 0) + Number(session?.claimFee ?? 0)
      : Number(session.totalClaimLock);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new ValidationError("Platform-fault claim economics must be a non-negative number.");
    }
    if (amount === 0) {
      return { custody, returned: true, amount: 0 };
    }

    const asset = job?.rewardAsset;
    if (typeof asset !== "string" || !asset.trim()) {
      throw new ValidationError("Platform-fault claim economics require a reward asset.");
    }
    await this.accountMutationService.releaseJobStake(session.wallet, asset, amount);
    return { custody, returned: true, asset, amount };
  }

  /**
   * Public, sanitized counterpart to the providerOperations slice of
   * `getAdminStatus`. The full admin status carries `lastRun.errors[]` and
   * `lastRun.skipped[]`, which can include candidate URLs, query strings,
   * stack traces, or other internals. The public version strips both
   * arrays but preserves their counts and the human-readable `summary`,
   * so external trust dashboards can still answer "is each ingestion
   * provider healthy / running / at capacity?" without leaking internal
   * detail.
   */
  async getPublicProviderOperations() {
    const [
      githubIngestion,
      wikipediaIngestion,
      osvIngestion,
      openDataIngestion,
      standardsIngestion,
      openApiIngestion
    ] = await Promise.all([
      this.githubIssueIngestionScheduler?.getStatus?.() ?? PROVIDER_STATUS_FALLBACK,
      this.wikipediaMaintenanceIngestionScheduler?.getStatus?.() ?? PROVIDER_STATUS_FALLBACK,
      this.osvAdvisoryIngestionScheduler?.getStatus?.() ?? PROVIDER_STATUS_FALLBACK,
      this.openDataIngestionScheduler?.getStatus?.() ?? PROVIDER_STATUS_FALLBACK,
      this.standardsSpecIngestionScheduler?.getStatus?.() ?? PROVIDER_STATUS_FALLBACK,
      this.openApiSpecIngestionScheduler?.getStatus?.() ?? PROVIDER_STATUS_FALLBACK
    ]);
    const providerOperations = buildProviderOperations({
      githubIngestion,
      wikipediaIngestion,
      osvIngestion,
      openDataIngestion,
      standardsIngestion,
      openApiIngestion
    });
    return {
      providerOperations: sanitizeProviderOperations(providerOperations)
    };
  }
}

async function getCatalogueLaneStatusSafely(discipline) {
  if (typeof discipline?.getBoardSnapshot !== "function") {
    return { status: "unavailable", reason: "catalogue_lane_discipline_not_initialised", lanes: [] };
  }
  try {
    return await discipline.getBoardSnapshot();
  } catch (error) {
    return {
      status: "unavailable",
      reason: "catalogue_lane_status_read_failed",
      error: error?.message ?? "status_failed",
      lanes: []
    };
  }
}

async function getBankXcmRuntimeStatusSafely(runtime) {
  if (!runtime) return { enabled: false, readyForStaging: false };
  try {
    return await runtime.getStatus();
  } catch (error) {
    return { enabled: true, readyForStaging: false, error: error?.message ?? "status_failed" };
  }
}

async function getFirstWithdrawalGasGrantStatusSafely(provider) {
  if (typeof provider?.getGasGrantOpsStatus !== "function") {
    return { available: false, reason: "first_withdrawal_gas_grant_unavailable" };
  }
  try {
    return await provider.getGasGrantOpsStatus();
  } catch (error) {
    return {
      available: false,
      reason: "first_withdrawal_gas_grant_status_read_failed",
      error: error?.message ?? "status_failed"
    };
  }
}

function normalizeSpecHash(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/u.test(normalized) ? normalized : undefined;
}

function firstRecordedAddress(...values) {
  for (const value of values) {
    const normalized = String(value ?? "").trim().toLowerCase();
    if (
      /^0x[0-9a-f]{40}$/u.test(normalized)
      && normalized !== "0x0000000000000000000000000000000000000000"
    ) {
      return normalized;
    }
  }
  return null;
}

function firstRecordedSpecHash(...values) {
  for (const value of values) {
    const normalized = normalizeSpecHash(value);
    if (normalized && normalized !== `0x${"0".repeat(64)}`) return normalized;
  }
  return undefined;
}

async function resolveSiweAuthTelemetry(stateStore, { limit = 1000 } = {}) {
  const asOf = new Date().toISOString();
  const fallback = {
    totals: {
      noncesIssued: 0,
      verifiesSucceeded: 0,
      verificationGap: 0
    },
    walletCount: 0,
    wallets: [],
    walletWindowLimit: limit,
    windowSaturated: false,
    asOf,
    source: "backend_state_store",
    readable: false
  };
  if (typeof stateStore?.listSiweAuthActivity !== "function") {
    return fallback;
  }
  try {
    const wallets = await stateStore.listSiweAuthActivity({ limit });
    const records = Array.isArray(wallets) ? wallets : [];
    const totals = records.reduce(
      (sum, record) => ({
        noncesIssued: sum.noncesIssued + (Number(record?.noncesIssued) || 0),
        verifiesSucceeded: sum.verifiesSucceeded + (Number(record?.verifiesSucceeded) || 0),
        verificationGap: sum.verificationGap + (Number(record?.verificationGap) || 0)
      }),
      { noncesIssued: 0, verifiesSucceeded: 0, verificationGap: 0 }
    );
    return {
      totals,
      walletCount: records.length,
      wallets: records,
      walletWindowLimit: limit,
      windowSaturated: records.length >= limit,
      asOf,
      source: "backend_state_store",
      readable: true
    };
  } catch (error) {
    return {
      ...fallback,
      error: error?.message ?? "read_failed"
    };
  }
}
