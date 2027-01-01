import {
  CHAIN_SOURCE_ETH_RPC,
  CHAIN_SOURCE_SMOLDOT,
  FALLBACK_ETH_RPC_URL,
} from "./constants.js";
import { readPayoutViaEthRpc } from "./eth-rpc-payout.js";

export function describeChainSource(source) {
  if (source === CHAIN_SOURCE_SMOLDOT) {
    return "PAPI + smoldot light client";
  }
  if (source === CHAIN_SOURCE_ETH_RPC) {
    return `Fallback JSON-RPC ${FALLBACK_ETH_RPC_URL}`;
  }
  return "No chain source";
}

/**
 * Read a settlement transaction receipt, preferring the in-browser light
 * client and falling back to the public Polkadot Hub Ethereum JSON-RPC.
 *
 * Inject `lightClient` / `ethRpc` in tests. Production lazy-loads smoldot.
 */
export async function readSettlementTransaction({
  txHash,
  lightClient,
  ethRpc = readPayoutViaEthRpc,
  loadLightClient = defaultLoadLightClient,
  fetchImpl,
} = {}) {
  const attempts = [];
  try {
    const reader = lightClient ?? await loadLightClient();
    const result = await reader({ txHash });
    if (!result?.transactionReceipt) {
      throw new Error("Light client returned no settlement transaction receipt.");
    }
    return {
      source: CHAIN_SOURCE_SMOLDOT,
      sourceLabel: describeChainSource(CHAIN_SOURCE_SMOLDOT),
      fallbackReason: null,
      attempts: [...attempts, { source: CHAIN_SOURCE_SMOLDOT, ok: true }],
      transactionReceipt: result.transactionReceipt,
      lightClient: result,
    };
  } catch (error) {
    attempts.push({
      source: CHAIN_SOURCE_SMOLDOT,
      ok: false,
      error: error?.message ?? String(error),
    });
  }

  const fallback = await ethRpc({ txHash, fetchImpl });
  return {
    source: CHAIN_SOURCE_ETH_RPC,
    sourceLabel: describeChainSource(CHAIN_SOURCE_ETH_RPC),
    fallbackReason: attempts[0]?.error ?? "Light client query was not possible.",
    attempts: [...attempts, { source: CHAIN_SOURCE_ETH_RPC, ok: true }],
    transactionReceipt: fallback.transactionReceipt,
    chainId: fallback.chainId,
    rpcUrl: fallback.rpcUrl ?? FALLBACK_ETH_RPC_URL,
  };
}

async function defaultLoadLightClient() {
  const module = await import("./papi-smoldot-payout.js");
  return module.readPayoutViaSmoldot;
}
