import {
  CHAIN_SOURCE_ETH_RPC,
  PUBLIC_ETH_RPC_URL,
} from "./constants.js";
import { readPayoutViaEthRpc } from "./eth-rpc-payout.js";

export function describeChainSource(source) {
  if (source === CHAIN_SOURCE_ETH_RPC) {
    return `Public JSON-RPC ${PUBLIC_ETH_RPC_URL}`;
  }
  return "No chain source";
}

/**
 * Read a settlement transaction receipt from the public Polkadot Hub
 * Ethereum JSON-RPC. Tests may inject `ethRpc`.
 */
export async function readSettlementTransaction({
  txHash,
  ethRpc = readPayoutViaEthRpc,
  fetchImpl,
} = {}) {
  const result = await ethRpc({ txHash, fetchImpl });
  return {
    source: CHAIN_SOURCE_ETH_RPC,
    sourceLabel: describeChainSource(CHAIN_SOURCE_ETH_RPC),
    transactionReceipt: result.transactionReceipt,
    chainId: result.chainId,
    rpcUrl: result.rpcUrl ?? PUBLIC_ETH_RPC_URL,
  };
}
