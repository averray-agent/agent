# Packet: a merged PR that the verifier will not approve must reach a person, and the worker must be told why

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`, backend only. Do not
review or summarise the packet; implement it. Claude gates it before merge.
Each guard under "Acceptance" needs a test that goes RED when the guard is
removed.

- **Approval:** Pascal asked for the leftovers to be worked on 2026-12-22.
- **Scope:** review disposition, the overdue warning, and one additive field
  on the pending verifier result. **No change to what gets approved, rejected
  or paid.** No contract change.

## Why (live and code, 2026-12-22, `e70f273f`)

- Job `pr-lingdojo-kana-dojo-34026`: PR lingdojo/kana-dojo#34372 was merged
  2026-11-20T13:54Z. On 2026-12-22 `/verifier/result` still says `verifying`.
  The worker reported it on 2026-11-22 (averray-agent/agent#1513). No warning
  was ever raised.
- Cause of the non-approval: the job sets `requireClaimantBinding: true` and
  the PR body has no labelled wallet or session line. Running
  `inspectAverrayClaimantBinding` from `main` on the live body returns
  `status: "missing"`, a definite claimant failure
  (`verifier-handlers.js` ~L487-505), so the outcome is not `approved`. The
  same body plus one `Agent identity: <wallet>` line returns `matched`.
- Cause of the silence: `githubReviewDisposition`
  (`core/github-review-disposition.js`) returns `operator_review` for merged
  PRs **only** when `previewOutcome === "approved"`. Those settle by
  themselves. Merged + not approved falls through to `awaiting_evidence`.
  `getStatus()` and `health-capability.js` (~L958-964) count only
  `operator_review` as overdue, so it waits forever unseen.
- Cause of the confusion: `getResult` (`verifier-service.js` ~L785-801) tells
  the worker only `verifying`. The worker could fix this in one minute by
  editing the PR body, and nothing says so.

## Behaviour

1. **Disposition.** A complete observation with `merged === true` and
   `previewOutcome !== "approved"` returns `operator_review`. Order of the
   existing rules stays: self-merge hold, then `upstream_gone`, then the
   rest. `awaiting_evidence` remains for a session with no observation yet.
2. **Overdue** then follows from the existing SLA rule, in both
   `getStatus()` and `health-capability.js`. Do not add a second rule or
   count a session twice.
3. **Store why.** When the poller writes `github_pr_review_observation`, add
   `previewReasonCode` and `workerAction`. `workerAction` is a fixed code or
   null, derived from the verdict's structured `checks`/claimant status,
   never from parsing `detail` text:
   - `claimant_line_missing` when binding is required, the body was readable
     and the status is `missing`;
   - `claimant_line_mismatched` when it is `mismatched`;
   - otherwise null.
   A change in either field must refresh the stored observation (today's
   change test looks at fingerprint, outcome, merged and state only). An
   edited PR body changes none of the fingerprint inputs.
4. **Tell the worker.** While pending, `getResult` adds, only when
   `workerAction` is non-null:
   `workerAction: { code, message, acceptedLabels }`. `acceptedLabels` comes
   from the exported `AVERRAY_CLAIMANT_LABELS`. The message says: edit the
   pull request description, add one labelled line with the claimant wallet
   or claim session, and the next review run re-reads it. It must not promise
   approval or payment. `status` stays `verifying`; every existing field
   keeps its shape.
5. **No other public surface.** No wallet, session id or GitHub text is added
   to `/health` or to the message.

## Name the consumers (list them in the PR body)

Readers of the disposition: `github-pr-review-service.js`,
`health-capability.js`, `github-claim-guardrails.js` and its tests,
`github-author-visibility.js`, `/admin/status`, the operator activity feed.
Readers of the pending result: `verifier-routes.js`, the MCP tools,
`app/lib/api/verifier-output.js`, `sdk/`, `docs/api/openapi.json`. Monitor:
`settlement.overdueReview` in `depre-dev/averray-reference-agent` turns the
money path red at 5; say so in the PR body with the expected live count.

## Acceptance (each RED when its guard is removed)

- Merged + `rejected` → `operator_review`; merged + `disputed` →
  `operator_review`; merged + `approved` → unchanged; open → unchanged
  `waiting_for_merge`; closed unmerged → unchanged; self-merge hold and
  `upstream_gone` still win.
- Merged + `rejected` older than the SLA appears once in `overdueReview`, in
  both `getStatus()` and the health counts; younger than the SLA does not.
- The poller still calls `verifySubmission` **only** for merged + approved.
  Merged + rejected makes zero settlement calls.
- Missing claimant line → stored `workerAction: claimant_line_missing`, and
  `getResult` returns it with `status: "verifying"`.
- Body edited to add a correct line (same head SHA, same checks) → next run
  clears `workerAction`, the outcome becomes `approved`, and the normal path
  settles once.
- Unreadable body or an unavailable GitHub read → no `workerAction`.
- The message contains no wallet, session id or upstream text.

## After merge (operator)

Claude reads `/health`: `overdueReview` rises by the merged-but-unapproved
sessions that were hidden. Those are real items for Pascal, not a regression.
