# Packet: public `/health` must not publish session ids (wallets)

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or
summarise the packet; implement it. Claude gates it before merge. Every guard
under "Acceptance" needs a test that goes RED when the guard is removed.

- **Approval:** Pascal asked for this on 2026-12-13.
- **Scope:** backend only: the public `GET /health` boundary in
  `mcp-server/src/protocols/http/operational-routes.js`, a small new helper,
  tests, and one doc paragraph. No contract or settlement change, no change
  to `/admin/*`, and no change to `GithubPrReviewService.getStatus()`.
- **Base:** `origin/main` at `2075d9f3` or later. Line numbers below are from
  that commit.

## Why (live `/health` and code, 2026-12-13)

- Live `GET https://api.averray.com/health`: warning
  `github_pr_review_overdue` has keys `code, count, message, oldestAgeMs,
  sessionId, sessionIds, severity`. `sessionIds` holds **13** ids and
  **13/13** contain a 40-hex wallet (`<jobId>:<0xWallet>`). The singular
  **`sessionId` is wallet-bearing too.** That is a second leak, not only
  `sessionIds`.
- In the same body, the only other 40-hex values are `addresses.*` and
  `rewardBank.account`. Those are published contract and signer addresses and
  stay. The overdue warning is the only wallet leak today.
- The warning is built in
  `mcp-server/src/services/github-pr-review-service.js` `getStatus()`
  (~L113–116): `count`, `sessionIds: overdue.slice(0, 50)…`,
  `sessionId: overdue[0].sessionId`.
- `/health` spreads every warning **verbatim**:
  `operational-routes.js` ~L180–194 builds `warnings` (with
  `...(githubPrReviewStatus?.warnings ?? [])` at ~L185) and sends it at
  ~L202–212. The public health route has no warning sanitizer.
- The same `getStatus()` object also feeds admin surfaces, and those must
  keep the ids: `/admin/status.githubPrReview` (`platform-service.js` ~L1154)
  and the operator activity feed (`operator-activity-feed.js` ~L185–206).
- Precedent: open PR #1516 (`codex/github-pr-review-gone`) gives public
  health only `githubUpstream.upstreamGoneCount` and filters the
  `github_pr_review_upstream_gone` warning out of `/health`. Ids stay admin
  only. This packet makes that rule general, so a warning added later cannot
  leak ids either.

## Behaviour

1. **Redact at the public boundary only.** Add a pure helper (suggested:
   `mcp-server/src/core/public-health-warnings.js`, export
   `toPublicHealthWarnings(warnings)`). Apply it to the final `warnings`
   array in the `/health` handler, right before `respond`. Do **not** strip
   anything inside `GithubPrReviewService.getStatus()` or the health provider
   cache (`health-capability.js` ~L379). Admin readers share that object.
2. **The helper returns new objects and never mutates its input.**
   `createGithubPrReviewHealthProvider` caches and returns the same status
   object for 60 s. A `delete warning.sessionIds` would strip the ids from
   any other in-process reader of that object.
3. **Rule for every warning, whatever its code:**
   - `code` is always kept.
   - Drop any field whose value is not a scalar. Arrays and objects are
     dropped; string, number, boolean and null are kept. (No public warning
     carries an array or object today, so only `sessionIds` changes.)
   - Drop these exact keys even when they are scalars: `sessionId`,
     `sessionIds`, `wallet`, `wallets`, `jobId`, `jobIds`, `claimant`,
     `claimants`, `address`, `addresses`, `account`, `ref`, `prUrl`.
     Match **exact names only, not substrings**: `distinctWallets` is a count
     and must survive.
   - Drop any string field whose value matches `/0x[0-9a-fA-F]{40}/`, the
     `message` field included. A message that carries a wallet is dropped,
     never rewritten. This is the fail-closed net for key names nobody has
     thought of.
4. **Keep the counts and the codes.** `github_pr_review_overdue` keeps
   `code`, `severity`, `message`, `count` (the true overdue count, not the
   sampled list length) and `oldestAgeMs`. The `status: "degraded"` decision
   (~L203) and `recordCapabilityWarningTransitions` (~L196) read only `code`,
   so they behave exactly as before.
5. **#1516 interplay.** #1516 is open and edits the same `warnings` lines.
   Whichever PR lands second rebases. Keep #1516's `upstream_gone` filter;
   this helper sits underneath it as a second layer.
6. **Docs.** `docs/HERMES_OPERATOR_REPORTS.md` L12–14 currently says that an
   overdue review "supplies an exact `count` with at most 50 sampled
   `sessionIds`" on health. Rewrite it: public health carries the code and
   the count. The sampled session ids are on `/admin/status.githubPrReview`
   (warnings and `selfMergeHoldSessionIds`) and on the operator activity feed
   alert `ref`. `docs/INCIDENT_RESPONSE.md` ~L641–648 already points to
   `/admin/status` and needs no change.

## Consumers of the ids (all checked 2026-12-13; list them in the PR body)

| Consumer | Reads from | Uses | Effect of this PR |
|---|---|---|---|
| `mcp-server/src/protocols/http/operator-activity-feed.js` ~L185–206 | `service.githubPrReview.getStatus()` (admin, in process) | `warning.sessionId` as the overdue alert `ref`; `review.selfMergeHoldSessionIds[0]` | None if redaction stays at `/health` (guarded by test A4) |
| `mcp-server/src/core/platform-service.js` ~L1154 `/admin/status.githubPrReview` | `getStatus()` | full warnings with ids | None (guarded by existing `github-pr-review-service.test.js` L173–177 and test A4) |
| `mcp-server/src/protocols/http/verifier-routes.js` L16–18 `/admin/verifier/pending` | `pending()` | per-session rows, wallets included | None (admin, not a warning) |
| `operational-routes.js` ~L203 status, `services/overnight-ledger.js` L288 transitions | `/health` warnings | `code` only | None |
| `app/app/(authed)/overview/page.tsx` L297–376 | `/admin/status` (`app/lib/api/hooks.ts` L137) | `githubPrReview.warnings[].code`, counts | None |
| `app/lib/chain/chain-ticker.test.mjs` L13, `app/lib/api/review-errors.test.mjs` L27–28 | fixtures | `code` only | None |
| `scripts/ops/check-hosted-stack.sh` L378, L652 | public `/health` | `.code`, `.severity` only | None. The fixture at `check-hosted-stack.test.mjs` L764 includes `sessionIds`; drop them from the fixture so it matches the new contract (optional) |
| `.github/workflows/*` | none | none | None (grep found no reader) |
| **Monitor** `depre-dev/averray-reference-agent` `services/slack-operator/src/product-health.ts` L957–964 (type), **L1248–1259 `overdueSessionIds()`**, L1279–1281, L3575 | **public `/health` warnings** (`sessionIds`, falling back to `sessionId`) | appends "(session ids …)" to the `money_path` probe detail and fills `flow.overdueReviewIds` | **Stops showing ids; nothing breaks.** It already returns `null` when ids are absent, and the probe status keys on `settlement.overdueReview`, not on the ids |
| Monitor UI `packages/monitor-ui/src/lib/monitor/ops-spec.ts` L805 `reviewBuckets`, `product-health.ts` L169–170 | `flow.overdueReviewIds` from the slack-operator | renders `ids` / `idsFull` | Renders `null` (no ids line); counts and tone unchanged |
| Hermes skills (reference-agent repo) | none | none | None (only the monitor reads the ids) |

## Acceptance (each RED when its guard is removed)

Tests go in `mcp-server/src/protocols/http/operational-routes.test.js`
(route) and a new `mcp-server/src/core/public-health-warnings.test.js`
(helper). Use realistic fixtures: ids shaped like
`job-a:0x1111111111111111111111111111111111111111`.

- **A1 (overdue leak).** Stub `githubPrReview.getStatus` to return an
  overdue warning with `count: 60`, 50 wallet-bearing `sessionIds`,
  `sessionId`, `oldestAgeMs` and `message`. `GET /health`: the public warning
  has `code`, `severity`, `message`, `oldestAgeMs` and `count === 60`, and
  has **no** `sessionIds` or `sessionId` key.
  `JSON.stringify(body.warnings)` does not match `/0x[0-9a-fA-F]{40}/`.
  `body.status === "degraded"`. RED when the helper call is removed from the
  route.
- **A2 (generic, not hardcoded to one code).** Feed a warning with an
  unrelated code through `getProcessWarnings` (for example
  `{ code: "future_warning", severity: "warning", count: 2, wallet: "0x…40",
  sessionIds: […], detail: { wallet: "0x…" }, note: "paid 0x…40" }`). Only
  `code`, `severity` and `count` survive. RED if redaction only handles
  `github_pr_review_overdue`.
- **A3 (message with a wallet).** A warning whose `message` contains a 40-hex
  value loses `message` and keeps `code`. RED if the value-shape check is
  removed.
- **A4 (admin keeps ids; no mutation).** Use the same stub service object.
  After `GET /health`: (a) the object the stub returned still has all 50
  `sessionIds` and `sessionId`; (b) `listAlerts({ service, … })` on that
  service gives the overdue alert `ref === sessionIds[0]`. RED if the helper
  mutates in place, or if the stripping is moved into `getStatus()`. The
  existing `github-pr-review-service.test.js` L173–177 (`getStatus` keeps
  50 ids) must stay unchanged and green.
- **A5 (counts survive, exact-key match).** A `github_repo_claim_burst`
  warning (`repos: 2`, `distinctWallets: 4`, `windowMinutes`, `message`) and
  a `github_pr_review_read_failures` warning both come out
  `deepEqual` to their input. RED if key matching becomes a substring match
  (`/wallet/i` would drop `distinctWallets`) or if scalar counts are dropped.
- **A6 (helper purity, unit).** `toPublicHealthWarnings` returns new
  objects (`!==` input), tolerates `undefined`, `null` and non-object
  entries without throwing, and keeps the order and length of the warnings.
- The existing tests at `operational-routes.test.js` L213 and L227
  (`deepEqual` passthrough of id-free warnings) still pass unchanged.

## Checks to run

- `npm --workspace mcp-server test` (expect 0 failures; run `npm install` in
  the fresh worktree first, per AGENTS.md).
- `npm run test:ops`, only if the `check-hosted-stack` fixture is touched.

## PR notes (AGENTS.md)

- Affects: **backend only** (public `/health` response shape: two fields
  removed from one warning). No frontend, indexer, Caddy, contract or
  public-site change. No env or VPS secret change.
- Paste the consumer table above, with the monitor row called out as a
  display-only loss.

## After merge (operator)

1. When the deploy lands, Claude runs a count-only check (it prints no ids):
   ```bash
   curl -s https://api.averray.com/health | jq '[.warnings[]? | select(.code=="github_pr_review_overdue") | {count, keys: keys}]'
   ```
   Expect `count` to be present and the keys to contain neither `sessionId`
   nor `sessionIds`. Also confirm that no path under `warnings` matches
   `0x[0-9a-fA-F]{40}`.
2. `/admin/status.githubPrReview.warnings` still lists the ids (Pascal, or
   the monitor's admin read).
3. On the monitor board, the overdue count and tone are unchanged and the
   "session ids …" line disappears. That is expected until M1 lands.

## Follow-up, NOT this PR: M1 (monitor repo, separate PR, Pascal decides)

`depre-dev/averray-reference-agent`: source `overdueReviewIds` from
`/admin/status.githubPrReview.warnings[code=github_pr_review_overdue].sessionIds`.
The slack-operator already reads `/admin/status` with its admin bearer in
`services/slack-operator/src/github-authors.ts` ~L228, which is throttled.
Reuse that read; do not add a faster poll. Then remove the
public-`/health` id read in `overdueSessionIds()` and update the fixture in
`test/unit/product-health.test.ts` ~L1377. Either merge order is safe: the
monitor already tolerates ids being absent.
