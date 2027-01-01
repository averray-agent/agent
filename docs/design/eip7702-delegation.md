# EIP-7702 delegation for gasless USDC withdrawal

**Status:** design only. Nothing in this document is approved to ship.  
**Date:** 2027-01-01  
**Scope:** Averray workers on Polkadot Hub (chain `420420419`) withdrawing USDC from `AgentAccountCore` without holding DOT.  
**Prototype:** [`test/prototypes/AverrayDelegator.sol`](../../test/prototypes/AverrayDelegator.sol) and [`test/prototypes/AverrayDelegator.t.sol`](../../test/prototypes/AverrayDelegator.t.sol). Both are marked **NOT FOR DEPLOY** and live outside `contracts/` so the production Foundry build does not compile them.

> **External security review is required before anything ships.**  
> A 7702 delegation gives the designated contract unrestricted power over the worker EOA: native DOT, ERC-20 balances, `AgentAccountCore` positions, and any later asset the account receives. Spending limits inside Averray's delegator do not protect a worker who is phished into delegating to a different contract. This design, the prototype, and any later implementation must be reviewed by an independent auditor, and the reviewed bytecode hash must be the address workers are asked to authorize. Do not deploy, relay, or ask a worker to sign a 7702 authorization on the basis of this document.

This pull request does not merge product code, does not deploy contracts, and does not send Hub transactions.

---

## 1. Problem

Workers earn USDC into an `AgentAccountCore` position. `AgentAccountCore.withdraw(asset, amount)` pays `msg.sender` and therefore has to be called by the worker EOA. Hub gas is paid in DOT. A worker who holds USDC and zero DOT cannot withdraw.

Today Averray covers that gap in two incomplete ways:

1. **One-time DOT gas grant.** `FirstWithdrawalGasGrantService` sends a lifetime-once `0.03 DOT` (`30_000_000_000_000_000` wei) from the operator signer to an eligible worker EOA. Eligibility is bound to a live USDC withdrawal intent, a `0.25 USDC` liquid floor (`250_000` raw), a daily cap (default 25), and durable lifetime receipts. The worker still signs and broadcasts the withdrawal. See `mcp-server/src/services/first-withdrawal-gas-grant.js`, `mcp-server/src/blockchain/gateway.js` (`sendFirstWithdrawalGasGrant`), and `mcp-server/src/services/earnings-door.js` (`requestGasGrant`). Discovery copy states the grant explicitly (`docs/DISCOVERY.md`, `mcp-server/src/core/discovery-manifest.js`). Product copy also states that withdrawal is not gasless and that Averray never relays the signed withdrawal (`mcp-server/src/core/earnings-door-copy.js`).
2. **Pimlico ERC-4337 sponsor, disabled.** `PimlicoClient` is enabled only when `PIMLICO_BUNDLER_URL`, `PIMLICO_PAYMASTER_URL`, and `PIMLICO_ENTRY_POINT` are all set (`mcp-server/src/services/pimlico-config.js`). Production `/health` on 2027-01-01 reported `capabilityHealth.gasSponsor: "disabled"`. `docs/MAINNET_CREDENTIALS_PLAN.md` records the launch lean: "Pimlico/gasSponsor stays disabled (starter gas is operator-brokered)." Discovery already tells agents that curated claim/submit sponsorship is independent of `/health` `gasSponsor`.

The grant is a DOT faucet with tight guards. It funds one first withdrawal, leaves later withdrawals DOT-gated, and still requires the worker to broadcast. Pimlico would be a second account-abstraction stack that Hub workers do not currently use, and it is off.

EIP-7702 is now live on Polkadot Hub mainnet. A worker EOA can authorize a vetted delegator contract. The operator (or any other relayer) can then submit a type-4 transaction that pays DOT, while the worker signs only typed data. The same account can batch claim and withdraw, and a subordinate agent key can be limited by token cap, expiry, and allowed `(target, selector)` pairs.

---

## 2. Current money and gas paths

| Path | Who signs | Who pays DOT | Who receives USDC | Notes |
| --- | --- | --- | --- | --- |
| `POST /account/withdraw/transactions` | Worker | Worker | Worker EOA, optional later ERC-20 transfer | Templates only. Averray does not relay. |
| `requestGasGrant: true` | Worker, after receiving DOT | Operator sends 0.03 DOT once; worker then pays withdraw gas | Same as above | Lifetime-once, intent-bound, USDC-only. |
| Curated `claimJobFor` / `submitWorkFor` | Operator | Operator | N/A (stake locked in AAC) | Already brokered. External jobs remain worker-paid. |
| Pimlico user operations | Worker smart account | Paymaster, if enabled | Depends | Disabled in production. |

`AgentAccountCore.withdraw` is the egress that matters:

```259:266:contracts/AgentAccountCore.sol
    function withdraw(address asset, uint256 amount) external nonReentrant whenNotPaused onlySupportedAsset(asset) {
        AssetPosition storage position = positions[msg.sender][asset];
        _requireWithdrawable(position, amount);
        position.liquid -= amount;
        policy.recordOutflow(msg.sender, amount);
        SafeTransfer.safeTransfer(asset, msg.sender, amount);
        emit Withdrawn(msg.sender, asset, amount);
    }
```

A 7702 delegator works here because a call to the worker EOA executes the delegator code with `address(this) == worker`. When that code calls `AgentAccountCore.withdraw`, `msg.sender` is the worker. An operator calling `withdraw` directly would withdraw the operator's own position.

`EscrowCore.claimJob` likewise keys off `msg.sender`. After 7702 delegation, a relayed call to the worker EOA can `claimJob` as the worker, then `withdraw` leftover liquid, in one transaction. Claim still locks stake from the worker's AAC liquid (`lockJobStake`), so a batch that withdraws first must leave enough liquid for the claim.

---

## 3. What is verified on Hub versus assumed

Evidence below was collected on 2027-01-01 with **read-only** RPC and public docs. No transaction was signed or broadcast.

### 3.1 Verified

| Fact | Evidence |
| --- | --- |
| Hub mainnet chain id is `420420419` | `eth_chainId` on `https://eth-rpc.polkadot.io` returned `0x190f1b43`. Matches `POLKADOT_HUB_MAINNET_CHAIN_ID` and production `/health` `auth.chainId`. |
| Hub testnet chain id is `420420417` | `eth_chainId` on `https://eth-rpc-testnet.polkadot.io` returned `0x190f1b41`. |
| Type-4 / EIP-7702 support was added in Polkadot runtime **v2.7.0** | [Runtime release notification for v2.7.0](https://forum.polkadot.network/t/runtime-release-notification-for-v2-7-0-01-12-2026/19772); [runtimes v2.7.0 notes](https://github.com/polkadot-fellows/runtimes/releases/tag/v2.7.0): "Type-4 (EIP-7702) transactions are accepted (SDK #12229)." |
| Hub mainnet is **past** v2.7.0 | Asset Hub Polkadot `state_getRuntimeVersion` on `https://polkadot-asset-hub-rpc.polkadot.io` returned `specName: statemint`, `specVersion: 2008000` (runtime v2.8.0). v2.7.0 introduced 7702; v2.8.0 is the live successor. |
| Kusama Hub is also on `2008000` | `https://kusama-asset-hub-rpc.polkadot.io` returned `specName: statemine`, `specVersion: 2008000`. |
| Production Averray is on Hub mainnet with Pimlico disabled | `GET https://api.averray.com/health` returned `auth.chainId: 420420419` and `capabilityHealth.gasSponsor: "disabled"`. Deployed SHA matched current `main` (`16041121`). |
| `AgentAccountCore` is live at the manifest address | `eth_call` of `policy()` on `0xB1350932bf85E7ffd0599E9a3CC7b55718D89E57` returned the mainnet `TreasuryPolicy` address. |
| Revive 7702 semantics that affect this design | Documented in [polkadot-sdk#12229](https://github.com/paritytech/polkadot-sdk/pull/12229) and pallet-revive sources: authorization list processed before the call; invalid tuples skipped; delegation persists if the call reverts; `eth_getCode` returns `0xef0100 \|\| target`; re-delegation preserves the EOA child trie; chained delegation traps; clearing leaves `DelegatedEOA` with `delegate_target = None`. |
| Revive spec deviations that affect this design | Code hash is snapshotted at **delegation time**, not call time. On PolkaVM, `CODESIZE`/`CODECOPY` inside a delegated EOA currently report the 23-byte indicator. Type-4 transactions whose destination is `RUNTIME_PALLETS_ADDR` are rejected. |

### 3.2 Partially observed, not proven

| Question | Observation | Why it is not proof |
| --- | --- | --- |
| Does `eth-rpc.polkadot.io` **recognize** type-4 fields? | Read-only `eth_estimateGas` for a dummy type-4-shaped call returned `0x436b2c` (~4.42e6) versus `0x47c` for the same call without type-4 fields. Kusama showed a similar gap (`0xb36056` vs `0x1706`). | Estimate differences are consistent with 7702 deposit/weight reservation. They do not prove that a well-formed type-4 transaction would be accepted into the pool or included in a block. This task forbade sending transactions. |
| Does `eth_call` apply `authorizationList`? | Adding `authorizationList: []` to a normal `eth_call` did not change the `policy()` result. | Empty or ignored authorization lists are not a dry-run of a real delegation. |
| Are type-4 transactions already landing on Hub? | A sparse scan of recent mainnet blocks found ordinary `0x0` and `0x2` transactions, including Averray `AgentAccountCore` / `EscrowCore` calls. No type-4 transaction was observed in that sample. | Absence in a small sample is not evidence of rejection. |

### 3.3 Assumed, unverified

| Assumption | Why it is open |
| --- | --- |
| A well-formed type-4 transaction is accepted and included by `eth-rpc.polkadot.io` | SDK PR #12229 says eth-rpc can submit and dry-run 7702 transactions. This design did not submit one. |
| MetaMask, Talisman, SubWallet, and agent keystores can sign a 7702 authorization **and** a type-4 transaction on chain `420420419` | Hub wallet docs describe adding the network. MetaMask supports 7702 on Ethereum. Neither fact proves Hub type-4 signing UX, chain-id handling, or `authorizationList` prompts on these wallets. |
| Agent workers that today `personal_sign` SIWE can produce 7702 authorizations | SIWE is `personal_sign`. 7702 needs `signAuthorization` / raw secp256k1 over `0x05 \|\| rlp([chain_id, address, nonce])`. Many agent stacks do not expose that. |
| Hub TestNet can be the first 7702 proving ground | Paseo Asset Hub `state_getRuntimeVersion` returned `specVersion: 2005006` (Paseo runtime v2.5.6, published 2026-11-05). Testnet `eth_estimateGas` type-4 vs legacy was `0x438` vs `0x395`, unlike mainnet. Treat testnet 7702 as **unavailable** until a runtime ≥ 2.7.0 is observed. |
| Revive storage deposits and existential deposits for a first-time delegation are affordable under Averray's current gas quotes | `eth_estimateGas` on mainnet jumped by orders of magnitude for a type-4-shaped dummy call. Live deposit sizes were not measured with a real authorization. |
| Official Hub docs describe 7702 for application developers | Connect/wallet pages updated 2026-12-10 still describe MetaMask/Talisman network setup and do not document 7702 signing. |

Until the unverified rows are closed with testnet or mainnet evidence, Averray must keep the current withdraw templates and the one-time DOT grant.

---

## 4. Recommended design

Deploy one immutable, audited **`AverrayDelegator`** implementation. Workers opt in by signing an EIP-7702 authorization that points their EOA at that implementation. The implementation is a singleton; per-worker state lives in the **worker EOA storage**, because 7702 executes the implementation code in the authority's context.

Do **not** change `AgentAccountCore.withdraw`. Do **not** add `withdrawFor`. Do **not** revive Pimlico for this path. Do **not** custody worker keys.

### 4.1 Roles

- **Owner:** the worker EOA key. Identified as `address(this)` while delegated. Full control, including session install/revoke and any allowed Averray call.
- **Session / agent key:** a subordinate secp256k1 key the owner installs. Bound by expiry, per-token remaining caps, and an allowlist of `(target, selector)`.
- **Relayer:** any EOA that submits the type-4 transaction and pays DOT. The Averray operator is the default relayer, not the only one. The worker may self-relay if they later hold DOT.
- **Fee recipient:** named in the signed execute payload. Usually the relayer. The worker can set fee amount to zero for a sponsored withdrawal.

### 4.2 Authorization rules Averray will enforce off-chain

The chain will accept any valid 7702 tuple. Averray's builder and relayer must still refuse:

- `chain_id == 0` (valid on every chain under the EIP)
- any `chain_id` other than `420420419` on mainnet, or the active Hub chain id
- any implementation address other than the currently published, audited delegator
- authorizations whose nonce is not the worker's current account nonce
- combining a first-time delegation with unrelated calls until the wallet UX has been reviewed

Clearing a delegation is an authorization to `address(0)`. That authorization is also relayable, so a worker with zero DOT can still revoke if some relayer will include it.

### 4.3 Execute payload

The relayer calls the worker EOA:

```text
execute(calls[], fee, nonce, deadline, signature)
```

The EIP-712 domain is:

- name: `Averray Delegator`
- version: published implementation version
- `chainId`: Hub chain id
- `verifyingContract`: **the worker EOA** (`address(this)`), not the implementation

The struct binds `account`, `callsHash`, fee token/recipient/amount, `nonce`, and `deadline`. Binding `account` and using the EOA as `verifyingContract` stops a signature for worker A from being replayed on worker B who delegated to the same implementation.

`nonce` is an execution nonce in EOA storage. It is independent of the protocol account nonce used by the 7702 authorization.

### 4.4 What a batch may do

Owner batches, and session batches whose selectors are allowlisted, may include:

1. `EscrowCore.claimJob(jobId)` — worker becomes `msg.sender`
2. `AgentAccountCore.withdraw(usdc, amount)` — USDC lands on the worker EOA
3. `USDC.transfer(destination, amount)` — optional onward send
4. fee transfer of USDC to the signed fee recipient

Recommended order when claiming and withdrawing together: **claim first, then withdraw remaining liquid**. Withdrawing first can starve `lockJobStake`.

The prototype enforces session limits on:

- `withdraw(address,uint256)` — caps the withdrawn asset
- `transfer(address,uint256)` — caps the token
- `approve(address,uint256)` — caps the token
- `claimJob(bytes32)` — allowlist only; stake lock is not a token transfer, so the owner must set a USDC cap that covers the later withdraw, and the allowlist must include `claimJob` if the agent may claim

A production contract should also decide whether `submitWork` is in the default agent allowlist. Submit does not move USDC; it is still a worker-identity action.

### 4.5 Session keys

`setSession` / `revokeSession` may only run when `msg.sender == address(this)`:

- the owner called the EOA directly, or
- an owner-signed `execute` made an inner call to the EOA

A session-signed `execute` must reject any call whose target is the EOA itself, so a session cannot install a second session or raise its own cap.

Caps are remaining allowances, not rate limits that refill. Refill is a new owner signature. Expiry is a unix timestamp. A zero expiry is invalid.

### 4.6 Storage

Use ERC-7201 namespaced storage, for example `averray.delegator.v1`. Do not use Solidity's default slot 0 for nonce or owner. Reasons:

- Revive **preserves** the EOA child trie across re-delegation.
- A later implementation, or a malicious implementation the worker is phished into, will interpret leftover slots.
- Inherited `ReentrancyGuard` writes slot 0 and relies on a constructor that **does not run** when code is attached by 7702.

The owner is `address(this)`. There is no initializer that a third party can front-run.

### 4.7 Fees and reimbursement

Two modes, both signed by the worker:

| Mode | `fee.amount` | Who is paid | When to use |
| --- | --- | --- | --- |
| Sponsored | `0` | Nobody. Operator absorbs DOT. | Replacement for the first-withdrawal grant; support path. |
| Reimbursed | `> 0`, capped | `fee.recipient` in USDC, after the batch succeeds | Steady-state withdrawals. |

The fee is part of the signed payload, so a relayer cannot raise it. If the EOA cannot pay the fee after the batch, the whole execute reverts. Delegation, if it was applied in the same type-4 transaction, still sticks.

Operator policy, not the contract, decides daily sponsored volume. That is the successor of `FIRST_WITHDRAWAL_GAS_GRANT_DAILY_CAP`.

### 4.8 What this design refuses to do

- It does not let Averray sign as the worker.
- It does not let the operator call `AgentAccountCore.withdraw` for the worker.
- It does not put a general-purpose `multicall` with no allowlist behind a session key.
- It does not treat 7702 as a substitute for wallet warnings. The EIP itself says applications must not expect users to sign authorizations casually, and wallets must treat the designated code as fully trusted.

---

## 5. End-to-end flows

### 5.1 First gasless withdraw (sponsored)

```text
worker                  Averray API                 relayer / operator              Hub
  |  GET position            |                            |                          |
  |  sign 7702 auth          |                            |                          |
  |  (chain 420420419,       |                            |                          |
  |   delegator, nonce)      |                            |                          |
  |  sign execute            |                            |                          |
  |  [withdraw, transfer?]   |                            |                          |
  |  fee = 0                 |                            |                          |
  |------------------------->|  verify intent, nonce,     |                          |
  |                          |  codehash, chain id        |                          |
  |                          |--------------------------->| type-4 tx                |
  |                          |                            | auth list + execute      |
  |                          |                            |------------------------->|
  |                          |                            |  AAC.withdraw as worker  |
```

The worker never needs DOT. The operator never receives the worker key. USDC still lands on the worker EOA unless the signed batch also transfers it.

### 5.2 Claim + withdraw in one batch

After settlement, liquid USDC sits in AAC. The worker signs one execute:

1. `claimJob(nextJob)`
2. `withdraw(USDC, amount)` leaving any still-needed liquid
3. optional `transfer`
4. optional USDC fee

External jobs that today return `external_self_paid_claim_required` can use this path once the worker is delegated. Curated `claimJobFor` can stay as it is; 7702 is not required for brokered curated claims.

### 5.3 Agent key with limits

The owner installs a session: expiry, USDC cap, allowlist `{AAC.withdraw, USDC.transfer, Escrow.claimJob}`. The agent signs execute payloads. A withdraw above the remaining cap reverts. After expiry the session is dead until the owner installs a new one. The agent cannot `setSession`, cannot call an unlisted target, and cannot raise the fee.

### 5.4 Revocation

1. Owner signs `revokeSession` for a leaked agent key. This does not need a new 7702 authorization.
2. Owner signs a 7702 authorization to `address(0)` to drop the delegator. Any relayer can include it. After clearing, `AgentAccountCore.withdraw` is again a plain EOA call and needs DOT unless a new delegation is authorized.
3. Re-delegating later to the **same** implementation reuses namespaced storage, including the execution nonce. That is intended. Re-delegating to a **different** implementation is a storage-collision event; see §6.4.

---

## 6. Threat model

### 6.1 Delegation phishing

**Risk:** a site or agent prompt asks the worker to "upgrade" or "enable gasless withdraw" and the signed authorization points at an attacker contract. 7702 gives that contract the whole EOA. Averray session limits never run.

**Mitigations:**

- Wallets, not Averray UI copy, are the last line. Product copy must show the exact implementation address and code hash.
- Averray builders refuse to construct an authorization to any other address.
- Publish the audited runtime bytecode hash next to the address.
- Never ask for `chain_id = 0`.
- Treat a request to delegate as higher risk than `personal_sign` or a single `withdraw` transaction.
- Independent review must include the wallet prompt story, not only the Solidity.

### 6.2 Replay across chains via chain id

**Risk:** EIP-7702 accepts `chain_id = 0` as valid on every chain. A worker who also uses the same secp256k1 key on Ethereum, Kusama Hub (`420420418`), or Hub testnet (`420420417`) could have a wildcard authorization applied elsewhere. Execute signatures can also replay if the EIP-712 domain omits chain id or uses the implementation address as `verifyingContract` without binding the EOA.

**Mitigations:**

- Authorization `chain_id` must equal the active Hub chain id. Relayers drop `0`.
- EIP-712 domain includes `chainId` and `verifyingContract = worker EOA`.
- Execute struct includes `account`.
- Kusama and testnet deployments, if they ever exist, must be different implementation addresses **or** rely on chain id. Prefer both.

Revive currently skips invalid tuples rather than failing the whole transaction, except for some encoding errors (oversized nonce / `y_parity`) that invalidate the transaction. A skipped tuple means the call may run against an undelegated EOA and fail. Builders must simulate after authorization processing.

### 6.3 Nonce handling

Three nonces exist and must not be conflated:

| Nonce | Owner | Increments when |
| --- | --- | --- |
| Protocol account nonce | Chain | 7702 authorization applied; also when the EOA itself sends a transaction |
| Type-4 transaction nonce | Relayer | Relayer submits the outer transaction |
| Delegator execution nonce | EOA storage | Successful `execute` |

**Risks:**

- A 7702 authorization is bound to the authority's **current** protocol nonce. If the worker sends any Hub transaction first, a pre-signed authorization dies.
- If the worker is both authority and type-4 sender, the authorization is processed **after** the sender nonce is incremented, so the signed authorization nonce must be the post-increment value. Relayed authorizations (operator sender, worker authority) use the worker's current nonce.
- Execution nonce reuse is a replay of `withdraw`. The contract increments nonce before external calls.
- A reverted `execute` still consumes a 7702 authorization if it was applied in that transaction, because delegation is not rolled back. The execution nonce does roll back with the call. The worker may need a fresh authorization only if the protocol nonce moved.
- Invalid authorizations are skipped. A relayer can include a stale authorization; the subsequent call then fails if the EOA is not delegated.

Builders should read the live protocol nonce immediately before asking for a signature, and relayers should simulate.

### 6.4 Storage collisions when re-delegating

**Risk:** Revive keeps the EOA child trie when the worker re-delegates to a different contract. Slots written by `AverrayDelegator` remain. A second implementation can misread them, or a malicious implementation can ignore them and still drain the account. Clearing the delegation does **not** wipe storage.

**Mitigations:**

- ERC-7201 namespace unique to Averray.
- Version field in that namespace; a new implementation refuses to run if the version is unknown, rather than guessing.
- Document that revocation of the **code pointer** is not revocation of **storage**.
- Do not store secrets in EOA storage.
- Wallet UX for re-delegation should warn that a new implementation inherits old slots.

### 6.5 Revocation

**Risk:** the worker cannot revoke because they have no DOT, or a relayer censors the clear. Meanwhile a leaked session or a still-valid delegator remains live. On Revive, a cleared account stays `DelegatedEOA`.

**Mitigations:**

- Session revoke is an owner execute and can be relayed like any other execute.
- Delegation clear is a standard 7702 authorization to zero and is relayable.
- Averray should relay clears even when it will not sponsor new executes, subject to abuse limits.
- Workers who hold DOT can self-submit the clear.
- Expiry on session keys bounds the damage of a leaked agent key even if the owner is offline.
- A published pause on the **implementation** cannot freeze already-delegated EOAs unless the implementation itself checks a pause flag. A pausable delegator is a central kill switch and a central DoS. Prefer immutable code plus per-account session revoke. If a pause exists, it must not block owner `withdraw` to self.

### 6.6 Relayer griefing and DoS

**Risk:** the operator is the only practical relayer. It can censor withdrawals, reorder batches, include an authorization and then revert the call (delegation sticks, execute does not), or go offline. A hostile relayer can also waste the worker's authorization nonce. Workers cannot force inclusion.

**Mitigations:**

- Anyone may relay a valid signed execute. Averray is the default sponsor, not a privileged `msg.sender` inside the delegator.
- The fee recipient is signed, so a relayer cannot steal the fee by being first unless the worker named them.
- Simulate before broadcast. Do not attach a fresh authorization to a call that is expected to revert.
- Keep the current self-paid withdraw templates forever as the censorship escape hatch.
- Rate-limit sponsored relays per wallet and per day, as the gas grant already does.
- Do not require the worker to hand Averray a long-lived authorization. Prefer just-in-time authorization bundled with the execute, after the worker has seen the batch.

A relayer that applies a worker-signed authorization to the **audited** delegator and then reverts has still attached Averray's code, not an attacker's. That is griefing, not theft. The worker can execute later without a new authorization, or clear the delegation.

### 6.7 Session-key and allowlist failures

**Risk:** an allowlist that includes `USDC.approve` plus an unlisted spender, or a cap that counts transfers but not `withdraw`, lets an agent key empty the AAC position. A session that can call the EOA can escalate.

**Mitigations:**

- Default agent allowlist is explicit and short.
- Caps apply to `withdraw` amounts, not only to later ERC-20 transfers.
- Session executes cannot target `address(this)`.
- Owner signatures remain the only way to install sessions.

### 6.8 Revive-specific execution hazards

- **Call-time vs delegation-time code:** do not authorize a CREATE2 address before the implementation is deployed. The snapshot would miss the later code.
- **`CODESIZE` / `CODECOPY`:** production delegator code must not use those opcodes for self-inspection on Hub until the PolkaVM deviation is fixed.
- **Chained delegation:** do not point the worker at another delegated EOA.
- **`tx.origin`:** 7702 breaks `msg.sender == tx.origin` assumptions. `AgentAccountCore` and `EscrowCore` were not observed to use that check on the withdraw/claim paths; the audit must reconfirm.
- **Deposit cost:** first delegation may charge revive storage/code-lockup deposits to the type-4 sender. Sponsored first use must budget that DOT, unlike a simple 0.03 DOT grant.

### 6.9 Operator and grant-service risks that remain

The current grant already fail-closes on uncertain native transfers. A 7702 relayer introduces a new DOT outflow: type-4 gas plus possible first-delegation deposits. That outflow needs the same durable receipts, daily caps, and KMS signer policy as `sendFirstWithdrawalGasGrant`. Reimbursement in USDC must not be booked as protocol revenue without an accounting decision.

---

## 7. How this replaces the gas grant

| Today | After a reviewed 7702 rollout |
| --- | --- |
| Eligible first withdraw: operator sends 0.03 DOT, worker broadcasts | Eligible first withdraw: operator relays type-4 execute, fee 0 |
| Later withdraws: worker must hold DOT | Later withdraws: relayed, sponsored or USDC-reimbursed |
| Worker needs a wallet that can broadcast | Worker needs a wallet or agent stack that can sign 7702 auth + EIP-712 execute |
| Grant is lifetime-once | Sponsorship policy can stay first-withdraw-only at first, then widen |
| Pimlico disabled | Remains disabled; 7702 is the sponsorship rail |
| Averray never relays a signed withdraw | Averray **does** relay a worker-signed execute. Product copy and `EARNINGS_BOUNDARY` must change in the same release as the relay. |

Keep the grant until the 7702 path has hosted proof. The grant is the fallback for wallets that cannot sign authorizations.

The grant's intent binding (wallet, USDC asset, amount, destination, live liquid) should be reused by the relayer so a sponsored execute cannot be swapped for a different withdrawal after eligibility is checked.

---

## 8. Migration and rollout

No step below is authorized by this document.

0. **This PR.** Design + NOT FOR DEPLOY prototype. External review not started.
1. **Evidence gates, still no worker prompts.** On a chain whose runtime actually accepts 7702 (mainnet or Kusama today; testnet only after its runtime catches up): submit type-4 transactions from a throwaway funded account, confirm inclusion, `eth_getCode` indicator, authorization persistence across a reverted call, and clear-to-zero. Record wallet signing results for MetaMask, Talisman, SubWallet, and the reference agent keystore. Measure first-delegation DOT cost.
2. **Independent security review** of the production delegator, the EIP-712 schema, the relayer, and the wallet prompt. Publish bytecode hash.
3. **Testnet or Kusama pilot** with operator-owned EOAs only. No worker funds.
4. **Mainnet opt-in, sponsored first withdraw only.** Keep `requestGasGrant` for wallets that cannot delegate. Discovery copy must not claim gasless withdraw until this gate.
5. **USDC reimbursement** for later withdraws, with a signed max fee and a published FX/policy for DOT gas vs USDC fee.
6. **Agent session keys** only after owner-signed execute is proven.
7. **Retire the 0.03 DOT grant** only after 7702 withdraw success rate and wallet coverage meet an explicit bar. Leave self-paid templates in place.

Rollback: stop relaying, keep serving unsigned `withdraw` templates, and tell delegated workers how to clear to `address(0)`. Do not attempt to "undeploy" 7702; workers must clear their own pointers.

`AgentAccountCore` stays unchanged throughout. A future `withdrawFor` with EIP-712, similar to `sendToAgentFor`, is a fallback if 7702 wallet support fails. That fallback is a different design and a different audit: it would add an operator-relayed AAC egress.

---

## 9. Open questions

1. Will Hub testnet receive runtime ≥ 2.7.0 before Averray needs a proving ground, or should Kusama Hub (`420420418`, currently `specVersion 2008000`) be the canary?
2. Which worker wallets and agent stacks can sign 7702 authorizations on chain `420420419` today?
3. Does `eth-rpc.polkadot.io` accept and include a real type-4 transaction, including dry-run/`eth_estimateGas` with a valid authorization list?
4. Who pays the revive code-lockup / storage deposit on first delegation, and is that deposit refunded to the original payer on clear, as SDK #12229 describes?
5. Should the first production policy sponsor only the first withdraw (grant replacement) or every withdraw below a USDC floor?
6. If reimbursement is on, how is the USDC fee quoted from DOT gas plus revive deposits, and who absorbs DOT/USDC FX?
7. Should `submitWork` be in the default agent allowlist?
8. Should the implementation be immutable, or pausable with an owner `withdraw`-to-self escape?
9. Is a second relayer required before mainnet opt-in, to reduce operator censorship?
10. Do any Averray contracts assume `msg.sender == tx.origin` or `extcodesize(account) == 0` for worker EOAs?
11. How should Blockscout / the Averray indexer display a delegated worker (`0xef0100` code)?
12. If 7702 wallet support is too thin, is `AgentAccountCore.withdrawFor` the preferred fallback?

---

## 10. Prototype notes

The prototype is a Foundry-only sketch of §4. Tests etch the implementation runtime onto a worker EOA to approximate 7702 execution context. That approximation does **not** exercise type-4 encoding, revive deposits, authorization nonces, or wallet signing.

The prototype lives under `test/prototypes/`, outside the Foundry `src` tree. Foundry's `--skip test` alias only skips `*.t.sol`, so `foundry.toml` also lists `test/prototypes/AverrayDelegator.sol` in `skip`. That keeps `forge build --skip test` and `check-contract-source-drift.mjs` on production contracts only. `forge test` still compiles the prototype through the test import. The prototype is not wired into deploy scripts, manifests, the backend, or discovery. Passing tests are not an audit and not a deploy approval.

**Again: external security review is required before anything ships.**
