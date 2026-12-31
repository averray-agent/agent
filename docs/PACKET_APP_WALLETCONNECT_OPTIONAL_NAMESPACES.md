# Packet: WalletConnect must not demand more than sign-in needs

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or summarise
the packet; implement it. Claude gates it before merge. Each guard under
"Acceptance" needs a test that goes RED when the guard is removed. This repo is
public: put no user names, emails or wallets in the PR.

- **Approval:** Pascal's brief of 2026-12-31.
- **Scope:** `app/lib/auth/wallet-provider.js`, its types, and the screens that send transactions. App only.
- **Priority:** 2 of 5 (promised to a user).

## Why

Pairing requires chain `eip155:420420419` and seven methods. A wallet that lacks
any one of them rejects the whole proposal. Sign-in needs only an account and
`personal_sign`.

## What 2.19.1 really does (run against the installed library, 2026-12-31)

| Settings | Required sent | Optional sent |
|---|---|---|
| Today | Hub, seven methods | nothing |
| `chains:[HUB]`, four methods, rest in `optionalMethods`, no `optionalChains` | Hub, four methods | **nothing, dropped silently** |
| `optionalChains:[HUB]`, but `connect({chains:[HUB]})` | **Hub again** | Hub, all methods |
| `optionalChains` in both init and `connect()` | nothing | Hub, all methods |

- Row 2 looks like the obvious fix and is wrong: the session would lack
  `eth_sendTransaction`, which breaks phone rulings, deposits and withdrawals.
- An empty required chain list does not throw.
- With only optional chains, the active chain is the **first one the wallet
  approved**. Offering Hub and Ethereum to a wallet that approves both left
  Ethereum (1) active, and `accounts` listed only that chain.

## Behaviour

1. Send no required namespace. Pass `optionalChains: [420420419, 1]`,
   `optionalMethods` (the seven) and `optionalEvents`, and use the same
   `optionalChains` in `connect()`. Chain 1 is there only so that wallets which
   do not know the Hub can still sign.
2. After pairing **and after restoring a session**: if the Hub is approved, it
   must be the active chain before the provider is handed out.
3. **Sign-in accepts any approved `eip155` account.** The signed message carries
   its own chain id and the server checks that; the wallet's network does not
   change the signature. The Hub check moves from pairing to sending.
4. **Sending is refused before any wallet request** unless the session approved
   both `eth_sendTransaction` and the Hub, and `eth_chainId` is the Hub. Message:
   "This wallet can sign in but can't send transactions on Polkadot Hub. Use
   MetaMask or a browser wallet." Without this check the library passes an
   unapproved `eth_sendTransaction` to a public RPC node.
5. That check has to cover both paths: `sendTransaction` in `wallet-provider.js`
   (arbitration, deposit, withdrawal) and `ensureWalletReady` in
   `app/lib/wallet/funding.ts`, because `FundingFlow` sends through viem directly.
6. An existing stored session keeps working without pairing again.
7. A wallet that approves no `eip155` account gets a clear message, not an
   endless pairing screen.
8. The phone pairing screen has only a MetaMask link. Add "Copy pairing link" so
   other phone wallets can be used, and stop calling the wallet "MetaMask" where
   any wallet works. Never log or store the pairing link.

## Must not break

MetaMask Mobile pairing and phone rulings (`ArbitrationSigningPanel.tsx`), funding,
deposit, withdrawal, injected wallets, and
`scripts/ops/walletconnect-env-contract.test.mjs`. The existing test that asserts
the Hub as a **required** chain must change; say so in the PR.

## Acceptance (each RED when its guard is removed)

- A test runs the **installed** library with a stub signer and reads the proposal:
  no required namespace, both chains, all seven optional methods. Asserting our
  own options object is not enough; that is how row 2 would pass.
- Wallet approves only chain 1 with `personal_sign`: sign-in works, each of the
  four sending screens is refused with the message, no wallet or RPC call made.
- Wallet approves `[1, Hub]`: the Hub is active, after pairing and after restore.
- Hub approved without `eth_sendTransaction`: sending refused.
- Full approval: a ruling sends exactly as today.
- No `eip155` account: clear error, pairing state cleared.

## After merge (operator)

Pascal pairs MetaMask Mobile once, signs in, and opens a ruling **without
sending it**. Then one sign-in with another iPhone wallet.
