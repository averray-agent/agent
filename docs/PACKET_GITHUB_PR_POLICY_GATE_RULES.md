# Packet: a superseded CLA/DCO check must not block a merged PR, and a closed PR is a rejection

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`, backend only. Do not
review or summarise the packet; implement it. Claude gates it before merge.
Each guard under "Acceptance" needs a test that goes RED when the guard is
removed.

- **Approval:** follows Pascal's request of 2026-12-22 to work on leftovers.
- **Scope:** `summarizeGithubChecks` and the github_pr verdict order in
  `mcp-server/src/services/verifier-handlers.js`, plus tests. No new route,
  no human override, no contract change.

## Why (real verifier on live GitHub data, 2026-12-22, `e70f273f`)

- `pr-baisesystems-gohyperlevel-21`: PR BAISESYSTEMS/GoHyperLevel#27 was
  merged 2026-11-11. Its head commit has two completed `CLA signed` runs from
  the same app (`github-actions`), in different check suites: `failure` at
  2026-11-07T02:18Z, before the contributor signed, and `success` at
  2026-11-11T03:06Z. `summarizeGithubChecks` keeps both, so the old failure
  forces `disputed / HUMAN_REVIEW_REQUIRED`. With only the newest run the
  same code returns `approved`. The worker has been unpaid for 41 days.
- `pr-cncf-techdocs-105`: PR cncf/techdocs#406 was closed without merge, with
  `DCO = action_required`. The gate escalates before the closed-unmerged
  blocker counts, so the outcome is `disputed`. Without the gate the same
  code returns `rejected`. `disputed` does nothing on chain and there is no
  human verdict route, so the job can never finish.

## Behaviour

1. **Newest run wins, for policy gates only.** Among check runs matching the
   existing CLA/DCO/license pattern, group by exact `name` + `app.slug` and
   keep the newest by `started_at`, then by numeric `id`.
   - If a run has no readable `app.slug` or `started_at`, keep every run of
     that group. Never drop a failure because data is missing.
   - A newest run that is not completed keeps the gate unresolved, as today.
   - Same name from a **different** app is a different gate; both count.
   - Ordinary CI runs are **not** deduplicated.
2. **Closed without merge is a definite failure.** On a verified and complete
   GitHub read with `state === "closed"` and `merged === false`, a failing
   policy gate no longer escalates; the outcome is `rejected` with the
   existing blocker text. Every other escalation (repository identity
   unknown, partial or failed read, unverified claimant binding) keeps its
   current precedence, also for closed PRs.
3. An **open** or **merged** PR whose newest gate run fails still escalates to
   human review.

## Name the consumers (list them in the PR body)

`policyGates` feeds the review fingerprint in `github-pr-review-service.js`
(~L278), the stored lookup, and `github-pr-review-policy.test.js`. State what
the deploy does to existing sessions: the fingerprint of a deduplicated PR
changes once, and a merged + approved session then settles through the
existing poller path. Expect exactly one such payout (1 USDC,
gohyperlevel-21).

## Acceptance (each RED when its guard is removed)

- Older failure + newer success, same name and app, merged → `approved`.
- Older success + newer failure → escalates.
- Order of the array does not matter (test both orders).
- Same name, different apps, one failing → escalates.
- Missing `started_at` or `app.slug` on either run → escalates.
- Two ordinary CI runs with the same name, older failing → still failing.
- Closed unmerged + failing gate → `rejected`; the poller sends nothing.
- Closed unmerged + failing gate + partial read → escalates.
- Closed unmerged + failing gate + unknown repository identity → escalates.
- Merged + failing newest gate → escalates.

## After merge (operator)

1. Claude checks that gohyperlevel-21 settles once, on chain.
2. Pascal previews techdocs-105, expects `rejected`, then commits with
   `expectOutcome: "rejected"`.
