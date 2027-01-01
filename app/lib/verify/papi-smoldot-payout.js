/**
 * Browser-only Polkadot Hub reader. Loaded through dynamic import so smoldot
 * stays off every other app route.
 *
 * Light clients speak the new JSON-RPC / chainHead API. They do not expose
 * Ethereum JSON-RPC, and they cannot fetch historical transaction receipts.
 * This module still attempts those reads so the fallback path can record why
 * the public eth-rpc endpoint was used.
 */

import { POLKADOT_HUB_GENESIS_HASH, SMOLDOT_SYNC_TIMEOUT_MS } from "./constants.js";

export async function readPayoutViaSmoldot({
  txHash,
  timeoutMs = SMOLDOT_SYNC_TIMEOUT_MS,
} = {}) {
  const [
    { createClient },
    { getSmProvider },
    { chainSpec: polkadot },
    { chainSpec: assetHub },
  ] = await Promise.all([
    import("polkadot-api"),
    import("polkadot-api/sm-provider"),
    import("polkadot-api/chains/polkadot"),
    import("polkadot-api/chains/polkadot_asset_hub"),
  ]);

  const smoldot = await startSmoldot();
  let client;
  try {
    client = createClient(getSmProvider(async () => {
      const relay = await smoldot.addChain({ chainSpec: polkadot });
      return smoldot.addChain({
        chainSpec: assetHub,
        potentialRelayChains: [relay],
      });
    }));

    const finalized = await waitForSyncedFinalized(client, timeoutMs);
    const ethProbe = await probeEthReceipt(client, txHash);
    if (ethProbe.receipt) {
      return {
        transactionReceipt: ethProbe.receipt,
        finalizedBlock: finalized.number,
        lightClientNote: "PAPI/smoldot returned an Ethereum transaction receipt.",
      };
    }

    throw new Error(
      `PAPI/smoldot followed Asset Hub finalized ${finalized.hash}, but ${ethProbe.reason}`
    );
  } finally {
    try { client?.destroy(); } catch { /* ignore */ }
    try { smoldot.terminate(); } catch { /* ignore */ }
  }
}

async function startSmoldot() {
  if (typeof Worker === "function") {
    try {
      const { startFromWorker } = await import("polkadot-api/smoldot/from-worker");
      const worker = new Worker(
        new URL("polkadot-api/smoldot/worker", import.meta.url),
        { type: "module" }
      );
      return startFromWorker(worker);
    } catch {
      // Fall through to the main-thread client when the bundler cannot host the worker.
    }
  }
  const { start } = await import("polkadot-api/smoldot");
  return start();
}

async function waitForSyncedFinalized(client, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await Promise.race([
      client.getFinalizedBlock(),
      sleep(Math.min(2_000, Math.max(250, deadline - Date.now()))).then(() => last),
    ]);
    // PAPI can resolve getFinalizedBlock() with the genesis hash before warp
    // sync finishes. After sync, the followed finalized hash leaves genesis.
    // Do not treat BlockInfo.number as the Asset Hub height: in this PAPI
    // 2.1.3 + smoldot path it advanced 0,4,7,10 while the relay reported
    // parachain head #25161243.
    if (last && String(last.hash).toLowerCase() !== POLKADOT_HUB_GENESIS_HASH) return last;
    await sleep(400);
  }
  throw new Error("PAPI/smoldot light client could not sync a finalized Polkadot Hub block.");
}

async function probeEthReceipt(client, txHash) {
  try {
    const receipt = await client._request("eth_getTransactionReceipt", [txHash]);
    if (receipt) return { receipt, reason: null };
    return {
      receipt: null,
      reason: "eth_getTransactionReceipt returned no historical receipt through the light client.",
    };
  } catch (error) {
    return {
      receipt: null,
      reason: `the light client cannot serve eth_getTransactionReceipt (${error?.message ?? error}).`,
    };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
