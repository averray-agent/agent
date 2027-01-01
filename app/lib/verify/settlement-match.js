import { decodeEventLog, parseAbiItem } from "viem";

import {
  ESCROW_CORE_ADDRESS,
  HUB_USDC_ADDRESS,
} from "./constants.js";
import { computeVerdictCoreCommitment } from "./canonical-content.js";

const SETTLEMENT_SPLIT = parseAbiItem(
  "event SettlementSplit(bytes32 indexed jobId, address indexed worker, address indexed treasuryAccount, address asset, uint256 workerAmount, uint256 protocolFeeAmount, uint16 protocolFeeBps)"
);
const JOB_CLOSED = parseAbiItem(
  "event JobClosed(bytes32 indexed jobId, address indexed worker, uint256 releasedAmount)"
);
const VERIFIED = parseAbiItem(
  "event Verified(bytes32 indexed jobId, address indexed verifier, bool approved, bytes32 reasonCode, bytes32 reasoningHash)"
);
const ERC20_TRANSFER = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)"
);

export function settlementTxHash(document) {
  return bytes32(document?.settlement?.settlementTx)
    ?? bytes32(document?.chainBinding?.verifiedTxHash)
    ?? null;
}

export function receiptNeedsPayoutCheck(document) {
  return Boolean(document?.settlement) || document?.verdict?.outcome === "approved";
}

export async function matchReceiptPayout({
  document,
  transactionReceipt,
  escrowAddress = ESCROW_CORE_ADDRESS,
  usdcAddress = HUB_USDC_ADDRESS,
  cryptoImpl = globalThis.crypto,
} = {}) {
  if (!receiptNeedsPayoutCheck(document)) {
    return {
      state: "not_applicable",
      detail: "This receipt has no settlement payout to match on chain.",
    };
  }

  const expectedTx = settlementTxHash(document);
  if (!expectedTx) {
    return failed("Approved receipt is missing settlementTx and chainBinding.verifiedTxHash.");
  }
  if (!transactionReceipt) {
    return failed("The named settlement transaction was not found on Polkadot Hub.");
  }

  const observedTx = bytes32(transactionReceipt.transactionHash ?? transactionReceipt.hash);
  if (observedTx !== expectedTx) {
    return failed(`Settlement transaction hash mismatch: receipt ${expectedTx}, chain ${observedTx ?? "missing"}.`);
  }
  if (!txSucceeded(transactionReceipt.status)) {
    return failed("The named settlement transaction did not succeed.");
  }

  const escrow = address(escrowAddress);
  const logs = Array.isArray(transactionReceipt.logs) ? transactionReceipt.logs : [];
  const settlementSplit = findEscrowEvent(logs, escrow, SETTLEMENT_SPLIT, "SettlementSplit");
  const jobClosed = findEscrowEvent(logs, escrow, JOB_CLOSED, "JobClosed");
  const transfers = findTokenTransfers(logs, address(usdcAddress));

  const expectedJobId = bytes32(document.chainJobId);
  const expectedWorker = address(document.settlement?.worker ?? document.worker);
  const expectedWorkerAmount = unsigned(document.settlement?.workerAmountRaw);
  const expectedFeeAmount = unsigned(document.settlement?.protocolFeeAmountRaw) ?? "0";
  const expectedAsset = address(document.settlement?.asset) ?? address(usdcAddress);

  if (settlementSplit) {
    if (expectedJobId && settlementSplit.jobId !== expectedJobId) {
      return failed("SettlementSplit jobId does not match the receipt chainJobId.");
    }
    if (expectedWorker && settlementSplit.worker !== expectedWorker) {
      return failed("SettlementSplit worker does not match the receipt worker.");
    }
    if (expectedWorkerAmount && settlementSplit.workerAmount !== expectedWorkerAmount) {
      return failed(
        `SettlementSplit workerAmount mismatch: event ${settlementSplit.workerAmount}, receipt ${expectedWorkerAmount}.`
      );
    }
    if (settlementSplit.protocolFeeAmount !== expectedFeeAmount) {
      return failed(
        `SettlementSplit protocolFeeAmount mismatch: event ${settlementSplit.protocolFeeAmount}, receipt ${expectedFeeAmount}.`
      );
    }
    if (expectedAsset && settlementSplit.asset !== expectedAsset) {
      return failed("SettlementSplit asset does not match the receipt settlement asset.");
    }
  }

  if (jobClosed) {
    if (expectedJobId && jobClosed.jobId !== expectedJobId) {
      return failed("JobClosed jobId does not match the receipt chainJobId.");
    }
    if (expectedWorker && jobClosed.worker !== expectedWorker) {
      return failed("JobClosed worker does not match the receipt worker.");
    }
    if (expectedWorkerAmount && jobClosed.releasedAmount !== expectedWorkerAmount) {
      return failed(
        `JobClosed releasedAmount mismatch: event ${jobClosed.releasedAmount}, receipt ${expectedWorkerAmount}.`
      );
    }
  }

  const matchingTransfer = transfers.find((transfer) =>
    (!expectedWorker || transfer.to === expectedWorker)
    && (!expectedWorkerAmount || transfer.value === expectedWorkerAmount)
  );

  if (!settlementSplit && !matchingTransfer) {
    return failed(
      "No matching EscrowCore SettlementSplit and no matching Hub USDC Transfer were found in the settlement transaction."
    );
  }

  let chainBinding = { state: "absent" };
  if (document.chainBinding) {
    chainBinding = await matchChainBinding({
      document,
      logs,
      escrow,
      cryptoImpl,
    });
    if (chainBinding.state !== "matched") {
      return failed(chainBinding.error);
    }
  }

  return {
    state: "matched",
    txHash: expectedTx,
    settlementSplit: settlementSplit ?? null,
    jobClosed: jobClosed ?? null,
    usdcTransfer: matchingTransfer ?? null,
    usdcTransferObserved: transfers.length > 0,
    usdcNote: matchingTransfer
      ? "Hub USDC Transfer matched the receipt worker and amount."
      : "Hub USDC emitted no matching Transfer log; payout matched via EscrowCore SettlementSplit.",
    chainBinding,
  };
}

async function matchChainBinding({ document, logs, escrow, cryptoImpl }) {
  const binding = document.chainBinding;
  const commitment = await computeVerdictCoreCommitment(document, cryptoImpl);
  if (commitment !== bytes32(binding.committedVerdictHash)) {
    return {
      state: "mismatch",
      error: `Receipt commitment mismatch: binding ${binding.committedVerdictHash ?? "missing"}, reproduced ${commitment}.`,
    };
  }
  const expectedLogIndex = Number(binding.logIndex);
  const log = logs.find((candidate) =>
    logIndexOf(candidate) === expectedLogIndex
    && address(candidate.address) === escrow
  );
  if (!log) {
    return {
      state: "mismatch",
      error: `Verified log ${expectedLogIndex} was not emitted by the configured EscrowCore.`,
    };
  }
  const parsed = decodeNamedLog(log, VERIFIED, "Verified");
  if (!parsed) {
    return { state: "mismatch", error: `Log ${expectedLogIndex} is not a Verified event.` };
  }
  if (bytes32(document.chainJobId) && parsed.jobId !== bytes32(document.chainJobId)) {
    return { state: "mismatch", error: "Verified event jobId does not match the receipt chainJobId." };
  }
  if (parsed.reasoningHash !== commitment) {
    return {
      state: "mismatch",
      error: `Verified event commitment mismatch: event ${parsed.reasoningHash}, reproduced ${commitment}.`,
    };
  }
  if (parsed.approved !== true) {
    return { state: "mismatch", error: "Verified event is not an approval." };
  }
  return {
    state: "matched",
    commitment,
    logIndex: expectedLogIndex,
    verifiedTxHash: bytes32(binding.verifiedTxHash),
  };
}

function findEscrowEvent(logs, escrow, abiItem, name) {
  for (const log of logs) {
    if (address(log.address) !== escrow) continue;
    const parsed = decodeNamedLog(log, abiItem, name);
    if (parsed) return parsed;
  }
  return null;
}

function findTokenTransfers(logs, token) {
  const transfers = [];
  for (const log of logs) {
    if (address(log.address) !== token) continue;
    const parsed = decodeNamedLog(log, ERC20_TRANSFER, "Transfer");
    if (parsed) transfers.push(parsed);
  }
  return transfers;
}

function decodeNamedLog(log, abiItem, name) {
  try {
    const decoded = decodeEventLog({
      abi: [abiItem],
      data: log.data,
      topics: log.topics,
    });
    if (decoded.eventName !== name) return null;
    return normalizeArgs(decoded.args);
  } catch {
    return null;
  }
}

function normalizeArgs(args) {
  const normalized = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (typeof value === "bigint") normalized[key] = value.toString();
    else if (typeof value === "string" && value.startsWith("0x")) normalized[key] = value.toLowerCase();
    else normalized[key] = value;
  }
  return normalized;
}

function txSucceeded(status) {
  if (status === 1 || status === "1" || status === true) return true;
  if (typeof status === "string" && /^0x0*1$/iu.test(status)) return true;
  return false;
}

function logIndexOf(log) {
  const value = log?.logIndex ?? log?.index;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && value.startsWith("0x")) return Number.parseInt(value, 16);
  if (typeof value === "string" && /^\d+$/u.test(value)) return Number(value);
  return -1;
}

function address(value) {
  return typeof value === "string" && /^0x[a-fA-F0-9]{40}$/u.test(value) ? value.toLowerCase() : null;
}

function bytes32(value) {
  return typeof value === "string" && /^0x[a-fA-F0-9]{64}$/u.test(value) ? value.toLowerCase() : null;
}

function unsigned(value) {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return String(value);
  return typeof value === "string" && /^\d+$/u.test(value) ? value : null;
}

function failed(error) {
  return { state: "mismatch", error };
}
