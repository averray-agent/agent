# Packet: a PR that GitHub says is gone must not count as "GitHub unavailable"

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or
summarise the packet; implement it. Claude gates it before merge. Each guard
under "Acceptance" needs a test that goes RED when the guard is removed.

- **Approval:** Pascal asked for this on 2026-12-13 (P1 of the post-claim
  brief). The first outside worker is about to claim a github_pr job.
- **Scope:** backend only (`mcp-server/src/services/github-pr-review-service.js`
  and what it calls). No contract, no settlement-rule change.

## Why (live `/health` and code, 2026-12-13)

- `/health` warning `github_pr_review_read_failures`:
  `consecutiveUpstreamUnavailableRuns` **2174**, `upstreamUnavailableCount`
  **7**, `previewErrorCount` 0. `githubUpstream.ok=false`,
  `lastError=github_api_404`, yet `lastSuccessAt` is minutes old. The reader
  works; a fixed set of 7 sessions fails on every run.
- `reviewQueue` (`github-pr-review-service.js` ~L150–175): any item without a
  complete read is skipped as `upstream_unavailable:<reason>`, and a single
  such item sets `githubUpstream.ok=false`. `publicGithubError` (~L410) lets
  any `github_api_[1-5]xx` through, so a **404** is classified exactly like a
  timeout or a 502.
- The run counter (~L339) only resets on a run with **zero** unavailable
  items. With permanently-missing PRs it can never reset, so the warning is
  permanent and hides real outages behind a number that only grows.
- Most likely cause: those PRs or repositories were deleted, made private,
  or renamed. Confirm per session; do not assume.

## Behaviour

1. **Classify "gone" separately from "unavailable".** When the PR read (or
   the repository read it depends on) returns **404 or 410**, the item is
   `upstream_gone`, not `upstream_unavailable`.
   - 401, 403, 429, 5xx, network errors and timeouts stay
     `upstream_unavailable`.
   - **Before treating a 404 as gone, prove the token can read GitHub** in
     the same run: at least one other github_pr item read completely, or a
     cheap authenticated call (for example `GET /rate_limit`) succeeds. If
     neither holds, the 404 is `upstream_unavailable` (a revoked token or
     lost access can also look like 404).
   - A session is `upstream_gone` only after **3 consecutive runs** with that
     result (store the count on the existing `github_pr_review_observation`
     receipt). Until then it stays `upstream_unavailable`.
2. **Nothing settles or rejects automatically.** An `upstream_gone` session
   stays `submitted`. It is listed for the operator with its session id, the
   endpoint that returned 404, the first-seen time and the run count. The
   verdict stays with Pascal through the existing admin preview and verifier
   run routes.
3. **Health tells the truth.**
   - `github_pr_review_read_failures` and `consecutiveUpstreamUnavailableRuns`
     count only `upstream_unavailable` items, so they reset when GitHub
     itself is reachable.
   - `githubUpstream.ok` is false only for unavailable items, not for gone
     ones.
   - Add a separate admin warning `github_pr_review_upstream_gone` with the
     count and the session ids (admin only). Public health shows the count
     only, no ids, wallets or repo names.
4. **Report the current 7.** In the PR body, list each session from the live
   warning (`/admin/status` or the run history) with the endpoint and status
   it returns today, read through the backend's own client, so Pascal can
   decide each one.

## Name the consumers (list them in the PR body)

Grep and list every reader of `upstream_unavailable`, `skipReasons`,
`consecutiveUpstreamUnavailableRuns`, `githubUpstream`, and the warning codes:
`operator-activity-feed.js`, `/admin/status`, the Hermes operator report and
probes, the monitor, `check-hosted-stack.sh`, `scripts/ops/`, and
`.github/workflows/`.

## Acceptance (each RED when its guard is removed)

- A PR read returning 404 on 3 consecutive runs, with another item reading
  completely, becomes `upstream_gone`; after 2 runs it is still
  `upstream_unavailable`.
- A 404 with **no** successful read in the run (and the auth probe failing)
  stays `upstream_unavailable`.
- 401, 403, 429, 500, 502 and a network error never become `upstream_gone`.
- With only gone items failing, `consecutiveUpstreamUnavailableRuns` resets
  to 0, `github_pr_review_read_failures` is absent, and `githubUpstream.ok`
  is true.
- One real unavailable item still raises the read-failure warning after
  3 runs (no regression).
- An `upstream_gone` session is never settled, rejected or passed to
  `verifySubmission` by the poller (counting mock).
- Public health contains the gone count and no session id, wallet or repo
  name.

## After merge (operator)

1. Deploy lands. Within one poller cycle, Claude checks `/health`:
   read-failure warning gone, counter at 0, and the gone count matches the
   PR body's list.
2. Pascal reviews each gone session (reject with reason, or pay if the work
   was merged before the repo vanished).
3. Watch 24 h: the read-failure counter stays at 0.
