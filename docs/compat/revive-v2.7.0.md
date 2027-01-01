# pallet-revive Hub runtime v2.7.0 compatibility

- **Date:** 2027-01-01
- **Branch:** `cursor/revive-v270-compat-be25`
- **Scope:** EscrowCore, AgentAccountCore, live DepositPool (`DepositPoolV22`), and backend/app JS/TS that classifies wallets or sets gas.
- **Live chain (read-only):** Polkadot Hub mainnet, `eth_chainId` `0x190f1b43` (420420419), Asset Hub `specVersion` **2008000** (`statemint-2008000`). Runtime v2.7.0 introduced the changes below; v2.8.0 is what the chain is running now.
- **No transactions were sent.** No deploy.

Each finding is marked **verified** or **unverified**.

## What v2.7.0 actually changed

Sources checked:

- [Forum runtime release notification for v2.7.0](https://forum.polkadot.network/t/runtime-release-notification-for-v2-7-0-01-12-2026/19772) (2026-12-01). The builder note names Type-4 (EIP-7702) transactions, balance-change callbacks, and the EIP-150 63/64 gas rule. **Verified** as the announcement text.
- [polkadot-sdk #12229](https://github.com/paritytech/polkadot-sdk/pull/12229), merged 2026-09-07. **Verified** from the PR description:
  - Delegated EOAs execute the target contract's code with the EOA's storage and balance.
  - `EXTCODESIZE` / `EXTCODEHASH` / `EXTCODECOPY` / `eth_getCode` report the 23-byte designator `0xef0100 || target`.
  - Delegation is resolved at most once. A chained delegation traps.
  - Clearing a delegation leaves the account as `DelegatedEOA` with `delegate_target = None`.
  - Revive deviations called out in the PR: code hash is snapshotted at authorization time; PolkaVM `CODESIZE`/`CODECOPY` alias the extcode host functions.
- [polkadot-sdk #11079](https://github.com/paritytech/polkadot-sdk/pull/11079), merged 2026-11-16. **Verified** from the PR description:
  - A nested call, delegate call, precompile call, or constructor gets at most `63/64 * (remaining - stipend) + stipend`.
  - The transaction's first call is exempt.
  - `eth_estimateGas` / dry-run now include the 1/63 the caller keeps.
  - A gas limit copied from an earlier `gasUsed`, or from a dry run on a runtime without this rule, can be too low.
- [polkadot-sdk #12581](https://github.com/paritytech/polkadot-sdk/pull/12581), merged 2026-10-06. **Verified** from the PR description:
  - `pallet-assets` fires infallible balance-change observers after the state change.
  - Those observers emit canonical ERC-20 `Transfer` logs from the asset precompile, including transfers that did not go through the precompile.
  - The ERC-20 precompile itself emits `Transfer` only for zero-value transfers.
  - These callbacks emit logs. They do not call user contracts.
- [Runtimes v2.7.0 changelog](https://github.com/polkadot-fellows/runtimes/releases/tag/v2.7.0) (published 2026-11-30). **Verified**: Type-4 transactions accepted; receipts drop logs from reverted frames; receipts carry asset `Transfer` logs, including PGAS storage deposits and refunds on Asset Hub Polkadot; nested calls follow 63/64; `eth_estimateGas` is the recommended way to set limits.
- [Runtimes v2.8.0 changelog](https://github.com/polkadot-fellows/runtimes/releases/tag/v2.8.0) (published 2026-12-21). **Verified** that v2.8.0 does not retract the v2.7.0 revive items. Live `specVersion` 2008000 was read from `https://polkadot-asset-hub-rpc.polkadot.io`. **Verified**.

The forum post's enactment estimate was around 8 December 2026. Whether that exact date held is **unverified**; the live runtime is already past 2.7.0.

## Live contract identity

Read-only `eth_getCode` / `eth_call` against `https://eth-rpc.polkadot.io/`:

| Contract | Address | Live code bytes | Notes |
|---|---|---|---|
| EscrowCore | `0xC2Eb191FB75246667226a5D5Db9d821f95a5f793` | 24043 | matches the task address |
| AgentAccountCore | `0xB1350932bf85E7ffd0599E9a3CC7b55718D89E57` | 17304 | matches the task address |
| DepositPool | `0x3A2dd08F85009474117CaFC476b6629AE04fB2A9` | 15831 | `policy()`, `NOTICE_90_DAYS() == 7776000`, `creditPool()`, and venue adapter `0x2894667cF9A54D94695Ca168B81154aA50955722` identify the live pool as `DepositPoolV22` |

**Verified** by those RPC reads. `deployments/mainnet.json` maps `depositPool`, `depositPoolV2`, and `depositPoolV22` to this same address.

## 1. "Address has code" versus user wallet

Search covered Solidity `code.length` / `tx.origin`, and JS/TS `getCode` / `eth_getCode` / `isContract` in contracts, `mcp-server/`, `app/`, `sdk/`, and `indexer/`.

### User-wallet paths

No EscrowCore, AgentAccountCore, or DepositPool path rejects a caller because `address.code.length != 0`. No `tx.origin == msg.sender` check exists in this repository. **Verified** by source search.

SIWE, SIWx, schema registration, and AgentAccountCore / EscrowCore / CreditPool authorization use EIP-191 or `ecrecover`. A 7702 EOA still has a secp256k1 key, so those checks continue to accept it. They still reject a pure contract wallet that can only sign via ERC-1271. **Verified** from source. Live 7702 sign-in was not exercised.

Foundry tests in `test/ReviveV270Compat.t.sol` etch the 23-byte designator onto poster, worker, and depositor addresses and then:

- deposit and withdraw on AgentAccountCore
- create and claim an EscrowCore job
- deposit and redeem on DepositPoolV22

Those user-path tests passed. **Verified** in Foundry. Foundry does not process a real EIP-7702 authorization list, and it does not execute Hub's 7702 runtime. Live delegated-EOA execution on Hub is **unverified**.

### Checks that require a deployed contract

These treat non-empty code as "this is a contract":

| Location | Check | 7702 effect |
|---|---|---|
| `contracts/DepositPoolV22.sol` `_validateVenueAdapter` | `code.length == 0` | a delegated EOA would pass the code check, then be called as the venue adapter |
| `contracts/DepositPool.sol`, `DepositPoolV2.sol` | same `code.length == 0` adapter check | same, on undeployed / legacy sources |
| `contracts/CreditBook.sol`, `CreditPool.sol`, aggregator adapters | constructor `code.length == 0` | a delegated EOA could be accepted as a dependency at deploy time |
| `scripts/ops/check-testnet-liveness.mjs` `isCodePresent` | any non-empty code means the contract survived | a 7702 designator at a manifest address would look "present" |
| `scripts/ops/check-x402-ramp-readiness.mjs` | `code === "0x" ? "EOA" : "CONTRACT"` | display label only, and this check is on Base, not Hub |

**To-do for the next pool version:** reject both an empty account and a 23-byte `0xef0100 || target` designator in the venue-adapter check. The current check only rejects `code.length == 0`, so a delegated EOA can pass it and then be called as the adapter. This PR does not change `contracts/DepositPoolV22.sol`. Production runs `16041121`, and `scripts/ops/check-contract-source-drift.mjs` treats a compiled runtime change to `depositPool`, `depositPoolV2`, `depositPoolV22`, or `aacPoolAggregatorAdapterV22` as unallowlisted drift. Merging a pool-source edit would fail that deploy gate. The next pool version can take the adapter check together with its own deployment.

The current source still rejects an empty venue adapter. **Verified** by Foundry. Rejection of a 7702 designator is **not** implemented.

Legacy `DepositPool.sol` / `DepositPoolV2.sol` and the CreditBook / CreditPool constructor checks were left unchanged. They are not the live user-wallet path. **Verified** as remaining source.

`app/` has no `getCode` / `eth_getCode` wallet classifier. **Verified** by search.

## 2. Gas, 63/64, and balance-change callbacks

### Contract calls

EscrowCore, AgentAccountCore, and DepositPoolV22 make no `{gas: ...}` calls and use no 2300 stipend. Token movement goes through `SafeTransfer`, which uses `token.call` with no gas cap. AgentAccountCore's async-adapter probe is an uncapped `staticcall`. Nested calls therefore receive the 63/64 share of remaining gas rather than a hardcoded stipend. **Verified** by source search.

No contract sends native value to a user. A 7702 `receive`/`fallback` is not invoked by these three contracts. **Verified** by source search.

Reentrancy: AgentAccountCore `deposit`/`withdraw` and DepositPoolV22 `deposit`/`redeem` use `nonReentrant`. Withdraw updates liquid balance before `safeTransfer`. Pool redeem burns shares before transferring assets. The v2.7.0 balance-change callbacks emit logs and do not re-enter contracts, per SDK #12581. **Verified** from source and the PR text. A live reentrancy trace was not run.

### Backend and broadcasters

- Gateway fee handling raises the fee ceiling (`GAS_FEE_BUFFER_BPS`, default 20%) and leaves the gas limit to the RPC estimate. `mcp-server/src/blockchain/fee-buffer.js` documents that choice. **Verified** from source.
- Deposit-pool, credit-pool, and earnings doors quote `eth_estimateGas`. After v2.7.0 that estimate includes the 63/64 overhead, per SDK #11079. **Verified** from source and the PR text. A live estimate comparison across the upgrade is **unverified**.
- Bank XCM dispatch uses `eth_estimateGas * 2`. **Verified** from `mcp-server/src/services/bank-xcm-flow.js`.
- `scripts/ops/return-signer-asset.mjs` sets `gasLimit` to the raw `estimateGas` result with no extra buffer. SDK #11079 says `eth_estimateGas` is not affected by the dry-run corner case it describes. **Verified** from source and the PR text. Whether that script still lands on the live runtime is **unverified** (no transaction was sent).
- No production broadcaster copies a previous `gasUsed` into the next gas limit. **Verified** by search of `mcp-server` gas-limit assignment.

### Receipt and log ordering

Live AgentAccountCore withdraw `0xf668d90a7e06032ff9f446c591c40726786ad4995772ba921a921c68ae5ff4b5` (block 25133740) has four logs, in this order:

1. TreasuryPolicy `0x226F14252A98BD2eA140271647De20132F09AF20`
2. USDC precompile `0x0000053900000000000000000000000001200000` `Transfer` from AgentAccountCore to the withdrawer, amount `0xf4240`
3. AgentAccountCore `Withdrawn`
4. Precompile `0x02faf07f00000000000000000000000001200000` `Transfer` from AgentAccountCore to the zero address

**Verified** by `eth_getTransactionReceipt`. The fourth log matches the v2.7.0 note that storage-deposit movements appear as extra `Transfer` logs. The asset symbol of `0x02faf07f...` is **unverified**: `symbol()` and `name()` reverted `Metadata not found`.

Gateway receipt parsers iterate logs, skip a different contract address, and ignore logs that fail `parseLog`. They do not read `logs[0]` or require a fixed log count. Indexer handlers are keyed by contract and event name. **Verified** from source. Extra `Transfer` logs therefore do not change which Averray event is selected. Tooling that assumed one log per token movement, or a stable `logIndex` sequence with no gaps, would be wrong. No such Averray parser was found.

Internal AgentAccountCore transfers (`sendToAgentFor`) do not move the ERC-20, and those receipts contained no USDC `Transfer` log. **Verified** for sampled receipts `0x7186a63e6ecb9ffb7304ed34f23aa217a62540a9e85d6d64a4393cde55ccc695` and the nearby claim/settlement receipts.

### Native gas grant

`BlockchainGateway.sendFirstWithdrawalGasGrant` sends native value to the worker wallet and lets the signer estimate gas. After 7702, that send executes the delegate's `receive`/`fallback` if one exists. A delegate that reverts or consumes more gas than the estimate can make the grant fail. The grant path does not classify the wallet by code. **Verified** from source. Live 7702 grant behavior is **unverified**.

## 3. revive-differential-tests

Announcement located, not guessed:

- [@PolkadotDevs, 2026-12-22](https://x.com/PolkadotDevs/status/2135314430095196519): "revive-differential-tests compiles declarative Solidity tests and runs them on Geth's EVM and on a Revive dev node... It's open source, and you can point it at your own contracts", linking [the revive testing guide](https://paritytech.github.io/revive/developer_guide/testing.html).
- Repository: [paritytech/revive-differential-tests](https://github.com/paritytech/revive-differential-tests), commit `2a7698c84b4482dbd9f1d38675a0bf55e68986ae`.

What was run:

- Built `retester` with Rust 1.91.0. The repo requires `rust-version = 1.91.0` and edition 2024; the image default was Rust 1.83.
- Installed solc 0.8.28, resolc 1.5.0, Geth 1.15.11 (1.17.12 rejects `--txlookuplimit`, which this retester still passes), and `revive-dev-node` / `eth-rpc` from `paritytech/hardhat-polkadot` release `nodes-19907546951` (2025-12-03). `nodes-latest` is a 2025-09-30 build and has no `export-chain-spec`.
- The public `eth-rpc` binary rejects `--eth-pruning archive`, which this retester passes. A local shim dropped that flag so the runner could start.
- Command: `retester test --test .../constants.sol --platform geth-evm-solc --platform revive-dev-node-polkavm-resolc`.
- Result: **0 passed, 24 failed**. Every case failed while reading the revive trace: `Could not decode TraceV1::Call.0` / `out of range decoding Compact<u32>`. Report: `/tmp/parity/workdir-diff3/1798819701.json` on the runner VM, not committed.

Our contracts were **not** executed by this framework. Reasons:

1. The runner consumes Matter Labs declarative fixtures (JSON metadata or Solidity with a metadata comment). Averray's Foundry tests are not that format.
2. The only public node binaries found are from December 2025. They start, but their trace encoding does not match this November 2026 retester.
3. A matching `revive-dev-node` and `eth-rpc` built from the polkadot-sdk revision this retester expects, plus a declarative fixture that deploys EscrowCore, AgentAccountCore, and DepositPoolV22 with their constructor graph, are what a contract-level differential run still needs.
4. Docker and Kurtosis are absent. They are required only for the `lighthouse-geth-evm-solc` platform, which was not the default pair.

**Verified:** repo identity, build, and the failed smoke run. **Unverified:** Geth-versus-revive equivalence of Averray contracts.

## 4. Fixes and tests

| Change | Why |
|---|---|
| `test/ReviveV270Compat.t.sol` | pin that designator-bearing wallets can still use AAC, EscrowCore, and the pool |
| Next pool version | reject empty accounts and 7702 designators as venue adapters |

No contract source was changed. No backend gas-limit change was required. No deploy.

## Checks

- `forge test`: 324 passed, 0 failed, including 4 compatibility tests that do not change contract source.
- `node scripts/ops/check-contract-source-drift.mjs --profile mainnet --artifacts out`: exit 0. `depositPool`, `depositPoolV2`, `depositPoolV22`, and `aacPoolAggregatorAdapterV22` report `[deployed]`.
- Read-only Hub RPC as cited above.
- Differential smoke as cited above: runner executed, 24/24 sample cases failed on trace decode, Averray contracts not submitted.

## Residual risk

- Live and current `DepositPoolV22` source still use `code.length == 0` for the venue adapter. A 7702 designator is not rejected until the next pool version.
- A 7702 wallet whose delegate reverts on native receipt can fail the first-withdrawal gas grant.
- SIWE remains EOA-signature-only. That is unchanged by 7702 for key-holding delegated EOAs, and still excludes ERC-1271-only contract wallets.
- Differential equivalence of these contracts against Geth remains unproven until a matching revive node binary and declarative fixtures exist.
