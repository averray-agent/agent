# Packet: choose the browser wallet, and never hang on a signature

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or summarise
the packet; implement it. Claude gates it before merge. Each guard under
"Acceptance" needs a test that goes RED when the guard is removed. This repo is
public: put no user names, emails or wallets in the PR.

- **Approval:** Pascal's brief of 2026-12-31.
- **Scope:** `app/lib/auth/*` and `WalletSignInFlow.tsx`. App only. Start after the WalletConnect PR is merged; both change `wallet-provider.js`.
- **Priority:** 3 of 5.

## Why

`injectedProvider()` uses only `window.ethereum`. With two extensions installed,
one of them owns that object, so the request can go to a wallet the user is not
looking at. While a signature is pending, Sign and Cancel are both disabled and
nothing times out, so only a reload helps. This matches the report of a Talisman
prompt that never opened, but it is **not reproduced**; describe it as likely.

## Behaviour

1. **EIP-6963 discovery.** Listen for `eip6963:announceProvider`, then dispatch
   `eip6963:requestProvider`. Deduplicate by `uuid`. No new dependency.
2. **Picker.** Two or more wallets: show name and icon and let the user choose.
   One: use it directly. None announced: fall back to `window.ethereum`.
3. **Announced names and icons are untrusted.** Render the name as text with a
   length limit. Render an icon only from a `data:image/` URI, in `<img>`, never
   as inline SVG or HTML.
4. **Remember the choice** by `rdns`, not `uuid` (which changes on every load). A
   stored `{version:1, kind}` keeps working. If the remembered wallet is missing,
   show the picker; never switch silently to another wallet.
5. Everything goes through `getActiveWalletProvider`, so sending uses the chosen
   wallet too. Remove listeners from the previous provider on a change.
6. **Cancel works while waiting** for the account request and for the signature.
   After 90 seconds without an answer, stop waiting and show: "No answer from
   your wallet. Open the extension and check for a pending request, unlock it, or
   pick another wallet." Offer Try again and Choose another wallet.
7. **A late answer is ignored.** A signature that arrives after cancel, timeout,
   wallet change or a newer attempt must not call `/auth/verify` or sign anyone
   in. A retry gets a new nonce.
8. **Hex-encode the `personal_sign` message** (UTF-8 bytes as `0x...`). The signed
   bytes are the same, and viem in our own tree does it this way. `/auth/verify`
   still receives the original text.

## Acceptance (each RED when its guard is removed)

- Two announced wallets, `window.ethereum` owned by A, user picks B: account,
  signature and a transaction all go to B only.
- One wallet: no picker. None announced: `window.ethereum` works as today.
- Remembered wallet missing: picker, no silent fallback.
- An `https:` icon, or a name containing HTML, renders safely.
- Cancel works during a pending signature; the late signature is ignored.
- Timeout (fake clock) shows the text and re-enables the buttons.
- The hex decodes to the exact message, including a non-ASCII character, and a
  real key's signature over it passes `verifySiweMessage`.

## After merge (operator)

Pascal tests Chrome with MetaMask and Talisman both installed: pick Talisman,
the prompt opens, sign-in works.
