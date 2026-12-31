# Packet: the sign-in message names the site the user is on

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or summarise
the packet; implement it. Claude gates it before merge. Each guard under
"Acceptance" needs a test that goes RED when the guard is removed. This repo is
public: put no user names, emails or wallets in the PR.

- **Approval:** Pascal's brief of 2026-12-31.
- **Scope:** `mcp-server/src/auth/*`, `auth-routes.js`, env templates. Backend only.
- **Priority:** 4 of 5.

## Why (checked live, 2026-12-31)

A nonce requested from `https://app.averray.com` returns "api.averray.com wants
you to sign in", URI `https://api.averray.com`. Wallets compare that with the
page and warn.

## Behaviour

1. New setting `AUTH_SIWE_APP_ORIGINS`: a comma-separated list of exact origins,
   default empty. Set it to `https://app.averray.com` in both backend templates
   (the mainnet one through its generator) and document it in `.env.example`.
   Reject at startup: wildcards, paths, and `http:` except for localhost. Do not
   reuse `CORS_ALLOWED_ORIGINS`; being allowed to call the API is not the same as
   being allowed to name the sign-in site.
2. `POST /auth/nonce`: if the `Origin` header exactly equals an entry, build the
   message with that host as domain and that origin as URI, and return the same
   host in `domain`. **Every other request, including no Origin or an unknown
   one, gets today's response unchanged.** Never copy the header into the
   message; use the matching list entry.
3. `POST /auth/verify`: accept `AUTH_DOMAIN` or the host of a list entry. For a
   list entry, the message URI must also equal that origin. Do not tighten the
   URI rule for `AUTH_DOMAIN`; existing agents may build their own message. All
   other checks (chain id, expiry, nonce, wallet) stay as they are, for both EVM
   and SS58 sign-in.
4. Leave `authConfig.domain` alone. It also feeds the public base URL, badge and
   receipt links, credit consent, idle-balance consent, locked deposits and SIWX.
   None of these may change.

## Consumers to name in the PR body

These send no app Origin and must keep getting `api.averray.com`: MCP
`fetchAuthNonce` and `verifySiwe`, `seed-admin-refresh-token.mjs`,
`run-worker-canary.mjs`, `check-siwe-fresh-wallet-proof.mjs`,
`delist-external-job.mjs`, `post-external-bounty.mjs`,
`reshape-catalog-pr-jobs.mjs`, `run-adversarial-poster.mjs`.

## Acceptance (each RED when its guard is removed)

- App origin: domain, URI and `domain` field name the app; real EVM and SS58
  signatures both verify.
- No Origin, an unknown origin, `https://app.averray.com.evil.test`, `http:` and
  another port: response identical to today apart from nonce and times.
- Verify rejects an unlisted domain, and a listed domain with a different URI.
- A message issued for `AUTH_DOMAIN` still verifies with the setting present.
- A used nonce and another wallet's nonce are still rejected for the app domain.
- Startup rejects a wildcard, a path and a non-local `http:` entry.
- Badge, receipt and credit-consent domains are unchanged.
- `render-mainnet-backend-env.mjs --check` passes.

## After merge

Claude asks the live API for a nonce with and without the app origin.
