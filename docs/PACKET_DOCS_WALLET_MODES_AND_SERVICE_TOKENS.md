# Packet: docs catch up with wallet modes and service tokens

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or summarise
the packet; implement it. Claude gates it before merge. Each guard under
"Acceptance" needs a test that goes RED when the guard is removed. This repo is
public: put no user names, emails or wallets in the PR.

- **Approval:** Pascal's brief of 2026-12-31.
- **Scope:** three Markdown files. No code.
- **Priority:** 5 of 5.

## Changes

1. `docs/AGENT_WALLET_ONBOARDING.md` (~L104-112) calls `substrate-native` planned.
   The live `agent-tools.json` lists four modes: `evm-siwe`,
   `agent-self-custody` and `substrate-native` as `supported`, and
   `service-token` as `supported_operator_issued`. Take what each mode can and
   cannot do from the manifest source, `mcp-server/src/core/discovery-manifest.js`,
   not from this packet. If an action is not available to `substrate-native`
   there, say so in the doc.
2. `skills/averray-worker/SKILL.md` (~L27) says "Averray has no API key". Replace
   with: there is no self-service API key; workers sign in with their own wallet;
   an Averray admin can issue a scoped service token (`docs/SERVICE_TOKENS.md`).
   Keep the "no username or hosted worker account" part.
3. `skills/averray-poster/SKILL.md` (~L41) has the same sentence. Fix it the same
   way, unless service tokens cannot be used for posting; then say that.

Do not suggest that a worker can create a token. Self-service tokens are out of
scope. Do not add zero-width characters (CI checks).

## Acceptance

- `agent-playbooks.test.js` and the AI-instruction integrity check pass.
- A test compares the mode ids and statuses in the onboarding doc with
  `discovery-manifest.js` and goes RED when one of them changes.
