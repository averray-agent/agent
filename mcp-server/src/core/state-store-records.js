const FINAL_FUNDED_JOB_STATUSES = new Set(["merged", "closed_unmerged", "open_stale", "reverted"]);

export function cloneJsonRecord(record) {
  return record === undefined ? undefined : JSON.parse(JSON.stringify(record));
}

export function normalizeContentHash(hash) {
  return String(hash ?? "").toLowerCase();
}

export function normalizeFundedJobId(jobId) {
  return String(jobId ?? "");
}

export function timestampScore(value, fallback = Date.now()) {
  return Date.parse(value ?? "") || fallback;
}

export function sliceWindow(records, { limit = 100, offset = 0 } = {}) {
  const start = Math.max(offset, 0);
  return records.slice(start, start + Math.max(limit, 0));
}

export function redisRangeFromLimitOffset(limit = 10, offset = 0) {
  const start = Math.max(offset, 0);
  return {
    start,
    stop: start + Math.max(limit - 1, 0)
  };
}

export function filterFinalFundedJobRecords(records, finalOnly = false) {
  return records.filter((record) => !finalOnly || FINAL_FUNDED_JOB_STATUSES.has(record?.finalStatus));
}

export function listFundedJobRecords(records, { limit = 100, offset = 0, finalOnly = false } = {}) {
  return sliceWindow(
    filterFinalFundedJobRecords([...records], finalOnly).sort((left, right) =>
      String(right.fundedAt ?? right.updatedAt ?? "").localeCompare(String(left.fundedAt ?? left.updatedAt ?? ""))
    ),
    { limit, offset }
  );
}

export function mergeXcmObservationRecord(existing, observation, { now = new Date().toISOString() } = {}) {
  const current = existing ?? {};
  return {
    ...current,
    ...observation,
    observedAt: observation.observedAt ?? current.observedAt ?? now,
    processed: Boolean(observation.processed ?? current.processed),
    attemptCount: Number(observation.attemptCount ?? current.attemptCount ?? 0)
  };
}

export function markXcmObservationProcessedRecord(current, result = undefined, { now = new Date().toISOString() } = {}) {
  if (!current) return undefined;
  const onChainOutcome = result?.onChainOutcome;
  return {
    ...current,
    ...(onChainOutcome ? {
      status: onChainOutcome.status,
      settledAssets: onChainOutcome.settledAssets,
      settledShares: onChainOutcome.settledShares,
      remoteRef: onChainOutcome.remoteRef,
      failureCode: onChainOutcome.failureCode
    } : {}),
    processed: true,
    processedAt: now,
    ...(result?.finalizeState ? { finalizeState: result.finalizeState } : {}),
    result,
    lastError: undefined,
    nextAttemptAt: undefined,
    retryDelayMs: undefined
  };
}

export function markXcmObservationFinalizeExhaustedRecord(
  current,
  error,
  {
    now = new Date().toISOString(),
    incrementAttempt = true,
    maxFinalizeAttempts = undefined
  } = {}
) {
  if (!current) return undefined;
  const attemptCount = Number(current.attemptCount ?? 0) + (incrementAttempt ? 1 : 0);
  return {
    ...current,
    processed: true,
    processedAt: now,
    finalizeState: "finalize_exhausted",
    attemptCount,
    maxFinalizeAttempts,
    lastError: error?.message ?? String(error ?? current.lastError ?? "unknown_error"),
    lastTriedAt: incrementAttempt ? now : current.lastTriedAt,
    nextAttemptAt: undefined,
    retryDelayMs: undefined
  };
}

export function markXcmObservationFailedRecord(
  current,
  error,
  { now = new Date().toISOString(), nextAttemptAt = undefined, retryDelayMs = undefined } = {}
) {
  if (!current) return undefined;
  return {
    ...current,
    processed: false,
    attemptCount: Number(current.attemptCount ?? 0) + 1,
    lastError: error?.message ?? String(error ?? "unknown_error"),
    lastTriedAt: now,
    nextAttemptAt,
    retryDelayMs
  };
}

export function mergeServiceStateRecord(existing, state, { now = new Date().toISOString() } = {}) {
  return {
    ...(existing ?? {}),
    ...state,
    updatedAt: now
  };
}

export function canonicalCapabilityGrantSubjectKey(subject) {
  const trimmed = String(subject ?? "").trim();
  if (!trimmed) return "";
  if (/^0x[a-fA-F0-9]+$/u.test(trimmed)) return trimmed.toLowerCase();
  return trimmed;
}

export function listCapabilityGrantRecords(records, { subject, status, limit = 100, offset = 0 } = {}) {
  const subjectKey = subject ? canonicalCapabilityGrantSubjectKey(subject) : undefined;
  return sliceWindow(
    filterCapabilityGrantRecords(records, { status })
      .filter((grant) => {
        if (subjectKey && canonicalCapabilityGrantSubjectKey(grant.subject) !== subjectKey) return false;
        return true;
      })
      .sort((left, right) => String(right.issuedAt ?? "").localeCompare(String(left.issuedAt ?? ""))),
    { limit, offset }
  );
}

export function filterCapabilityGrantRecords(records, { status } = {}) {
  const statusKey = status ? String(status).toLowerCase() : undefined;
  return [...records].filter((record) => {
    if (!record) return false;
    if (statusKey && record.status !== statusKey) return false;
    return true;
  });
}

export function listPlatformFaultRemediationRecords(
  records,
  { status, limit = 100, offset = 0 } = {}
) {
  const normalizedStatus = status ? String(status).trim().toLowerCase() : undefined;
  return sliceWindow(
    [...records]
      .filter(Boolean)
      .filter((record) => !normalizedStatus
        || String(record.status ?? "").toLowerCase() === normalizedStatus)
      .sort((left, right) => String(right.queuedAt ?? right.updatedAt ?? "")
        .localeCompare(String(left.queuedAt ?? left.updatedAt ?? ""))),
    { limit, offset }
  );
}

export function listL3PostingRequestRecords(
  records,
  { borrower, status, limit = 100, offset = 0 } = {}
) {
  const normalizedBorrower = borrower ? String(borrower).toLowerCase() : undefined;
  const normalizedStatus = status ? String(status).trim().toLowerCase() : undefined;
  return sliceWindow(
    [...records]
      .filter(Boolean)
      .filter((record) => !normalizedBorrower
        || String(record.borrower ?? "").toLowerCase() === normalizedBorrower)
      .filter((record) => !normalizedStatus
        || String(record.status ?? "").toLowerCase() === normalizedStatus)
      .sort((left, right) => String(right.createdAt ?? right.updatedAt ?? "")
        .localeCompare(String(left.createdAt ?? left.updatedAt ?? ""))),
    { limit, offset }
  );
}

export function listL3PostingRefusalRecords(
  records,
  { reason, limit = 100, offset = 0 } = {}
) {
  const normalizedReason = reason ? String(reason).trim().toLowerCase() : undefined;
  return sliceWindow(
    [...records]
      .filter(Boolean)
      .filter((record) => !normalizedReason
        || String(record.reason ?? "").toLowerCase() === normalizedReason)
      .sort((left, right) => String(right.refusedAt ?? "")
        .localeCompare(String(left.refusedAt ?? ""))),
    { limit, offset }
  );
}
