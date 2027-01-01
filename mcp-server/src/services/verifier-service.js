import { AVERRAY_CLAIMANT_LABELS } from "../core/maintainer-surface-policy.js";
import { randomUUID } from "node:crypto";
import { POSTER_REVIEW_HANDLER } from "../core/receipt-verifier-handlers.js";
import { hasVerifiedGithubMerge } from "../core/github-merge-policy.js";
import { observeMaintainerPullRequest } from "../core/maintainer-repo-cooldown.js";
import { verdictForStorage } from "../core/github-claim-guardrails.js";
import { projectOverturnedVerification } from "../core/operator-overturn.js";
import { VerifierRegistry } from "./verifier-handlers.js";
import { withPinnedRepositoryIdentity } from "./github-repository-identity-backfill.js";
import { hashCanonicalContent } from "../core/canonical-content.js";
import {
  buildVerificationAuditFields,
  jobWithVerifierConfigSnapshot
} from "../core/verifier-contract.js";
import { assertSessionCanReceiveVerification } from "../core/session-state-machine.js";
import { normalizeSubmission } from "../core/submission.js";
import { ConflictError, NotFoundError, ValidationError } from "../core/errors.js";
import { getJobSchema, validateAgainstSchema } from "../core/job-schema-registry.js";
import { normalizeSubmitPayloadShape, validateSubmissionContract } from "../core/job-execution-service.js";
import {
  assertJobSnapshotIntegrity,
  requireJobSnapshot
} from "../core/job-snapshot.js";
import { buildPlatformFaultRemediationMarker } from "../core/platform-fault-remediation.js";
import { transitionSession } from "../core/session-state-machine.js";
import { classifyEscrowInvalidState } from "../blockchain/escrow-core-errors.js";
import { PlatformFaultRemediationService } from "./platform-fault-remediation-service.js";
import {
  buildWorkReceiptVerdictCore,
  computeVerdictCoreCommitment
} from "../core/work-receipt.js";

// EscrowCore JobState enum: None=0, Open=1, Claimed=2, Submitted=3, Rejected=4,
// Disputed=5, Closed=6. resolveSinglePayout only runs from Submitted and reverts
// once the job has been resolved (approved→Closed, rejected→Rejected) — used to
// make verifySubmission idempotent across a post-payout persistence failure.
const ESCROW_JOB_STATE_REJECTED = 4;
const ESCROW_JOB_STATE_CLOSED = 6;
export const ESCROW_JOB_STATE_SUBMITTED = 3;
export const CHAIN_STATE_DIVERGED_STATUS = "chain_state_diverged";
export const BROKERED_SUBMIT_RETRY_PENDING_OUTCOME = "brokered_submit_retry_pending";
const ESCROW_JOB_STATE_LABELS = Object.freeze([
  "none",
  "open",
  "claimed",
  "submitted",
  "rejected",
  "disputed",
  "closed"
]);

export { POSTER_REVIEW_HANDLER };
export const POSTER_REVIEW_HANDLER_VERSION = 1;

function requireSubmittedGithub(session) {
  if (!session) throw new ConflictError("Session not found.", "session_not_found");
  if (session.status !== "submitted" || session.operatorOverturn) {
    throw new ConflictError("Only submitted sessions are eligible.", "session_not_submitted");
  }
  const { job } = requireJobSnapshot(session);
  if ((job.verifierConfig?.handler ?? job.verifierMode) !== "github_pr") {
    throw new ConflictError("A GitHub PR session is required.", "not_github_pr");
  }
  return job;
}

export class VerifierService {
  constructor(
    platformService,
    stateStore,
    blockchainGateway = undefined,
    registry = new VerifierRegistry(),
    options = {}
  ) {
    this.platformService = platformService;
    this.stateStore = stateStore;
    this.blockchainGateway = blockchainGateway;
    this.registry = registry;
    this.creditBookKeeper = undefined;
    this.eventBus = options.eventBus ?? platformService?.eventBus;
    this.logger = options.logger ?? console;
    this.platformFaultRemediationService = options.platformFaultRemediationService
      ?? new PlatformFaultRemediationService({
        stateStore,
        gateway: blockchainGateway,
        eventBus: platformService?.eventBus,
        logger: platformService?.logger
      });
  }

  setCreditBookKeeper(creditBookKeeper) {
    this.creditBookKeeper = creditBookKeeper;
  }

  async rejectUpstreamGone(payload, adminWallet) {
    if (typeof payload?.sessionId !== "string" || !payload.sessionId.trim()
      || typeof payload.reason !== "string" || !payload.reason.trim() || payload.reason.length > 500
      || (payload.preview !== undefined && typeof payload.preview !== "boolean")
      || Object.keys(payload).some((key) => !["sessionId", "reason", "preview"].includes(key))) {
      throw new ValidationError("Supply sessionId, a non-empty reason of up to 500 characters and optional boolean preview.");
    }
    const sessionId = payload.sessionId.trim();
    const session = await this.stateStore.getSession(sessionId);
    const job = requireSubmittedGithub(session);
    const verdict = { jobId: job.id, handler: "github_pr", handlerVersion: 1,
      outcome: "rejected", reasonCode: "GITHUB_PR_UPSTREAM_GONE", detail: payload.reason.trim() };
    if (session.receiptCommitment && session.receiptCommitment.preparedVerdict?.detail !== verdict.detail) {
      throw new ConflictError("Retry with the original rejection reason.", "rejection_reason_mismatch");
    }
    await this.githubPrReview.confirmMissingPullRequest(session);
    if (payload.preview === true) return { ...verdict, sessionId, preview: true };

    // Only this server-side source can supply the decision. Bind the live
    // check to the same submitted evidence under the normal settlement lock.
    return this.verifySubmission({ sessionId, expectOutcome: "rejected" }, {
      adminWallet,
      evaluate: async (current) => {
        requireSubmittedGithub(current);
        if (current.jobId !== job.id || hashCanonicalContent(current.submission) !== hashCanonicalContent(session.submission)) {
          throw new ConflictError("Submission changed during the live check.", "submission_changed");
        }
        await this.githubPrReview.requireCurrentGone(sessionId);
        return verdict;
      }
    });
  }

  async verifySubmission({ sessionId, evidence = undefined, metadataURI = "ipfs://pending-badge", preview = false, expectOutcome = undefined }, decision = undefined) {
    if (preview) return this.previewSubmission({ sessionId, evidence });
    const key = `verifier-settlement:${sessionId}`;
    const owner = randomUUID();
    const locked = await this.stateStore.acquireClaimLock?.(key, owner, 300);
    if (locked === false) throw new ConflictError("This session already has a verifier run in progress.", "verification_in_progress");
    try {
      return await this.executeSubmissionVerification({ sessionId, evidence, metadataURI, expectOutcome }, decision);
    } finally {
      if (locked) await this.stateStore.releaseClaimLock?.(key, owner);
    }
  }

  async executeSubmissionVerification({ sessionId, evidence, metadataURI, expectOutcome }, decision) {
    const guarded = expectOutcome !== undefined;
    const storedSession = await this.stateStore.getSession(sessionId);
    const definition = storedSession?.jobSnapshot?.definition;
    const githubPr = (definition?.verifierConfig?.handler ?? definition?.verifierMode) === "github_pr";
    let session = guarded || githubPr
      ? storedSession
      : await this.platformService.resumeSession(sessionId);
    if (!session) throw new NotFoundError("Unknown session: " + sessionId, "session_not_found");
    if (session.operatorOverturn) throw new ConflictError("An operator overturn requires an arbitrator verdict; use preview for read-only review.", "overturn_requires_arbitration");
    assertSessionCanReceiveVerification(session);
    const { job, snapshot } = requireJobSnapshot(session);
    let previousProgression, liveJob;
    const chainJobId = session.chainJobId ?? session.jobId;
    const prepareChainContext = async () => {
      // Capture progression before settlement can mint a badge or advance it.
      previousProgression = await this.platformService.getWorkerProgressionSafely?.(session.wallet);
      ({ liveJob } = await assertJobSnapshotIntegrity(session, this.blockchainGateway));
      const reconciliation = await this.reconcileBrokeredSubmitDivergence({ session, liveJob });
      liveJob = reconciliation.liveJob;
      session = reconciliation.session ?? session;
      return reconciliation.result;
    };
    // Outcome-guarded and GitHub calls evaluate first: reconciliation can write
    // or send a tx, so even an unguarded operator call must pass the merge gate.
    if (!guarded && !githubPr) {
      const result = await prepareChainContext();
      if (result) return result;
    }
    const verificationInput = this.resolveVerificationInput(session, evidence);
    const validatedVerificationInput = this.validateVerificationInput(job, verificationInput, {
      pinnedSchema: snapshot.outputSchema?.schema
    });
    let verdict = decision ? await decision.evaluate(session) : await this.registry.evaluate(
      await withPinnedRepositoryIdentity(job, this.stateStore),
      validatedVerificationInput,
      verificationClaimantContext(session)
    );
    // Preview stays read-only. A maintainer close is the GitHub observation
    // (closed and not merged), never our own rejection of a pull request that
    // is still open.
    try {
      await observeMaintainerPullRequest({
        stateStore: this.stateStore,
        lookup: verdict?.githubLookup,
        job,
        sessionStatus: session.status,
        claimedAt: session.claimedAt,
        submittedAt: session.submittedAt,
        logger: this.logger
      });
    } catch {
      this.logger?.warn?.({
        event: "maintainer_repo_cooldown_observe_failed",
        sessionId,
        code: "maintainer_repo_cooldown_observe_failed"
      }, "maintainer_repo_cooldown_observe_failed");
    }
    if (guarded && verdict.outcome !== expectOutcome) {
      throw new ConflictError("The freshly evaluated verdict does not match the expected outcome.",
        "verdict_outcome_mismatch", { expected: expectOutcome, actual: verdict.outcome });
    }
    // An open green preview is useful evidence, not permission to pay before merge.
    if (githubPr && verdict.outcome === "approved" && !hasVerifiedGithubMerge(verdict.githubLookup)) {
      throw new ConflictError("An upstream-verified merge is required before approving this GitHub PR.", "merge_required");
    }
    if (guarded || githubPr) {
      const result = await prepareChainContext();
      if (result) return result;
    }
    const disputeReasoningHash = hashCanonicalContent({
      handler: verdict.handler,
      handlerVersion: verdict.handlerVersion,
      outcome: verdict.outcome,
      reasonCode: verdict.reasonCode,
      details: verdict.details ?? null
    });
    let platformFaultRemediation;
    if (verdict.outcome === "platform_fault") {
      if (verdict.workerConsequence && verdict.workerConsequence !== "none") {
        throw new Error("A platform_fault verdict must carry workerConsequence none.");
      }
      verdict = { ...verdict, workerConsequence: "none" };
      // The claim-time custody marker keeps this decision independent of the
      // gateway's current availability. Backend-ledger claim stake + fee can be
      // returned through existing ledger authority in this flow. Chain-held
      // economics deliberately stay in EscrowCore: only the queued arbitrator
      // resolveDispute action may release them.
      try {
        await this.platformService.returnPlatformFaultClaimEconomics?.(session, job);
      } catch (error) {
        // Economics return is recoverable through the arbitrator remediation.
        // It must never prevent that remediation from being queued or wedge
        // this submitted session in every scheduler pass.
        try {
          this.platformFaultRemediationService.logger?.warn?.(
            { sessionId, jobId: session.jobId, err: error },
            "platform_fault.claim_economics_return_failed"
          );
        } catch {
          // A broken observer cannot become another scheduler-fatal path.
        }
      }
      platformFaultRemediation = await this.platformFaultRemediationService.escalate({
        session,
        verdict,
        reasoningHash: disputeReasoningHash
      });
      if (platformFaultRemediation) {
        verdict = {
          ...verdict,
          internalRemediation: buildPlatformFaultRemediationMarker(platformFaultRemediation)
        };
      }
    }

    // Idempotent settle. resolveSinglePayout mutates on-chain state BEFORE the
    // verdict is persisted below; if a prior attempt settled on-chain but then
    // failed to persist (e.g. a Redis blip), the session is left 'submitted'
    // while the reward was already paid, and a naive retry would call
    // resolveSinglePayout again and revert InvalidState (the contract only
    // settles from Submitted) — wedging the session forever. A retry therefore
    // reconstructs the exact chain receipt before any terminal local write. If
    // that proof is unavailable, the session remains submitted; it must never
    // converge to resolved/rejected without the evidence.
    let payoutTx;
    const settlementOutcome = verdict.outcome === "approved" || verdict.outcome === "rejected";
    let settlementPreparation;
    if (settlementOutcome && this.blockchainGateway?.isEnabled()) {
      const observedState = normalizeEscrowJobState(liveJob?.state);
      const alreadySettled = observedState === ESCROW_JOB_STATE_REJECTED
        || observedState === ESCROW_JOB_STATE_CLOSED;
      const prepareSettlement = async () => {
        settlementPreparation ??= await this.prepareNonDisputeSettlement({
          session,
          job,
          verdict,
          verificationInput: validatedVerificationInput,
          metadataURI
        });
        return settlementPreparation;
      };
      if (alreadySettled) {
        await prepareSettlement();
        if (typeof this.blockchainGateway.recoverSinglePayoutReceipt !== "function") {
          throw new Error(
            `Job ${chainJobId} is already settled on-chain, but the gateway cannot reconstruct its receipt.`
          );
        }
        payoutTx = await this.blockchainGateway.recoverSinglePayoutReceipt(chainJobId, {
          outcome: verdict.outcome,
          worker: session.wallet,
          submittedAt: session.submittedAt,
          reasoningHash: settlementPreparation.commitment
        });
      } else if (observedState !== ESCROW_JOB_STATE_SUBMITTED) {
        return this.parkChainStateDivergence({
          session,
          chainJobId,
          observedState,
          stage: "pre_resolve"
        });
      } else if (this.blockchainGateway.resolveSinglePayout) {
        await prepareSettlement();
        try {
          payoutTx = await this.blockchainGateway.resolveSinglePayout(
            chainJobId,
            verdict.outcome === "approved",
            verdict.reasonCode,
            metadataURI,
            settlementPreparation.commitment
          );
        } catch (error) {
          const invalidState = classifyEscrowInvalidState(error);
          if (!invalidState) throw error;
          let racedJob;
          try {
            racedJob = await this.blockchainGateway.getJob(chainJobId);
          } catch (readError) {
            this.logger.warn?.(
              { sessionId, jobId: chainJobId, err: readError },
              "verifier.chain_state_reread_failed"
            );
          }
          return this.parkChainStateDivergence({
            session,
            chainJobId,
            observedState: normalizeEscrowJobState(racedJob?.state),
            stage: "resolve_invalid_state",
            customError: invalidState.name,
            selector: invalidState.selector
          });
        }
      }
    }
    this.assertTerminalChainEvidence({
      chainJobId,
      verdict,
      payoutTx,
      commitment: settlementPreparation?.commitment
    });

    return this.persistBrokeredDecision({
      session,
      job,
      verdict,
      verificationInput: validatedVerificationInput,
      metadataURI: platformFaultRemediation?.resolution?.metadataURI ?? metadataURI,
      payoutTx,
      previousProgression,
      preparedVerdict: settlementPreparation?.preparedVerdict,
      adminWallet: decision?.adminWallet,
      receiptContext: settlementPreparation?.receiptContext
    });
  }

  async previewSubmission({ sessionId, evidence = undefined }) {
    // Intentionally bypass resume/progression, chain reconciliation, settlement
    // preparation and ingestion. Even a rejected session can be inspected from
    // its own immutable job snapshot, with no catalogue or gateway dependency.
    const session = await this.stateStore.getSession(sessionId);
    if (!session) throw new NotFoundError("Unknown session: " + sessionId, "session_not_found");
    const { job, snapshot } = requireJobSnapshot(session);
    const input = this.validateVerificationInput(job, this.resolveVerificationInput(session, evidence), {
      pinnedSchema: snapshot.outputSchema?.schema
    });
    const verdict = await this.registry.evaluate(await withPinnedRepositoryIdentity(job, this.stateStore), input, verificationClaimantContext(session));
    // Settlement advice only: do not change the computed outcome or handler's
    // blockers, since the poller must still observe an open green approval.
    if ((job.verifierConfig?.handler ?? job.verifierMode) === "github_pr" && verdict.githubLookup?.merged !== true) {
      return { ...verdict, blockers: [...new Set([...(verdict.blockers ?? []), "upstream PR not merged"])], sessionId, preview: true };
    }
    return { ...verdict, sessionId, preview: true };
  }

  async prepareNonDisputeSettlement({
    session,
    job,
    verdict,
    verificationInput,
    metadataURI,
    receiptContext = undefined
  }) {
    if (verdict?.outcome !== "approved" && verdict?.outcome !== "rejected") {
      throw new Error("Verdict-core settlement preparation requires an approved or rejected outcome.");
    }
    const existing = session?.receiptCommitment;
    if (existing) {
      const reproduced = computeVerdictCoreCommitment(existing.verdictCore);
      const preparedReproduced = computeVerdictCoreCommitment(
        existing.preparedVerdict?.receiptVerdictCore
      );
      if (
        existing.version !== "work-receipt-verdict-core-v1"
        || existing.outcome !== verdict.outcome
        || existing.reasonCode !== verdict.reasonCode
        || existing.commitment !== reproduced
        || preparedReproduced !== reproduced
        || existing.preparedVerdict?.receiptVerdictCoreCommitment !== reproduced
      ) {
        throw new Error("Persisted receipt commitment does not match the current non-dispute verdict.");
      }
      const receiptContext = await this.platformService.resolveReceiptSignerContext?.(job);
      if (!receiptContext) {
        throw new Error("Verdict-core settlement preparation requires receipt signer context.");
      }
      return {
        commitment: reproduced,
        preparedVerdict: existing.preparedVerdict,
        receiptContext
      };
    }
    let preparedVerdict = this.buildPersistedVerdict({
      session,
      job,
      verdict,
      verificationInput,
      metadataURI
    });
    const resolvedContext = receiptContext
      ?? await this.platformService.resolveReceiptSignerContext?.(job);
    if (!resolvedContext) {
      throw new Error("Verdict-core settlement preparation requires receipt signer context.");
    }
    const verdictCore = buildWorkReceiptVerdictCore({
      session,
      job,
      verification: preparedVerdict,
      context: resolvedContext
    });
    const commitment = computeVerdictCoreCommitment(verdictCore);
    preparedVerdict = {
      ...preparedVerdict,
      receiptVerdictCore: verdictCore,
      receiptVerdictCoreCommitment: commitment
    };
    await this.stateStore.upsertSession({
      ...session,
      receiptCommitment: {
        version: "work-receipt-verdict-core-v1",
        outcome: verdict.outcome,
        reasonCode: verdict.reasonCode,
        commitment,
        verdictCore,
        preparedVerdict
      }
    });
    return {
      commitment,
      preparedVerdict,
      receiptContext: resolvedContext
    };
  }

  /**
   * Persist a decision whose chain mutation was authorized by an existing
   * broker path rather than by a verifier handler. Poster review uses this
   * after resolveSinglePayout (or the reject+openDispute escalation pair) so
   * badges, run receipts, funded-job state, and verification results converge
   * through the same ingestion machinery as /verifier/run.
   */
  async ingestBrokeredDecision({
    sessionId,
    outcome,
    reasonCode,
    metadataURI,
    reasoningHash,
    payoutTx = undefined,
    details = undefined,
    handler = POSTER_REVIEW_HANDLER,
    handlerVersion = POSTER_REVIEW_HANDLER_VERSION,
    previousProgression = undefined,
    preparedVerdict = undefined,
    receiptContext = undefined
  }) {
    const session = await this.platformService.resumeSession(sessionId);
    assertSessionCanReceiveVerification(session, { reason: "brokered_review_decision" });
    const { job, snapshot } = await assertJobSnapshotIntegrity(session, this.blockchainGateway);
    const verificationInput = this.resolveVerificationInput(session);
    const verdict = {
      handler,
      handlerVersion,
      outcome,
      reasonCode,
      reasoningHash,
      ...(details?.decidingWallet ? { verifier: details.decidingWallet } : {}),
      details,
      verificationInput
    };
    return this.persistBrokeredDecision({
      session,
      job,
      verdict,
      verificationInput,
      metadataURI,
      payoutTx,
      previousProgression,
      preparedVerdict,
      receiptContext
    });
  }

  async persistBrokeredDecision({
    session,
    job,
    verdict,
    verificationInput,
    metadataURI,
    payoutTx,
    previousProgression = undefined,
    adminWallet = undefined,
    preparedVerdict = undefined,
    receiptContext = undefined
  }) {
    const sessionId = session.sessionId;
    const persistedVerdict = {
      ...(preparedVerdict ?? this.buildPersistedVerdict({
        session,
        job,
        verdict,
        verificationInput,
        metadataURI
      })),
      ...(payoutTx ? { payoutTx } : {}),
      ...(payoutTx?.settlement ? { settlement: payoutTx.settlement } : {})
    };
    const auditFields = buildVerificationAuditFields(job, { verdict, verificationInput });
    const settledSession = await this.platformService.ingestVerification(
      sessionId,
      persistedVerdict,
      { payoutTx, previousProgression, receiptContext, adminWallet }
    );
    if (payoutTx && settledSession?.payoutTx?.txHash !== payoutTx.txHash) {
      throw new Error(
        `Terminal session ${sessionId} was persisted without its payout receipt in the first write.`
      );
    }
    const result = {
      ...persistedVerdict,
      sessionId,
      metadataURI,
      ...(payoutTx ? { payoutTx } : {}),
      ...auditFields,
      session: settledSession,
      ...(settledSession?.progression ? { progression: settledSession.progression } : {})
    };

    // Collection is deliberately downstream of the terminal session write.
    // An expired/missing borrower authorization can pause amortization, but it
    // can never make a proven worker payout fail or revert its local receipt.
    if (verdict.outcome === "approved" && payoutTx?.settlement && this.creditBookKeeper) {
      result.creditSweep = await this.creditBookKeeper.afterSettlement({
        session: settledSession,
        payoutTx
      });
    }

    return result;
  }

  buildPersistedVerdict({ session, job, verdict, verificationInput, metadataURI }) {
    const auditFields = buildVerificationAuditFields(job, { verdict, verificationInput });
    const stored = verdictForStorage(verdict);
    return {
      ...stored,
      sessionId: session.sessionId,
      metadataURI,
      environment: verdict.environment ?? {
        kind: "node",
        runtime: process.release.name,
        version: process.version
      },
      ...auditFields
    };
  }

  assertTerminalChainEvidence({ chainJobId, verdict, payoutTx, commitment = undefined }) {
    if (!this.blockchainGateway?.isEnabled?.()) return;
    if (verdict.outcome !== "approved" && verdict.outcome !== "rejected") return;
    if (!payoutTx?.txHash || Number(payoutTx.status) !== 1) {
      throw new Error(
        `Refusing terminal ${verdict.outcome} transition for ${chainJobId} without a successful chain receipt.`
      );
    }
    if (verdict.outcome === "approved" && !payoutTx.settlement) {
      throw new Error(
        `Refusing approved transition for ${chainJobId} without chain-verified payout settlement evidence.`
      );
    }
    if (!commitment || payoutTx?.verifiedEvent?.reasoningHash !== commitment) {
      throw new Error(
        `Refusing terminal ${verdict.outcome} transition for ${chainJobId} without its verdict-core commitment in the Verified event.`
      );
    }
  }

  async parkChainStateDivergence({
    session,
    chainJobId,
    observedState,
    stage,
    customError = undefined,
    selector = undefined,
    details = undefined,
    sessionPatch = undefined
  }) {
    const current = await this.stateStore.getSession(session.sessionId) ?? session;
    if (current.status === CHAIN_STATE_DIVERGED_STATUS) {
      return chainStateDivergenceResult(current);
    }
    const parkedAt = new Date().toISOString();
    const divergence = {
      reason: CHAIN_STATE_DIVERGED_STATUS,
      expectedState: ESCROW_JOB_STATE_SUBMITTED,
      expectedStateLabel: escrowJobStateLabel(ESCROW_JOB_STATE_SUBMITTED),
      observedState,
      observedStateLabel: escrowJobStateLabel(observedState),
      stage,
      ...(customError ? { customError } : {}),
      ...(selector ? { selector } : {}),
      ...(details ?? {}),
      observedAt: parkedAt
    };
    const transitioned = transitionSession(current, CHAIN_STATE_DIVERGED_STATUS, {
      reason: CHAIN_STATE_DIVERGED_STATUS,
      timestamp: parkedAt,
      metadata: divergence
    });
    const parked = await this.stateStore.upsertSession({
      ...transitioned,
      chainJobId,
      chainStateDivergence: divergence,
      ...(sessionPatch ?? {})
    });
    this.eventBus?.publish?.({
      id: `chain-state-diverged-${session.sessionId}-${Date.parse(parkedAt)}`,
      topic: "verifier.chain_state_diverged",
      source: "chain",
      phase: "settlement",
      severity: "warn",
      sessionId: session.sessionId,
      jobId: chainJobId,
      wallet: session.wallet,
      wallets: [session.wallet].filter(Boolean),
      correlationId: session.sessionId,
      timestamp: parkedAt,
      data: divergence
    });
    this.logger.warn?.(
      { sessionId: session.sessionId, jobId: chainJobId, ...divergence },
      "verifier.chain_state_diverged"
    );
    return chainStateDivergenceResult(parked);
  }

  async parkExpiredBrokeredSubmit({ session, recovery }) {
    const remediation = await this.platformFaultRemediationService.enqueueBrokeredSubmitExpiry({
      session,
      live: recovery.liveJob,
      evidenceHash: recovery.evidenceHash,
      claimExpiresAt: recovery.claimExpiresAt,
      attempts: recovery.attempts
    });
    const restoredAt = new Date().toISOString();
    return this.parkChainStateDivergence({
      session,
      chainJobId: session.chainJobId ?? session.jobId,
      observedState: normalizeEscrowJobState(recovery.liveJob?.state),
      stage: "brokered_submit_expired",
      details: {
        evidenceHash: recovery.evidenceHash,
        claimExpiresAt: recovery.claimExpiresAt,
        attempts: recovery.attempts,
        workerConsequence: "none",
        remediationId: remediation?.id
      },
      sessionPatch: {
        workerConsequence: "none",
        onboardingWaiverConsumptionExemptedAt: restoredAt,
        onboardingWaiverConsumptionExemption: {
          reason: "brokered_submit_expired_platform_fault",
          source: "state_store",
          restoredAt
        },
        ...(remediation
          ? { internalRemediation: buildPlatformFaultRemediationMarker(remediation) }
          : {})
      }
    });
  }

  async reconcileSubmittedChainState({ sessionId }) {
    const session = await this.platformService.resumeSession(sessionId);
    assertSessionCanReceiveVerification(session);
    const { liveJob } = await assertJobSnapshotIntegrity(session, this.blockchainGateway);
    const reconciliation = await this.reconcileBrokeredSubmitDivergence({ session, liveJob });
    return reconciliation.result ?? {
      outcome: "brokered_submit_ready",
      sessionId,
      jobId: session.chainJobId ?? session.jobId,
      observedState: normalizeEscrowJobState(reconciliation.liveJob?.state)
    };
  }

  async reconcileBrokeredSubmitDivergence({ session, liveJob }) {
    if (
      !this.blockchainGateway?.isEnabled?.()
      || typeof this.platformService.reconcileBrokeredSubmit !== "function"
      || normalizeEscrowJobState(liveJob?.state) !== 2
    ) {
      return { liveJob, session };
    }
    const sessionId = session.sessionId;
    const chainJobId = session.chainJobId ?? session.jobId;
    const recovery = await this.platformService.reconcileBrokeredSubmit(sessionId);
    const reconciledLiveJob = recovery.liveJob ?? liveJob;
    if (recovery.status === "expired") {
      return {
        liveJob: reconciledLiveJob,
        result: await this.parkExpiredBrokeredSubmit({
          session: recovery.session ?? session,
          recovery
        })
      };
    }
    if (recovery.status === "deferred") {
      return {
        liveJob: reconciledLiveJob,
        result: {
          outcome: BROKERED_SUBMIT_RETRY_PENDING_OUTCOME,
          reasonCode: recovery.reason ?? "BROKERED_SUBMIT_RETRY_PENDING",
          sessionId,
          jobId: chainJobId,
          retryAt: recovery.retryAt,
          attempts: recovery.attempts
        }
      };
    }
    if (recovery.status === "diverged") {
      return {
        liveJob: reconciledLiveJob,
        result: await this.parkChainStateDivergence({
          session,
          chainJobId,
          observedState: normalizeEscrowJobState(reconciledLiveJob?.state),
          stage: "brokered_submit_reconcile"
        })
      };
    }
    return { liveJob: reconciledLiveJob, session: recovery.session ?? session };
  }

  async replayVerification(sessionId) {
    const session = await this.platformService.resumeSession(sessionId);
    const { job, snapshot } = await assertJobSnapshotIntegrity(session, this.blockchainGateway);
    const existing = await this.stateStore.getVerificationResult(sessionId);
    const verificationInput = existing?.verificationInput ?? this.resolveVerificationInput(session);
    const replayJob = jobWithVerifierConfigSnapshot(job, existing?.verifierConfigSnapshot);
    const validatedVerificationInput = this.validateVerificationInput(replayJob, verificationInput, {
      pinnedSchema: snapshot.outputSchema?.schema
    });
    const verdict = await this.registry.evaluate(
      await withPinnedRepositoryIdentity(replayJob, this.stateStore),
      validatedVerificationInput,
      verificationClaimantContext(session)
    );
    const auditFields = buildVerificationAuditFields(replayJob, { verdict, verificationInput: validatedVerificationInput });
    const replayResult = {
      ...verdict,
      sessionId,
      replay: true,
      originalOutcome: existing?.outcome,
      ...auditFields
    };

    const drift = detectReplayDrift({ existing, verdict, auditFields });
    if (drift) {
      replayResult.replayDrift = drift;
    }

    return replayResult;
  }

  async getResult(sessionId) {
    const result = await this.stateStore.getVerificationResult(sessionId);
    const session = await this.stateStore.getSession(sessionId);
    if (session?.operatorOverturn) return verdictForStorage(projectOverturnedVerification(session, result));
    if (result) {
      return verdictForStorage(result);
    }
    // No verdict persisted yet. If the session exists and is awaiting
    // verification (submitted, or disputed pending human resolution), report a
    // distinct "verifying" status with the timestamp it has been waiting since,
    // so a worker who just submitted sees in-progress + elapsed latency instead
    // of an indistinguishable not_found. Any other state falls through to
    // not_found (the route maps a null return to { status: "not_found" }).
    if (session && (session.status === "submitted" || session.status === "disputed")) {
      const observation = await this.stateStore.getMutationReceipt?.("github_pr_review_observation", sessionId);
      const code = observation?.workerAction;
      const actionable = code === "claimant_line_missing" || code === "claimant_line_mismatched";
      return {
        ...(actionable ? { workerAction: {
          code,
          message: "Edit the pull request description to include one labelled line with the claimant wallet or claim session. The next review run will re-read it.",
          acceptedLabels: AVERRAY_CLAIMANT_LABELS
        } } : {}),
        status: "verifying",
        sessionId,
        sessionStatus: session.status,
        awaitingSince: session.disputedAt ?? session.submittedAt ?? null
      };
    }
    return null;
  }

  // Verifier-scoped discovery of submissions awaiting verification. Scans the
  // recent-session window for sessions still in `submitted` (no verdict yet) and
  // returns a lightweight queue tagged with each job's verifier mode, so a
  // verifier can find pending work without the admin-only /admin/sessions view.
  // `scanned`/`window` are surfaced so the recent-window bound isn't silent.
  async listPendingVerifications({ limit = 50 } = {}) {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50;
    const window = Math.min(Math.max(safeLimit * 4, 200), 500);
    const sessions = (await this.platformService.listRecentSessions?.(window)) ?? [];
    const pending = [];
    for (const session of sessions) {
      if (session?.status !== "submitted" || session.verification) continue;
      let verifierMode = null;
      let integrityFailure = null;
      try {
        const { job } = requireJobSnapshot(session);
        verifierMode = job?.verifierConfig?.handler ?? job?.verifierMode ?? null;
      } catch (error) {
        verifierMode = null;
        integrityFailure = {
          code: error?.code ?? "job_snapshot_invalid",
          message: error?.message ?? String(error)
        };
      }
      pending.push({
        sessionId: session.sessionId,
        jobId: session.jobId,
        wallet: session.wallet,
        verifierMode,
        ...(integrityFailure ? { integrityFailure } : {}),
        submittedAt: session.submittedAt ?? null,
        awaitingSince: session.submittedAt ?? null
      });
      if (pending.length >= safeLimit) break;
    }
    return { pending, count: pending.length, scanned: sessions.length, window };
  }

  listHandlers() {
    return this.registry.listHandlers();
  }

  listHandlerMetadata() {
    return this.registry.listHandlerMetadata?.() ?? this.listHandlers().map((id) => ({ id }));
  }

  resolveVerificationInput(session, overrideEvidence = undefined) {
    if (overrideEvidence !== undefined) {
      return session?.submission && typeof overrideEvidence === "string" && !overrideEvidence.length
        ? session.submission
        : overrideEvidence;
    }
    if (session?.submission) {
      return session.submission;
    }
    return "";
  }

  validateVerificationInput(job, verificationInput, { pinnedSchema = undefined } = {}) {
    const schema = pinnedSchema ?? getJobSchema(job?.outputSchemaRef, { registrations: job?.schemaRegistrations });
    if (!schema) {
      return verificationInput;
    }

    const normalized = isNormalizedSubmission(verificationInput)
      ? verificationInput
      : normalizeSubmission(normalizeSubmitPayloadShape(job.outputSchemaRef, verificationInput, {
        registrations: job.schemaRegistrations
      }));
    if (normalized.kind !== "structured") {
      validateSubmissionContract(job.outputSchemaRef, normalized, {
        path: "verificationInput",
        registrations: job.schemaRegistrations
      });
    } else {
      validateAgainstSchema(normalized.structured, schema, "verificationInput");
    }
    return normalized;
  }
}

function normalizeEscrowJobState(value) {
  const state = Number(value);
  return Number.isInteger(state) && state >= 0 ? state : null;
}

function escrowJobStateLabel(state) {
  return state === null
    ? "unknown"
    : ESCROW_JOB_STATE_LABELS[state] ?? `unknown_${state}`;
}

function chainStateDivergenceResult(session) {
  return {
    outcome: CHAIN_STATE_DIVERGED_STATUS,
    reasonCode: "CHAIN_STATE_DIVERGED",
    sessionId: session.sessionId,
    jobId: session.chainJobId ?? session.jobId,
    chainStateDivergence: session.chainStateDivergence,
    session
  };
}

function detectReplayDrift({ existing, verdict, auditFields }) {
  if (!existing) {
    return undefined;
  }
  const drift = {};

  const capturedHandler = existing.handler;
  const liveHandler = verdict?.handler;
  if (capturedHandler && liveHandler && capturedHandler !== liveHandler) {
    drift.handler = { captured: capturedHandler, live: liveHandler };
  }

  const capturedHandlerVersion = existing.handlerVersion;
  const liveHandlerVersion = verdict?.handlerVersion;
  if (
    capturedHandlerVersion !== undefined
    && liveHandlerVersion !== undefined
    && capturedHandlerVersion !== liveHandlerVersion
  ) {
    drift.handlerVersion = { captured: capturedHandlerVersion, live: liveHandlerVersion };
  }

  const capturedEvidenceSchemaRef = existing.evidenceSchemaRef;
  const liveEvidenceSchemaRef = auditFields?.evidenceSchemaRef;
  if (
    capturedEvidenceSchemaRef
    && liveEvidenceSchemaRef
    && capturedEvidenceSchemaRef !== liveEvidenceSchemaRef
  ) {
    drift.evidenceSchemaRef = { captured: capturedEvidenceSchemaRef, live: liveEvidenceSchemaRef };
  }

  const capturedPolicyVersion = existing.verifierPolicyVersion;
  const livePolicyVersion = auditFields?.verifierPolicyVersion;
  if (
    capturedPolicyVersion !== undefined
    && livePolicyVersion !== undefined
    && capturedPolicyVersion !== livePolicyVersion
  ) {
    drift.verifierPolicyVersion = { captured: capturedPolicyVersion, live: livePolicyVersion };
  }

  // verifierConfigHash drift means the stored snapshot disagrees with the
  // snapshot we just hashed -- snapshot corruption, not config evolution.
  const capturedConfigHash = existing.verifierConfigHash;
  const liveConfigHash = auditFields?.verifierConfigHash;
  if (capturedConfigHash && liveConfigHash && capturedConfigHash !== liveConfigHash) {
    drift.verifierConfigHash = { captured: capturedConfigHash, live: liveConfigHash };
  }

  return Object.keys(drift).length > 0 ? drift : undefined;
}

function isNormalizedSubmission(input) {
  if (!input || typeof input !== "object") {
    return false;
  }
  if (input.kind === "structured" && "structured" in input) {
    return true;
  }
  return input.kind === "text" && typeof input.evidenceText === "string";
}

function verificationClaimantContext(session) {
  return {
    claimantWallet: session?.wallet,
    claimSessionId: session?.sessionId
  };
}
