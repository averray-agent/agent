# Spike: Hub stablecoin fee payment and optional dotUSD payout

Observed 2027-01-01. Repository base `16041121`. Memo only: no asset enabled,
allowance written, transaction signed or broadcast, contract or config changed,
and no production action performed. USDC stays the primary payout asset.

Every factual claim below is marked **verified** (runtime source, official docs,
or a read-only RPC/API observation) or **unverified**.

## Result

1. Polkadot Hub fee payment in USDT/USDC applies to **signed Substrate
   extrinsics** that set `ChargeAssetTxPayment.asset_id`. Ethereum-style
   transactions submitted through eth-rpc / `eth_sendRawTransaction` are wrapped
   as unsigned `Revive.eth_transact` and the runtime hard-codes the fee asset to
   `None`, which charges native DOT.
2. A worker withdrawal *can* be expressed as a signed `Revive.call` that pays
   the execution fee in USDC or USDt, **if** the signer already holds that asset
   on the fee-paying account. That path does **not** remove the DOT requirement
   for a first withdrawal: the live `Revive.call` dry-run of
   `AgentAccountCore.withdraw` charged a native storage deposit, the withdrawn
   USDC is not available until after the call succeeds, and the current app
   signs only EIP-1193 Ethereum transactions.
3. dotUSD (trust-backed asset **7873**) is live, six-decimal, sufficient, and
   has a DOT pool. It is **not** approved in Averray `TreasuryPolicy`. Optional
   payout support is a policy ceremony plus the multi-asset work already listed
   in `docs/DOTUSD_READ_ONLY_SPIKE.md`. Do not make it the default rail.

Recommendation: keep the current first-withdrawal DOT grant. Do not ship a
"withdraw without DOT" path on the present Ethereum-wallet surface. Revisit
asset-fee `Revive.call` only behind a flag, and only after a wallet can sign
Hub metadata and the storage-deposit DOT/PGAS requirement is solved.

## Pinned observations

Substrate RPC: `wss://polkadot-asset-hub-rpc.polkadot.io`.
EVM RPC: `https://eth-rpc.polkadot.io/`.

| Read | Result | Status |
|---|---|---|
| `state_getRuntimeVersion` | `statemint` / specVersion **2008000** / transactionVersion **15** | verified, live RPC 2027-01-01 |
| Matching runtime release | [polkadot-fellows/runtimes v2.8.0](https://github.com/polkadot-fellows/runtimes/releases/tag/v2.8.0), Asset Hub wasm hash `0xef8608bb27a2c3c5db86acb942883c86d919777c9be10ba987516c34c5e613fc` | verified, release notes; live wasm hash was not re-hashed in this spike |
| Finalized native block used for asset/pool/policy reads | **25160896**, hash `0xb8d61fc93aeded1bc75896c0dfb450ef93f1f84b3bbd4a1df1900513b4917cc6` | verified |
| Same-height EVM block hash | `0x80b7f03185d33bd8b97a9ef2bb6d0855f3817d64f21c2fcca82964b3dae72c0e` | verified |
| `eth_chainId` | `420420419` | verified |
| AgentAccountCore code at `0xB1350932bf85E7ffd0599E9a3CC7b55718D89E57` | 17304 bytes | verified, `eth_getCode` at block 25160896 |
| TreasuryPolicy `0x226F14252A98BD2eA140271647De20132F09AF20` | `paused=false`; `approvedAssets(USDC)=true`; USDt `false`; dotUSD `false` | verified, `eth_call` at block 25160896 |

Native and Ethereum block hashes are distinct. Use each with its own API.

Polkadot docs MCP was not available in this environment. Chain claims below
cite runtime source, official HTTPS docs, and read-only RPC.

## 1. Does Hub stablecoin fee payment cover eth-rpc transactions?

**Short answer.** The documented USDT fee path is the Substrate
`ChargeAssetTxPayment` extension. Ethereum-style transactions sent with
`eth_sendRawTransaction` pay native DOT. A worker withdrawal can be submitted
as a signed `Revive.call` with a non-native fee asset, but that is a different
signing surface from the one Averray uses today.

### 1.1 Runtime: Substrate extrinsics can name a fee asset

**Verified.** Live metadata signed-extension types include
`ChargeAssetTxPayment` with `assetId: TAssetConversion`. Source:
`api.registry.getSignedExtensionTypes()` at the pinned runtime.

**Verified.** Asset Hub Polkadot v2.8.0 configures
`pallet_asset_conversion_tx_payment` as `AssetTxPayment` index 13, with
`AssetId = Location` and `SwapAssetAdapter` against Asset Conversion:

- [`asset-hub-polkadot/src/lib.rs` `ChargeAssetTxPayment` in `TxExtensionV0`](https://github.com/polkadot-fellows/runtimes/blob/v2.8.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs)
- [`impl pallet_asset_conversion_tx_payment::Config for Runtime`](https://github.com/polkadot-fellows/runtimes/blob/v2.8.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs)

**Verified.** Official Hub tutorial pays a DOT transfer fee in USDt by setting
the XCM location `{ parents: 0, interior: X2[PalletInstance(50), GeneralIndex(1984)] }`
on a Substrate transaction:
[Pay fees with different tokens](https://docs.polkadot.com/chain-interactions/send-transactions/pay-fees-with-different-tokens/).
That page documents PAPI, Polkadot.js, and Subxt. It does not document
`eth_sendRawTransaction`.

**Verified.** `SwapAssetAdapter` converts the native fee into the chosen asset
through Asset Conversion. The asset therefore needs a pool against DOT:
[pallet_asset_conversion_tx_payment](https://paritytech.github.io/polkadot-sdk/master/pallet_asset_conversion_tx_payment/index.html)
and the Asset Hub wiki note that a DOT pool is the requirement
([Integrate Assets](https://w3f.github.io/polkadot-wiki-mkdocs/build/build-integrate-assets/)).

**Verified.** USDC 1337, USDt 1984, and dotUSD 7873 each have a live
`assetConversion.pools` entry against DOT at block 25160896 (`lpToken` 1, 0,
and 86). Runtime API quotes at that hash for 0.01 / 0.03 / 0.10 DOT:

| Fee in DOT | USDC raw | USDt raw | dotUSD raw |
|---|---:|---:|---:|
| 0.01 | 5424 | 5425 | 5421 |
| 0.03 | 16271 | 16275 | 16261 |
| 0.10 | 54235 | 54248 | 54202 |

All three assets are therefore usable as `ChargeAssetTxPayment` fee assets
while those pools exist. Pool existence is permissionless and can change
without a runtime upgrade. **Verified** at the pinned block; future pool
removal is unverified.

### 1.2 Runtime: Ethereum transactions force native payment

**Verified.** v2.8.0 `EthExtraImpl::get_eth_extension` builds pipeline version 0
and sets:

```rust
pallet_asset_conversion_tx_payment::ChargeAssetTxPayment::<Runtime>::from(tip, None)
```

Source: [lib.rs `get_eth_extension`](https://github.com/polkadot-fellows/runtimes/blob/v2.8.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs).
`None` means native DOT. The Ethereum transaction format has no field in which
a wallet can override that asset id.

**Verified.** Live inclusion path: block 25160081 extrinsic 2 is unsigned
`revive.ethTransact` whose payload is an EIP-1559 transaction
(`0x02f90194…`) to EscrowCore `0xC2Eb191FB75246667226a5D5Db9d821f95a5f793`.
The same transaction is visible on eth-rpc as
`0x5a2b12c3c6cd8cacc40dea704a0c8ab3c844fd04a31878b261567abffcb56b38`.
Events show `balances.Withdraw` of native DOT from the mapped worker account
`133YGXLeo4Rf2aWc7JXUbq7rmDnTrFp7tLj7Q9xdCt4bcYcg`. Receipt fee:
38697 gas × 800000000000 wei = 0.0309576 DOT in EVM 18-decimal units.

**Verified.** eth-rpc `eth_sendRawTransaction` submits
`Revive.eth_transact` with the raw Ethereum bytes:
[pallet_revive_eth_rpc `send_raw_transaction`](https://paritytech.github.io/polkadot-sdk/master/src/pallet_revive_eth_rpc/lib.rs.html).
The exact eth-rpc binary served by `https://eth-rpc.polkadot.io/` was not
independently hashed in this spike (**unverified** binary identity). The live
unsigned `ethTransact` extrinsic is the observed inclusion form.

**Verified.** Averray withdrawal templates currently tell the wallet to
broadcast with `eth_sendRawTransaction` and `feeAsset: "DOT"`:
[`mcp-server/src/services/earnings-door.js`](../../mcp-server/src/services/earnings-door.js)
`buildWithdrawTransactions`. The app signs with EIP-1193
`eth_sendTransaction`:
[`app/lib/wallet/funding.ts`](../../app/lib/wallet/funding.ts).

Pipeline versions 1 and 2 wrap `ChargeAssetTxPayment` in `ChargePGAS`.
Ethereum transactions still enter through `EthExtraImpl` version 0, which
does not use that wrapper. **Verified** from the same `lib.rs`. Whether a
future runtime moves Ethereum transactions onto a later pipeline is
**unverified**.

### 1.3 Could the first AAC withdrawal be a `Revive.call` paying USDT or USDC?

**Technically possible as a Substrate call, not as the current Ethereum
withdrawal.** Details:

**Verified.** `Revive.call(dest, value, weight_limit, storage_deposit_limit, data)`
is a signed runtime call. `AgentAccountCore.withdraw(address,uint256)` uses
`msg.sender` as the account owner
([`contracts/AgentAccountCore.sol`](../../contracts/AgentAccountCore.sol)).
A `Revive.call` from the same H160 preserves that owner check.

**Verified.** Read-only `ReviveApi.call` at the pinned runtime, origin
`0x5a6836c6d4d293f6e5377e6c28054f4171915813` mapped as
`133YGXLeo4Rf2aWc7JXUbq7rmDnTrFp7tLj7Q9xdCt4bcYcg`, dest AgentAccountCore,
data `withdraw(USDC, 1)`:

- result `Ok`
- `weightConsumed.refTime = 2047092601`, `proofSize = 164923`
- `storageDeposit.Charge = 52800000` native units = **0.00528 DOT**
- `gasConsumed = 7431`

**Verified.** `transactionPaymentCallApi.queryCallInfo` for `Revive.call` with
that measured weight and `storage_deposit_limit = 52800000` returned
`partialFee = 19426074` native units = **0.0019426074 DOT**. Asset Conversion
quotes for that native fee: USDC **1054** raw, USDt **1054** raw, dotUSD
**1053** raw. This quote was taken at a later live head than block 25160896.

**Verified.** The fee asset is charged from the **signer**, not from
AgentAccountCore. `ChargeAssetTxPayment` withdraws from `who`, the extrinsic
origin
([pallet ChargeAssetTxPayment](https://paritytech.github.io/polkadot-sdk/master/pallet_asset_tx_payment/struct.ChargeAssetTxPayment.html);
Hub uses the conversion variant of the same extension shape). The USDC sitting
in the AAC position cannot pay the withdrawal that releases it.

**Verified.** The dry-run worker held 0.085 USDC on the EOA, 0 USDt, 0 dotUSD,
0 PGAS, and about 22.56 DOT. That account is not a zero-DOT first-withdrawal
wallet. The dry-run still proves the call shape and the storage-deposit charge.

**Verified.** v2.8.0 sets `pallet_revive::Config::Deposit` to
`PGasDeposit` with fallback to native, and `PGasRefundPercent = 10%`:
[lib.rs](https://github.com/polkadot-fellows/runtimes/blob/v2.8.0/system-parachains/asset-hubs/asset-hub-polkadot/src/lib.rs).
PGAS asset id on this runtime is **49999999**:
[individuality.rs](https://github.com/polkadot-fellows/runtimes/blob/v2.8.0/system-parachains/asset-hubs/asset-hub-polkadot/src/individuality.rs).
Live `assets.asset(49999999)` is Live, sufficient, minBalance 10000000.
PGasDeposit charges PGAS when the payer has enough reducible PGAS, otherwise
native DOT:
[deposit_payment.rs](https://paritytech.github.io/polkadot-sdk/master/src/pallet_revive/deposit_payment.rs.html).
A typical Averray EVM worker is not a proven person with a PGAS claim.

**Verified.** Live EscrowCore Ethereum transactions in block 25160081 also
held native `Revive::StorageDepositReserve` of 264000000 units = 0.0264 DOT.

**Verified.** RFC-0171, still in proposed status, states that Hub storage
deposits currently require the native token even when execution fees can be
paid in another asset:
[RFC-0171](https://paritytech.github.io/RFCs/proposed/0171-asset-based-storage-deposit-payments.html).

**Conclusion for the first withdrawal.** Paying the execution fee in USDC or
USDt does not make the first withdrawal DOT-free on runtime 2008000. The
worker still needs native DOT, or PGAS, for the revive storage deposit charged
by `withdraw`. The worker also needs the fee asset on the EOA *before* the
call. USDt is a worse fit than USDC because Averray earnings are Hub USDC.

### 1.4 Wallet support a `Revive.call` path would need

Current Averray signing is Ethereum-only. **Verified:**

- App connect copy asks for MetaMask or Talisman
  ([`app/lib/work/claim-readiness.js`](../../app/lib/work/claim-readiness.js)).
- Optional EIP-1193 methods are `eth_sendTransaction`, `personal_sign`, and
  chain switch/add ([`app/lib/auth/wallet-provider.js`](../../app/lib/auth/wallet-provider.js)).
- Withdrawal templates are `{ from, to, data, value }` Ethereum calls
  ([`app/lib/work/wallet-transaction.js`](../../app/lib/work/wallet-transaction.js)).

A `Revive.call` + `ChargeAssetTxPayment` path would need all of the following.
Items not exercised against a real wallet in this spike are **unverified**.

| Requirement | Why | Status |
|---|---|---|
| Substrate signer for the same AccountId32 that owns the AAC position | `Revive.call` is a signed extrinsic, not an Ethereum tx | verified as a protocol requirement; Averray does not implement it |
| ECDSA / Ethereum-account support, or a mapped sr25519 account that resolves to the AAC owner H160 | Workers today are H160 SIWE accounts; Hub maps those by appending `0xEE` × 12 | verified mapping rule in [Accounts docs](https://docs.polkadot.com/smart-contracts/for-eth-devs/accounts/) and [`wallet-identity.js`](../../mcp-server/src/core/wallet-identity.js) |
| Wallet encoding of live Hub metadata, including `ChargeAssetTxPayment`, `CheckMetadataHash`, `EthSetOrigin`, `StorageWeightReclaim`, and later extensions | Wrong encoding produces `BadProof` | verified extension list from live metadata; wallet-by-wallet success **unverified** |
| Ability to set `assetId` to the USDC or USDt location | Default `None` still pays DOT | verified extension type; wallet UI support **unverified** |
| `Revive.call` dry-run for weight and storage deposit limit | The call takes explicit limits | verified API exists (`reviveApi.call`) |
| DOT or PGAS for the storage deposit | Dry-run charged 0.00528 DOT | verified for the sampled withdraw |
| Fee asset already on the signer | AAC balance cannot pay the fee | verified from ChargeAssetTxPayment origin charging |

**Unverified.** Whether current MetaMask can sign Hub Substrate extrinsics.
The Averray MetaMask path observed in source is EIP-1193 only.

**Unverified.** Whether current Talisman can sign Hub `Revive.call` with
`ChargeAssetTxPayment` on spec 2008000. A third-party Asset Hub trade UI
documents Talisman Substrate signing as unsupported for custom extensions and
recommends SubWallet or polkadot-js
([substrade-hub wallets.md](https://github.com/paritytech/substrade-hub/blob/master/apps/trade/docs/wallets.md)).
That note is not an Averray wallet test.

**Verified.** v2.8.0 sets `AutoMap = true`, so Ethereum-derived accounts do
not need a separate `map_account` ceremony before contract calls. Native
sr25519 accounts still follow the mapping rules in the accounts docs.

## 2. First withdrawal without DOT — design only

This section is a design. Nothing here is implemented.

### Why the current product still grants DOT

**Verified.** Eligible workers can request a one-time 0.03 DOT grant bound to
a live USDC withdrawal intent
([`first-withdrawal-gas-grant.js`](../../mcp-server/src/services/first-withdrawal-gas-grant.js),
[`earnings-door-copy.js`](../../mcp-server/src/core/earnings-door-copy.js)).
The grant exists because the Ethereum withdrawal pays native gas and the
worker may hold no DOT.

### Flagged path, if it is ever built

Keep the default path unchanged: unsigned Ethereum `withdraw`, `feeAsset:
DOT`, optional first-withdrawal grant.

A later flag, for example `FIRST_WITHDRAWAL_ASSET_FEE=1`, could add a
*second* template only when every guard below is true. The flag stays off
until a wallet matrix is proven.

Admission guards:

1. Connected wallet can sign a Hub Substrate extrinsic for the SIWE account.
2. Live pool exists for the chosen fee asset against DOT.
3. Signer free balance of that fee asset covers the quoted fee plus the
   asset minBalance (10000 raw for USDC/USDt/dotUSD at the pinned block).
4. Signer can pay the dry-run storage deposit in DOT or PGAS.
5. Asset is USDC unless a later product decision adds USDt. USDt is not an
   Averray payout asset today.
6. Dry-run `Revive.call` of the exact `withdraw` succeeds.

Template shape, not an implementation:

```text
kind: substrate
pallet: Revive
call: call
dest: 0xB1350932bf85E7ffd0599E9a3CC7b55718D89E57
value: 0
data: withdraw(USDC, amountRaw)
feeAsset: USDC location { parents: 0, X2[PalletInstance(50), GeneralIndex(1337)] }
storageDepositLimit: dry-run Charge, with a documented ceiling
broadcast: author_submitExtrinsic on a Substrate RPC
signer: same account as SIWE H160
```

If any guard fails, return the current Ethereum template and the existing
grant inspection. Do not silently fall back to USDt. Do not spend the
operator DOT grant on a path that still needs worker DOT for storage.

### Why this still does not deliver "first withdrawal without DOT"

- The Ethereum path cannot name a fee asset.
- The Substrate path can name USDC for the execution fee only.
- `withdraw` still charged a native storage deposit in the dry-run.
- The withdrawn USDC arrives after fee and deposit charging.
- Current wallets in the app are Ethereum injectors.

Until storage deposits can be paid without DOT, or the operator continues to
grant a small native amount, a zero-DOT worker cannot finish this call.
RFC-0171 is the upstream proposal that would change the deposit side; it is
not live.

BANK_DEPOSIT_PRODUCT_DESIGN.md rung 1 ("pay fees in USDC, never hold DOT")
is therefore not unlocked by Hub `ChargeAssetTxPayment` alone.

## 3. dotUSD assessment

USDC remains primary. This section updates the 2026-10-09 D1 memo with
2027-01-01 reads. It does not approve the asset.

### Status on Hub

| Fact | 2027-01-01 read | Status |
|---|---|---|
| Asset id | **7873** | verified, `assets.metadata(7873)` at block 25160896 |
| Name / symbol / decimals | `dotUSD` / `dotUSD` / 6 | verified, native metadata and EVM `name`/`symbol`/`decimals` |
| Trust-backed precompile | `0x00001ec100000000000000000000000001200000` | verified derivation from id 7873 per [ERC-20 precompile docs](https://docs.polkadot.com/smart-contracts/precompiles/erc20/); EVM calls succeeded at that address |
| Status | Live, not frozen, `isSufficient=true`, minBalance 10000 raw | verified |
| Supply | 4,207,281,602,331 raw = 4,207,281.602331 dotUSD | verified, `assets.asset(7873).supply` and EVM `totalSupply` |
| Holders | 105 accounts, 105 sufficients | verified |
| Owner/issuer/admin/freezer | `12Sg2E9vYxvGsknGKRSXserzHWTXfNej8jqAXjp499RT6Sit` | verified, unchanged from D1 |
| TreasuryPolicy approval | `approvedAssets(dotUSD)=false` | verified |
| USDC still approved | `approvedAssets(USDC)=true` | verified |

D1 observed supply 2,954,623.108187 at block 21634457. Supply has grown; that
is a snapshot, not a guarantee.

Referendum 1944 remains the governance description of the phase-one
stable-backed launch
([Polkassembly 1944](https://polkadot.polkassembly.io/referenda/1944)).
This spike did not re-read the referendum state.

### Liquidity

**Verified** at block 25160896, pool account
`166ASLGTqFioubHFAKzbSEyN9BgVQxpF2ruxr3uPNAB7RBQr`:

- 260,171.9347823597 DOT
- 140,593.157859 dotUSD
- `assetConversion.pools` lpToken 86

Same-block comparison pools:

| Pool | DOT reserve | Asset reserve | Account |
|---|---:|---:|---|
| DOT/USDt 1984 | 1,417,287.6414556058 | 766,534.225518 USDt | `12dvmstTqsjrPrPdouMpbsgaaQjPGYFh7gMaiNgZ7Rzaacok` |
| DOT/USDC 1337 | 124,443.2026218824 | 67,288.964483 USDC | `163CRvzDQ8JHZfmufa86zA7BfDY7NToUSqmWbpDq5kwDYSmH` |
| DOT/dotUSD 7873 | 260,171.9347823597 | 140,593.157859 dotUSD | `166ASLGTqFioubHFAKzbSEyN9BgVQxpF2ruxr3uPNAB7RBQr` |

**Secondary, not a chain read.** Parity DEX tickers at
`https://polkadot-hub-dex.parity.io/tickers` reported about $281k DOT/dotUSD
liquidity, $1.53M DOT/USDt, and $135k DOT/USDC when fetched on 2027-01-01.
The [dotUSD monitor](https://data.parity.io/dotusd-monitor) reported PSM
USDT↔dotUSD 1:1, ceiling $10M, about 42% used, 105 holders. Those pages are
useful context. Averray accounting should use chain reserves and a named
oracle policy, not a dashboard number.

dotUSD has a DOT pool, so it *could* be a `ChargeAssetTxPayment` fee asset
while that pool exists. That is independent of Averray payout support.

### What optional payout support would take

Keep USDC as the default escrow, posting, Verify, pool, and credit asset.
Optional dotUSD payout is a new admitted asset, not an alias.

Minimum work, still unimplemented:

1. Operator 2-of-3 ceremony: `TreasuryPolicy.setApprovedAsset(dotUSD, true)`
   plus asset-specific `setMinClaimFee` and risk policy. D1 already records
   the owner and ceremony constraints.
2. Explicit asset metadata in backend/app/SDK: id 7873, precompile, 6
   decimals, minBalance 10000 raw, symbol `dotUSD`. Do not infer support from
   the six-decimal fallback.
3. Per-asset posting, exposure, receipt, and ledger totals. Do not add
   dotUSD raw units into USDC fields. `TreasuryPolicy.recordOutflow` is still
   not asset-keyed.
4. Decide whether a poster may denominate a job in dotUSD. Until then,
   external posting stays USDC-only.
5. First-withdrawal grant stays DOT and USDC-intent-bound until a separate
   design says otherwise.
6. Leave Base USDC Verify, EIP-3009, pool, credit, Hydration, and bank/XCM
   lanes on USDC.
7. If dotUSD is later used as a *fee* asset, require a live DOT pool quote
   and a storage-deposit plan. Fee-asset support is not payout support.

D1's file-level change list remains the implementation inventory:
[`docs/DOTUSD_READ_ONLY_SPIKE.md`](../DOTUSD_READ_ONLY_SPIKE.md).

## Reproduce the reads

```sh
# Runtime version
curl -sS -H 'content-type: application/json' \
  -d '{"id":1,"jsonrpc":"2.0","method":"state_getRuntimeVersion","params":[]}' \
  https://polkadot-asset-hub-rpc.polkadot.io

# Asset / pool / policy reads used @polkadot/api at the finalized hash above:
# assets.metadata / assets.asset for 1337, 1984, 7873, 49999999
# assetConversion.pools for DOT + each asset location
# system.account and assets.account for the three pool accounts
# eth_call TreasuryPolicy.approvedAssets for USDC, USDt, dotUSD
# ReviveApi.call dry-run of AgentAccountCore.withdraw
```

No support claim should be inferred from an RPC failure. Historical state
must still be available to reproduce the pinned reads.

## Out of scope

- No mainnet transaction, grant, approval, or deploy.
- No change to withdrawal, grant, or asset admission code.
- No claim that MetaMask, Talisman, SubWallet, or Nova currently complete
  the `Revive.call` fee-asset path for Averray workers.
