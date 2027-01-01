import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { webcrypto } from "node:crypto";

import canonicalize from "canonicalize";

import { BADGE_RECEIPT_KID, BADGE_RECEIPT_TYP } from "../ui/receipt-signature-verification.js";
import { hashWorkReceiptContent } from "./canonical-content.js";
import { readSettlementTransaction } from "./chain-payout.js";
import { verifyPublicReceipt } from "./public-receipt-verify.js";
import { matchReceiptPayout } from "./settlement-match.js";

const liveReceiptUrl = new URL("./fixtures/passtas-work-receipt.json", import.meta.url);
const liveTxUrl = new URL("./fixtures/passtas-settlement-tx.json", import.meta.url);
const SIGNED_AT = "2026-10-08T06:49:45.186Z";

test("live work receipt content address and EscrowCore settlement match the Hub transaction", async () => {
  const envelope = JSON.parse(await readFile(liveReceiptUrl, "utf8"));
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  const document = envelope.document;

  assert.equal(await hashWorkReceiptContent(document, webcrypto), document.receiptId);

  const match = await matchReceiptPayout({
    document,
    transactionReceipt,
    cryptoImpl: webcrypto,
  });
  assert.equal(match.state, "matched");
  assert.equal(match.settlementSplit.workerAmount, "1000000");
  assert.equal(match.jobClosed.releasedAmount, "1000000");
  assert.equal(match.chainBinding.state, "matched");
  assert.equal(match.usdcTransfer, null);
  assert.match(match.usdcNote, /no matching Transfer log/u);
});

test("signed receipt verification succeeds and reports the fallback chain source", async () => {
  const envelope = JSON.parse(await readFile(liveReceiptUrl, "utf8"));
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  const signed = await resignWorkReceipt(envelope.document);

  const result = await verifyPublicReceipt({
    input: { schemaVersion: "averray.receipt-envelope.v1", document: signed.document, unsignedPresentation: envelope.unsignedPresentation },
    cryptoImpl: webcrypto,
    jwksUrl: "https://api.averray.test/.well-known/badge-receipt-jwks.json",
    fetchImpl: async () => ({ ok: true, async json() { return { keys: [signed.jwk] }; } }),
    readSettlement: (options) => readSettlementTransaction({
      ...options,
      lightClient: async () => {
        throw new Error("PAPI/smoldot synced Asset Hub, but the light client cannot serve eth_getTransactionReceipt.");
      },
      ethRpc: async () => ({ transactionReceipt, chainId: 420420419, rpcUrl: "https://eth-rpc.polkadot.io/" }),
    }),
  });

  assert.equal(result.signature.state, "verified");
  assert.equal(result.contentAddress.state, "verified");
  assert.equal(result.payout.state, "matched");
  assert.equal(result.payout.source, "eth-rpc");
  assert.match(result.payout.sourceLabel, /eth-rpc\.polkadot\.io/u);
  assert.match(result.payout.fallbackReason, /cannot serve eth_getTransactionReceipt/u);
  assert.equal(result.overall, "verified");
});

test("tampered receipt fails signature and content-address checks", async () => {
  const envelope = JSON.parse(await readFile(liveReceiptUrl, "utf8"));
  const signed = await resignWorkReceipt(envelope.document);
  const tampered = {
    ...signed.document,
    settlement: { ...signed.document.settlement, workerAmountRaw: "1" },
  };

  const result = await verifyPublicReceipt({
    input: tampered,
    cryptoImpl: webcrypto,
    jwksUrl: "https://api.averray.test/.well-known/badge-receipt-jwks.json",
    fetchImpl: async () => ({ ok: true, async json() { return { keys: [signed.jwk] }; } }),
    readSettlement: async () => {
      throw new Error("payout read should still run after a local mismatch");
    },
  });

  assert.equal(result.signature.state, "failed");
  assert.equal(result.contentAddress.state, "failed");
  assert.equal(result.overall, "failed");
});

test("on-chain payout mismatch is detected when SettlementSplit amounts diverge", async () => {
  const envelope = JSON.parse(await readFile(liveReceiptUrl, "utf8"));
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  const document = {
    ...envelope.document,
    settlement: { ...envelope.document.settlement, workerAmountRaw: "999" },
  };

  const match = await matchReceiptPayout({
    document,
    transactionReceipt,
    cryptoImpl: webcrypto,
  });
  assert.equal(match.state, "mismatch");
  assert.match(match.error, /workerAmount mismatch/u);
});

test("Verified event commitment mismatch is detected", async () => {
  const envelope = JSON.parse(await readFile(liveReceiptUrl, "utf8"));
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  const document = {
    ...envelope.document,
    verdict: { ...envelope.document.verdict, reasonCode: "MUTATED" },
  };

  const match = await matchReceiptPayout({
    document,
    transactionReceipt,
    cryptoImpl: webcrypto,
  });
  assert.equal(match.state, "mismatch");
  assert.match(match.error, /commitment mismatch/u);
});

test("light client success skips the fallback RPC and labels the smoldot source", async () => {
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  let fallbackCalls = 0;
  const result = await readSettlementTransaction({
    txHash: transactionReceipt.transactionHash,
    lightClient: async () => ({ transactionReceipt, finalizedBlock: 25160928 }),
    ethRpc: async () => {
      fallbackCalls += 1;
      throw new Error("fallback should not run");
    },
  });
  assert.equal(result.source, "papi-smoldot");
  assert.equal(result.sourceLabel, "PAPI + smoldot light client");
  assert.equal(fallbackCalls, 0);
});

test("light client failure falls back to the public Hub RPC", async () => {
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  const result = await readSettlementTransaction({
    txHash: transactionReceipt.transactionHash,
    lightClient: async () => {
      throw new Error("PAPI/smoldot light client could not sync a finalized Polkadot Hub block.");
    },
    ethRpc: async ({ txHash }) => {
      assert.equal(txHash, transactionReceipt.transactionHash);
      return { transactionReceipt, chainId: 420420419, rpcUrl: "https://eth-rpc.polkadot.io/" };
    },
  });
  assert.equal(result.source, "eth-rpc");
  assert.match(result.fallbackReason, /could not sync/u);
  assert.equal(result.transactionReceipt.transactionHash, transactionReceipt.transactionHash);
});

test("receipt id lookup fetches the public envelope before verification", async () => {
  const envelope = JSON.parse(await readFile(liveReceiptUrl, "utf8"));
  const transactionReceipt = JSON.parse(await readFile(liveTxUrl, "utf8"));
  const signed = await resignWorkReceipt(envelope.document);
  const receiptId = signed.document.receiptId;

  const result = await verifyPublicReceipt({
    input: receiptId,
    cryptoImpl: webcrypto,
    apiOrigin: "https://api.averray.test",
    jwksUrl: "https://api.averray.test/.well-known/badge-receipt-jwks.json",
    fetchImpl: async (url) => {
      if (String(url).includes("/receipts/")) {
        assert.equal(url, `https://api.averray.test/receipts/${receiptId}`);
        return { ok: true, async json() { return { schemaVersion: "averray.receipt-envelope.v1", document: signed.document }; } };
      }
      return { ok: true, async json() { return { keys: [signed.jwk] }; } };
    },
    readSettlement: async () => ({
      source: "eth-rpc",
      sourceLabel: "Fallback JSON-RPC https://eth-rpc.polkadot.io/",
      fallbackReason: "test",
      transactionReceipt,
    }),
  });

  assert.equal(result.overall, "verified");
});

async function resignWorkReceipt(document) {
  const { signature: _signature, ...unsigned } = document;
  unsigned.receiptId = await hashWorkReceiptContent(unsigned, webcrypto);
  unsigned.canonicalUrl = `https://averray.com/receipts/${unsigned.receiptId}`;
  unsigned.receiptId = await hashWorkReceiptContent(unsigned, webcrypto);

  const keyPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  Object.assign(jwk, { alg: "ES256", kid: BADGE_RECEIPT_KID, use: "sig" });
  const protectedHeader = {
    alg: "ES256",
    kid: BADGE_RECEIPT_KID,
    signedAt: SIGNED_AT,
    typ: BADGE_RECEIPT_TYP,
  };
  const protectedSegment = base64url(new TextEncoder().encode(canonicalize(protectedHeader)));
  const payloadSegment = base64url(new TextEncoder().encode(canonicalize(unsigned)));
  const signingInput = new TextEncoder().encode(`${protectedSegment}.${payloadSegment}`);
  const signatureBytes = new Uint8Array(await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    keyPair.privateKey,
    signingInput
  ));
  return {
    jwk,
    document: {
      ...unsigned,
      signature: {
        alg: "ES256",
        kid: BADGE_RECEIPT_KID,
        sig: `${protectedSegment}..${base64url(signatureBytes)}`,
        signedAt: SIGNED_AT,
      },
    },
  };
}

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}
