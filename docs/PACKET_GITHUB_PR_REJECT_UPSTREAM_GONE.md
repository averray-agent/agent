# Packet: operator rejection for a github_pr submission whose PR is gone upstream

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`, backend only. Do not
review or summarise the packet; implement it. Claude gates it before merge.
Each guard under "Acceptance" needs a test that goes RED when the guard is
removed.

- **Approval:** Pascal approved writing this on 2026-12-13.
- **Builds on:** #1516 (`upstream_gone` classification, merged `5784b4d8`).
- **No contract change. No new chain write path.**

## Why

- Since #1516, 7 submitted `github_pr` sessions are classed `upstream_gone`
  (`/health` `githubUpstream.upstreamGoneCount` = 7 at 2026-12-13 21:09Z).
- Their PRs return 404 while 6 of the 7 repos are public and readable, so
  the work can never be verified. Our rule pays merged work only.
- Today the only operator lever is `POST /admin/verifier/run`. For these
  sessions the `github_pr` handler escalates to `human_fallback` with
  outcome `disputed` (`verifier-handlers.js` ~L627-645). That outcome is not
  a settlement outcome (`verifier-service.js` ~L221), so nothing happens on
  chain: the reserve (1 USDC each) stays locked and the session never ends.
- Pascal needs one deliberate, audited way to reject exactly these
  sessions so they settle like any other rejection.

## Behaviour

1. **New admin route** `POST /admin/verifier/reject-upstream-gone` (role
   `admin`; same auth helper as `/admin/verifier/run`).
   Body: `{ sessionId, reason, preview? }`. `reason` is required, non-empty,
   at most 500 chars.
2. **Preconditions, all checked server-side; any failure → 409 with a
   machine code, no state or chain write:**
   - session exists, status `submitted`, verifier mode `github_pr`;
   - the persisted observation is `upstream_gone` **for the current run**:
     `missingUpstream.runs >= GITHUB_GONE_RUNS` and
     `missingUpstream.runId === lastRun.runId` (the same test
     `getStatus().upstreamGone` uses — reuse it, do not copy it);
   - a **live re-check at call time** still returns 404 or 410 for the PR
     endpoint **and** GitHub access is proven in the same call (reuse the
     #1516 access proof). A 401/403/429/5xx/network error refuses with
     `upstream_unavailable`; a PR that reads again refuses with
     `upstream_present`.
3. **The verdict** is `{ outcome: "rejected", reasonCode:
   "GITHUB_PR_UPSTREAM_GONE", detail }`, and it settles through the
   **existing** `verifySubmission` settlement path with
   `expectOutcome: "rejected"` (`resolveSinglePayout(..., false, ...)`,
   receipts, `ingest`, badges, run receipt). Inject the verdict source; do
   not add a second chain-write path.
4. **Never approves, never pays, never opens a dispute.** No amount input.
   The worker keeps the contract's 7-day dispute right
   (`EscrowCore.DISPUTE_WINDOW`); nothing here touches it.
5. **`preview: true`** runs every precondition and returns the planned
   verdict with no chain or state write.
6. **Retry-safe:** a retry after the chain already shows `Rejected` uses the
   existing receipt-recovery branch; it must not send a second transaction.
7. **Audit:** one structured log line per decision (sessionId, jobId,
   reasonCode, reason, admin wallet as already logged for admin calls), and
   the operator activity feed records it.
8. After a successful rejection the session leaves the `upstream_gone`
   list and the overdue count on the next poll.

## Name the consumers (list them in the PR body)

`verifier-routes.js`, `verifier-service.js` (`verifySubmission`, settlement,
`ingestBrokeredDecision` if used), `github-pr-review-service.js`
(`getStatus`, observations), `github-review-disposition.js`, the operator
activity feed, `/admin/status`, the operator app, `scripts/ops/`, and any
Hermes/monitor reader of verifier outcomes or reason codes (grep
`HUMAN_REVIEW_REQUIRED`, `reasonCode`, `upstream_gone` across
`mcp-server`, `scripts`, `.github`, `app`).

## Acceptance (each RED when its guard is removed)

- Non-admin → 401/403.
- Missing or empty `reason` → refused.
- Session not `submitted`, or not `github_pr` → 409.
- Observation below 3 runs → 409, no chain call.
- Observation from a stale run (`runId` ≠ last run) → 409, no chain call.
- Live re-check returns 200 → 409 `upstream_present`, no chain call.
- Live re-check returns 401, 403, 429, 5xx or a network error → 409
  `upstream_unavailable`, no chain call.
- Live 404 without access proof in the same call → 409, no chain call.
- Happy path calls `resolveSinglePayout` exactly once with `approve=false`
  and reason code `GITHUB_PR_UPSTREAM_GONE`; never `approve=true`, never
  `openDispute`.
- `preview: true` → planned verdict, zero chain calls, zero state writes.
- Retry when chain already `Rejected` → zero new transactions, receipt
  recovered.
- After success the session is absent from `upstreamGone` and overdue.

## After merge (operator)

The 7 sessions (from the #1516 PR body): `pr-mermaid-js-zenuml-core-628`,
`pr-mermaid-js-zenuml-core-622`, `pr-opsimate-opsimate-1316`,
`pr-x-lab2017-open-dipper-19`, `pr-naninu123-4evergent-274`,
`pr-siroagent-siro-29`, `pr-hanzo-js-sdk-1`.

1. Claude prepares one preview call per session; Pascal runs them.
2. Claude checks every preview; Pascal runs the commits.
3. Claude verifies on chain: each job `Rejected`, then `Closed` after the
   7-day window (all 24 earlier v3 rejections reached `Closed` or a dispute,
   checked 2026-12-13).
