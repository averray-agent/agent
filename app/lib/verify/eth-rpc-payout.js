import {
  ETH_RPC_TIMEOUT_MS,
  FALLBACK_ETH_RPC_URL,
  POLKADOT_HUB_CHAIN_ID,
  POLKADOT_HUB_CHAIN_ID_HEX,
} from "./constants.js";

export async function readPayoutViaEthRpc({
  txHash,
  fetchImpl = globalThis.fetch,
  rpcUrl = FALLBACK_ETH_RPC_URL,
  timeoutMs = ETH_RPC_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Fallback Ethereum JSON-RPC requires fetch.");
  }
  const chainIdHex = await jsonRpc(fetchImpl, rpcUrl, "eth_chainId", [], timeoutMs);
  const chainId = Number.parseInt(String(chainIdHex), 16);
  if (chainId !== POLKADOT_HUB_CHAIN_ID) {
    throw new Error(
      `Fallback RPC chain id ${chainIdHex} (${chainId}) is not Polkadot Hub ${POLKADOT_HUB_CHAIN_ID_HEX} (${POLKADOT_HUB_CHAIN_ID}).`
    );
  }
  const receipt = await jsonRpc(fetchImpl, rpcUrl, "eth_getTransactionReceipt", [txHash], timeoutMs);
  if (!receipt) {
    throw new Error("Fallback RPC returned no receipt for the settlement transaction.");
  }
  return {
    transactionReceipt: receipt,
    chainId,
    rpcUrl,
  };
}

async function jsonRpc(fetchImpl, rpcUrl, method, params, timeoutMs) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller?.signal,
    });
    if (!response?.ok) {
      throw new Error(`Fallback RPC HTTP ${response?.status ?? "unknown"} for ${method}.`);
    }
    const body = await response.json();
    if (body?.error) {
      throw new Error(`Fallback RPC ${method} failed: ${body.error.message ?? JSON.stringify(body.error)}.`);
    }
    return body?.result;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`Fallback RPC ${method} timed out.`);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
