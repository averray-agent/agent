/**
 * Browser/Node SHA-256 over the same canonical JSON used by work-receipt
 * content addresses and verdict-core commitments.
 *
 * This mirrors mcp-server/src/core/canonical-content.js: object keys sorted,
 * arrays keep order, undefined object fields omitted, finite numbers only.
 */

export function canonicalizeContent(value) {
  if (value === null) return "null";

  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Canonical content numbers must be finite.");
    }
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizeContent(entry)).join(",")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalizeContent(value[key])}`);
    return `{${entries.join(",")}}`;
  }

  throw new Error(`Unsupported canonical content type: ${typeof value}.`);
}

export async function hashCanonicalContent(value, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.subtle) {
    throw new Error("SHA-256 is unavailable in this session.");
  }
  const bytes = new TextEncoder().encode(canonicalizeContent(value));
  const digest = await cryptoImpl.subtle.digest("SHA-256", bytes);
  return `0x${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export async function hashWorkReceiptContent(document, cryptoImpl = globalThis.crypto) {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new Error("Work receipt content must be a JSON object.");
  }
  const {
    receiptId: _receiptId,
    canonicalUrl: _canonicalUrl,
    signers: _signers,
    signature: _signature,
    ...content
  } = document;
  return hashCanonicalContent(content, cryptoImpl);
}

export async function computeVerdictCoreCommitment(document, cryptoImpl = globalThis.crypto) {
  if (!document || typeof document !== "object" || Array.isArray(document)) {
    throw new Error("Verdict-core commitment requires a receipt-shaped JSON object.");
  }
  const verdictCore = {};
  for (const section of ["intent", "execution", "verdict"]) {
    const value = document[section];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Verdict-core commitment requires root section ${section}.`);
    }
    verdictCore[section] = value;
  }
  return hashCanonicalContent(verdictCore, cryptoImpl);
}
