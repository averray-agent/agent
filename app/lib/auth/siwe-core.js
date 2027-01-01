export const SIWE_SIGN_TIMEOUT_MS = 90_000;

export class WalletSignTimeoutError extends Error {
  constructor() {
    super("The wallet did not return a signature in time. No sign-in was completed.");
    this.name = "WalletSignTimeoutError";
    this.code = "wallet_sign_timeout";
  }
}

export class WalletSignCancelledError extends Error {
  constructor() {
    super("Sign-in cancelled. No signature was submitted.");
    this.name = "WalletSignCancelledError";
    this.code = "wallet_sign_cancelled";
  }
}

/** EIP-1193 personal_sign expects a 0x-prefixed hex UTF-8 payload. */
export function encodePersonalSignMessage(message) {
  const bytes = new TextEncoder().encode(String(message ?? ""));
  let hex = "0x";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

function waitForSignature(request, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, new WalletSignCancelledError());
    const timer = timeoutMs > 0
      ? setTimeout(() => finish(reject, new WalletSignTimeoutError()), timeoutMs)
      : null;
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(request).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

export async function prepareSiwe({ provider, fetcher, nonceUrl }) {
  const accounts = await provider.request({ method: "eth_requestAccounts" });
  const wallet = Array.isArray(accounts) ? accounts[0] : undefined;
  if (!wallet) throw new Error("Wallet returned no accounts. Unlock the wallet and retry.");

  const response = await fetcher(nonceUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.message) throw new Error(`/auth/nonce failed (${response.status})`);
  return { provider, wallet, message: payload.message };
}

export async function completeSiwe({
  prepared,
  fetcher,
  verifyUrl,
  timeoutMs = SIWE_SIGN_TIMEOUT_MS,
  signal,
} = {}) {
  const signature = await waitForSignature(
    prepared.provider.request({
      method: "personal_sign",
      params: [encodePersonalSignMessage(prepared.message), prepared.wallet],
    }),
    { timeoutMs, signal },
  );
  if (signal?.aborted) throw new WalletSignCancelledError();
  const response = await fetcher(verifyUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: prepared.message, signature }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.token || !payload.expiresAt) {
    throw new Error(`/auth/verify failed (${response.status})`);
  }
  return {
    token: payload.token,
    wallet: payload.wallet ?? prepared.wallet,
    expiresAt: payload.expiresAt,
    roles: Array.isArray(payload.roles)
      ? payload.roles.filter((role) => typeof role === "string")
      : [],
  };
}
