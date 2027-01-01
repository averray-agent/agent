import { randomUUID } from "node:crypto";

import { canonicalGrantSubjectKey } from "./capability-grants.js";
import { ConflictError } from "./errors.js";

export const OWNER_SERVICE_TOKEN_LOCK_TTL_SECONDS = 10;
export const OWNER_SERVICE_TOKEN_LOCK_RETRY_ATTEMPTS = 50;
export const OWNER_SERVICE_TOKEN_LOCK_RETRY_DELAY_MS = 20;

const LOCAL_WALLET_LOCKS = new Map();

export function ownerServiceTokenLockId(sessionSubject) {
  return `owner-service-tokens:${canonicalGrantSubjectKey(sessionSubject)}`;
}

export async function withOwnerServiceTokenWalletLock({
  stateStore,
  sessionSubject,
  operation,
  logger,
  ttlSeconds = OWNER_SERVICE_TOKEN_LOCK_TTL_SECONDS,
  retryAttempts = OWNER_SERVICE_TOKEN_LOCK_RETRY_ATTEMPTS,
  retryDelayMs = OWNER_SERVICE_TOKEN_LOCK_RETRY_DELAY_MS
} = {}) {
  const lockId = ownerServiceTokenLockId(sessionSubject);
  if (typeof stateStore?.acquireClaimLock === "function") {
    return withStoreLock({
      stateStore,
      lockId,
      operation,
      logger,
      ttlSeconds,
      retryAttempts,
      retryDelayMs
    });
  }
  return withLocalLock(lockId, operation);
}

async function withStoreLock({
  stateStore,
  lockId,
  operation,
  logger,
  ttlSeconds,
  retryAttempts,
  retryDelayMs
}) {
  const owner = randomUUID();
  for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
    if (await stateStore.acquireClaimLock(lockId, owner, ttlSeconds)) {
      const heartbeat = startLockHeartbeat({
        stateStore,
        lockId,
        owner,
        ttlSeconds,
        logger
      });
      let result;
      let operationError;
      try {
        result = await operation();
      } catch (error) {
        operationError = error;
      }
      heartbeat.stop();
      try {
        await stateStore.releaseClaimLock?.(lockId, owner);
      } catch (error) {
        logger?.warn?.(
          { err: error, lockId },
          "owner_service_token.lock_release_failed"
        );
      }
      if (operationError) {
        throw operationError;
      }
      if (heartbeat.lost()) {
        logger?.warn?.({ lockId }, "owner_service_token.lock_lost_after_success");
      }
      return result;
    }
    await sleep(retryDelayMs);
  }
  throw new ConflictError(
    "Another worker-token change is already in progress for this wallet.",
    "owner_service_token_lock_busy"
  );
}

function startLockHeartbeat({ stateStore, lockId, owner, ttlSeconds, logger }) {
  let lost = false;
  let stopped = false;
  const intervalMs = Math.max(200, Math.floor((ttlSeconds * 1000) / 3));

  const renew = async () => {
    if (stopped || lost) return;
    try {
      const extended = typeof stateStore.extendClaimLock === "function"
        ? await stateStore.extendClaimLock(lockId, owner, ttlSeconds)
        : await stateStore.acquireClaimLock(lockId, owner, ttlSeconds);
      if (!extended) {
        lost = true;
        logger?.warn?.({ lockId }, "owner_service_token.lock_renew_failed");
      }
    } catch (error) {
      lost = true;
      logger?.warn?.(
        { err: error, lockId },
        "owner_service_token.lock_renew_failed"
      );
    }
  };

  const timer = setInterval(() => {
    void renew();
  }, intervalMs);
  timer.unref?.();

  return {
    lost: () => lost,
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}

async function withLocalLock(lockId, operation) {
  const previous = LOCAL_WALLET_LOCKS.get(lockId) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  LOCAL_WALLET_LOCKS.set(lockId, queued);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (LOCAL_WALLET_LOCKS.get(lockId) === queued) {
      LOCAL_WALLET_LOCKS.delete(lockId);
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
