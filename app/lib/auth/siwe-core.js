import { stringToHex } from "viem";

export async function prepareSiwe({ provider, fetcher, nonceUrl, account, signal }) {
  const wallet = account ?? (await provider.request({ method: "eth_requestAccounts" }))?.[0];
  signal?.throwIfAborted();
  if (!wallet) throw new Error("Wallet returned no accounts. Unlock the wallet and retry.");

  const response = await fetcher(nonceUrl, {
    signal,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.message) throw new Error(`/auth/nonce failed (${response.status})`);
  return { provider, wallet, message: payload.message };
}

export async function completeSiwe({ prepared, fetcher, verifyUrl, assertCurrent, signal }) {
  assertCurrent?.();
  const signature = await prepared.provider.request({
    method: "personal_sign",
    params: [stringToHex(prepared.message), prepared.wallet],
  });
  signal?.throwIfAborted();
  assertCurrent?.();
  const response = await fetcher(verifyUrl, {
    signal,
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
