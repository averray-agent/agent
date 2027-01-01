import { PUBLIC_API_ORIGIN } from "./constants.js";

const RECEIPT_ID_RE = /^0x[a-fA-F0-9]{64}$/u;

export function isReceiptId(value) {
  return typeof value === "string" && RECEIPT_ID_RE.test(value.trim());
}

export function unwrapReceiptDocument(value) {
  if (!isPlainObject(value)) {
    throw new Error("Receipt input must be a JSON object.");
  }
  if (/receipt-envelope|badge-list-item/u.test(String(value.schemaVersion ?? ""))) {
    if (!["averray.receipt-envelope.v1", "averray.badge-list-item.v1"].includes(value.schemaVersion) || !isPlainObject(value.document)) {
      throw new Error("Receipt envelope has an unsupported version or missing signed document.");
    }
    return value.document;
  }
  return value;
}

export function parseReceiptInput(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw !== "string") {
    throw new Error("Paste a signed receipt JSON document, envelope, or receipt id.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Paste a signed receipt JSON document, envelope, or receipt id.");
  }
  if (isReceiptId(trimmed)) {
    return { receiptId: trimmed.toLowerCase() };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) {
      throw new Error("Receipt JSON must be an object.");
    }
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("Receipt JSON could not be parsed.");
    }
    throw error;
  }
}

export function receiptLookupUrl(receiptId, apiOrigin = PUBLIC_API_ORIGIN) {
  if (!isReceiptId(receiptId)) {
    throw new Error("Receipt id must be a 0x-prefixed 32-byte hash.");
  }
  return `${String(apiOrigin).replace(/\/+$/u, "")}/receipts/${receiptId.trim().toLowerCase()}`;
}

export async function loadReceiptInput(raw, {
  fetchImpl = globalThis.fetch,
  apiOrigin = PUBLIC_API_ORIGIN,
} = {}) {
  const parsed = parseReceiptInput(raw);
  if (isPlainObject(parsed) && isReceiptId(parsed.receiptId) && Object.keys(parsed).length === 1) {
    if (typeof fetchImpl !== "function") {
      throw new Error("Receipt lookup requires fetch.");
    }
    const response = await fetchImpl(receiptLookupUrl(parsed.receiptId, apiOrigin), {
      headers: { accept: "application/json" },
      cache: "no-store",
    });
    if (!response?.ok) {
      throw new Error(`Receipt lookup failed (HTTP ${response?.status ?? "unknown"}).`);
    }
    return response.json();
  }
  return parsed;
}

function isPlainObject(value) {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
