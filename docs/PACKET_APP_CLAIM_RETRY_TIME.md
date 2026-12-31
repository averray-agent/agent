# Packet: show when a refused claim can be retried

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or summarise
the packet; implement it. Claude gates it before merge. Each guard under
"Acceptance" needs a test that goes RED when the guard is removed. This repo is
public: put no user names, emails or wallets in the PR.

- **Approval:** Pascal's brief of 2026-12-31.
- **Scope:** operator app claim screen, plus one additive backend field.
- **Priority:** 1 of 5 (promised to a user).

## Why (checked on `520ddd0a`)

When the shared 24-hour newcomer allowance is used up, preflight returns
`catalogueDailyBudget.retryAfter` and a failed claim returns
`details.retryAfter` with HTTP 409. The app drops both: `buildClaimTerms` in
`app/lib/work/human-work.js` keeps only the reason, and `handleClaimAction` in
`app/components/work/WorkJobDetail.tsx` keeps only the error message. The worker
sees a disabled button and no time.

The per-wallet daily limit (`dailyExposure`, `worker-daily-exposure.js`) has the
same field and the same gap. Cover both.

## Behaviour

1. One shared helper reads the retry time from preflight
   (`catalogueDailyBudget`, `dailyExposure`) and from a claim error
   (`ApiError.body.details`). When both budgets refuse, show the **later** time.
2. Accept only a full ISO 8601 time. `details.retryAfter` is also used for
   prose ("the direct claimJob transaction is confirmed",
   `job-execution-service.js`). Prose must never render as a date or start a
   timer, and must not produce "no retry time available" either.
3. Next to the refusal, show local time with zone, then UTC. Word it as "You can
   try again from ...": another newcomer may take the freed amount first, so it
   is not a promise.
4. A budget refusal with `retryAfter: null` or no field shows "No retry time
   available". Any other refusal shows nothing new.
5. When the time arrives, refetch preflight, eligibility and net reward once
   each. `WorkJobDetail` already has a 15-second clock; use it. If the answer is
   still a refusal with a new time, show that time and wait again. If it returns
   the same or a past time, do not refetch in a loop: at most once per 60 s.
6. A refetch must not clear the refusal while it is loading, and Claim stays
   disabled until the new preflight allows it. A retry never claims by itself.
7. A claim error's time clears when the job or wallet changes, or when a new
   preflight allows the claim.
8. Backend: add `retryAfterSeconds` to the newcomer refusal in
   `mcp-server/src/core/catalogue-daily-budget.js`, computed as the global
   refusal already does, omitted when `retryAfter` is null. The existing code in
   `server.js` then sets the HTTP `Retry-After` header. Do not change
   `retryAfter`. The app reads the body, because the header is not exposed
   through CORS.

## Consumers to name in the PR body

`ClaimHonestyPanel.tsx`, `claim-readiness.js`, `WorkJobDetail.tsx`, preflight and
eligibility (`platform-service.js`, `job-catalog-service.js`), MCP `preflightJob`,
`explainEligibility` and `claimJob`, and any schema or snapshot test that pins the
refusal's shape.

## Acceptance (each RED when its guard is removed)

- Preflight newcomer refusal shows local and UTC time (run the test in UTC and
  in a zone with a half-hour offset).
- Per-wallet daily refusal does the same; with both, the later time wins.
- A 409 claim error shows the time from its body.
- Null shows "No retry time available"; prose shows neither a date nor that text.
- At the retry time all three reads run once; a stale answer does not loop.
- Claim stays disabled during the refetch, and no claim is sent automatically.
- Backend: newcomer refusal carries the header; with null, no header.
