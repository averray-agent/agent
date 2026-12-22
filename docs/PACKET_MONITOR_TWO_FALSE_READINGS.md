# Packet: two monitor checks report the wrong state (receipt signature, money path)

**DIRECTIVE (implementer: Codex):** build this in
**`depre-dev/averray-reference-agent`** (the monitor repo, not the platform)
as **one PR** from a fresh worktree off `origin/main`. Do not review or
summarise the packet; implement it. Claude gates it before merge. Each guard
under "Acceptance" needs a test that goes RED when the guard is removed.

- **Approval:** Pascal asked for the leftovers to be worked on 2026-12-22.
- **Scope:** `packages/schemas/src/ops-verdict.ts`,
  `services/slack-operator/src/product-health.ts`,
  `services/slack-operator/src/receipt-signature-probe.ts`, tests.

## Problem 1: a degraded money path is painted grey as "awaiting data"

- Observed 2026-12-14/15: the board showed `money_path` as "awaiting data"
  while `/health` served every count and one review was overdue.
- `isAwaitingProbe` greys any `degraded` probe whose **prose** matches
  `AWAITING_RE = /awaiting|not expose|.../i`. `servedReviewBuckets` puts the
  counter name `awaitingHumanReview` into the detail, so **every** degraded
  money path reading matches. It is then dropped from the headline and from
  incidents. Stuck jobs and failed settlements below the red threshold are
  hidden the same way.

**Fix:**
1. `isAwaitingProbe` returns false when `probe.reading === "observed"`.
   `VerdictReading` already has that value; an absent `reading` keeps today's
   behaviour.
2. `deriveMoneyPathProbe` sets `reading: "observed"` on every branch that
   read the served settlement counts. It does **not** set it when `/health`
   was unreadable, when `settlement` is absent, when a review bucket is
   missing, or when the counts are stale.
3. Check that `reading` survives every hop to the board, digest, incidents
   and Hermes voice, and list those hops in the PR body.

Do not fix this by rewording the detail or by narrowing the regex alone. The
file's own comment records that this already failed once.

## Problem 2: every rejected job turns "receipt signature" degraded

- The probe takes the two newest run receipts and fetches
  `/badges/<sessionId>` for each. The platform issues a badge only for an
  approved outcome. A rejected session returns 404 `not_ready` by design.
- Observed 2026-12-15: the probe ran against production with 5 documents
  verified, 0 signature failures, and still `degraded` on one rejected
  session's 404.

**Fix:** decide from the **listed document's** own `verdict.outcome`:
- `approved` → unchanged: the badge must exist and verify; a 404 stays
  "could not check".
- `rejected` → verify the listed receipt and `/receipts/<id>` if there is an
  id, and do not request the badge.
- any other or missing outcome → treat like `approved` (strict).

Keep sampling two sessions. If fewer than one document was verified, the
probe must not be `ok`. Never treat a 404 as success.

## Acceptance (each RED when its guard is removed)

- Degraded money path with `overdueReview 1` and `awaitingHumanReview 3` →
  not awaiting, counted as degraded, present in the verdict and in incidents.
- `stuck 1` with the same detail shape → the same.
- `/health` without `settlement`, stale counts, or a missing bucket → still
  greyed or degraded exactly as today.
- `external_funnel` reporting `ok` with "1 awaiting review" stays green.
- `reading: "unknown"` behaviour unchanged.
- Newest receipts are two rejections that verify → probe `ok`, zero badge
  requests for them.
- A rejected receipt with a broken signature → `red`.
- An approved session whose badge returns 404 → `degraded`.
- An approved badge with a broken signature → `red`.
- A row with no outcome whose badge returns 404 → `degraded`.
- Nothing verifiable → not `ok`.

## After merge

Deploy only through `ops/deploy-monitor.sh`. Claude then compares the board
with `/health`.
