import { verifyReceiptSignature, resolveReceiptJwksUrl } from "../ui/receipt-signature-verification.js";
import { hashWorkReceiptContent } from "./canonical-content.js";
import { readSettlementTransaction } from "./chain-payout.js";
import { PUBLIC_API_ORIGIN } from "./constants.js";
import { loadReceiptInput, unwrapReceiptDocument } from "./receipt-document.js";
import {
  matchReceiptPayout,
  receiptNeedsPayoutCheck,
  settlementTxHash,
} from "./settlement-match.js";

/**
 * @param {{
 *   input: unknown,
 *   fetchImpl?: typeof fetch,
 *   cryptoImpl?: Crypto,
 *   jwksUrl?: string,
 *   apiOrigin?: string,
 *   readSettlement?: typeof readSettlementTransaction,
 * }} options
 */
export async function verifyPublicReceipt({
  input,
  fetchImpl = globalThis.fetch,
  cryptoImpl = globalThis.crypto,
  jwksUrl = resolveReceiptJwksUrl(
    typeof process !== "undefined" ? process.env.NEXT_PUBLIC_API_BASE_URL : PUBLIC_API_ORIGIN
  ),
  apiOrigin = resolvePublicApiOrigin(),
  readSettlement = readSettlementTransaction,
} = {}) {
  const loaded = await loadReceiptInput(input, { fetchImpl, apiOrigin });
  const document = unwrapReceiptDocument(loaded);
  const signature = await verifyReceiptSignature({
    document: loaded,
    fetchImpl,
    cryptoImpl,
    jwksUrl,
  });
  const contentAddress = await verifyContentAddress(document, cryptoImpl);
  const payout = await verifyPayout({
    document,
    fetchImpl,
    cryptoImpl,
    readSettlement,
  });

  return {
    document,
    envelope: loaded !== document ? loaded : null,
    signature,
    contentAddress,
    payout,
    overall: overallState({ signature, contentAddress, payout }),
  };
}

async function verifyContentAddress(document, cryptoImpl) {
  if (document?.schemaVersion !== "averray.work-receipt.v1") {
    return {
      state: "not_applicable",
      detail: "Content-address check applies to averray.work-receipt.v1 documents.",
    };
  }
  const expected = typeof document.receiptId === "string" ? document.receiptId.toLowerCase() : "";
  if (!/^0x[a-f0-9]{64}$/u.test(expected)) {
    return { state: "failed", error: "Work receipt is missing a receiptId content address." };
  }
  try {
    const reproduced = await hashWorkReceiptContent(document, cryptoImpl);
    if (reproduced !== expected) {
      return {
        state: "failed",
        error: `Work receipt content address mismatch: expected ${expected}, reproduced ${reproduced}.`,
        expected,
        reproduced,
      };
    }
    return { state: "verified", receiptId: expected };
  } catch (error) {
    return { state: "failed", error: error?.message ?? String(error) };
  }
}

async function verifyPayout({ document, fetchImpl, cryptoImpl, readSettlement }) {
  if (!receiptNeedsPayoutCheck(document)) {
    return {
      state: "not_applicable",
      detail: "This receipt has no on-chain payout to verify.",
    };
  }
  const txHash = settlementTxHash(document);
  if (!txHash) {
    return {
      state: "mismatch",
      error: "Approved receipt is missing a settlement transaction hash.",
    };
  }
  try {
    const chain = await readSettlement({ txHash, fetchImpl });
    const match = await matchReceiptPayout({
      document,
      transactionReceipt: chain.transactionReceipt,
      cryptoImpl,
    });
    return {
      ...match,
      source: chain.source,
      sourceLabel: chain.sourceLabel,
      fallbackReason: chain.fallbackReason,
      txHash,
    };
  } catch (error) {
    return {
      state: "unavailable",
      error: error?.message ?? String(error),
      txHash,
    };
  }
}

function resolvePublicApiOrigin() {
  const configured = typeof process !== "undefined" ? process.env.NEXT_PUBLIC_API_BASE_URL : undefined;
  if (typeof configured === "string" && configured.trim()) {
    return configured.trim().replace(/\/+$/u, "");
  }
  return typeof window !== "undefined" ? "/api" : PUBLIC_API_ORIGIN;
}

function overallState({ signature, contentAddress, payout }) {
  if (signature.state === "failed" || contentAddress.state === "failed" || payout.state === "mismatch") {
    return "failed";
  }
  if (signature.state === "unavailable" || payout.state === "unavailable") {
    return "unavailable";
  }
  if (signature.state === "unsigned") {
    return "unsigned";
  }
  if (
    signature.state === "verified"
    && (contentAddress.state === "verified" || contentAddress.state === "not_applicable")
    && (payout.state === "matched" || payout.state === "not_applicable")
  ) {
    return "verified";
  }
  return "incomplete";
}
