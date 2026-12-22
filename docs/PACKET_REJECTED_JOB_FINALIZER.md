# Packet: close rejected jobs automatically once their dispute window has ended

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`, backend only. Do not
review or summarise the packet; implement it. Claude gates it before merge.
Each guard under "Acceptance" needs a test that goes RED when the guard is
removed.

- **Approval:** Pascal asked for the leftovers to be worked on 2026-12-22.
- **Scope:** one guarded scheduler that calls the existing permissionless
  `EscrowCore.finalizeRejectedJob(bytes32)`. No contract change, no verdict
  change, no new authority. **Ships in dry-run.**

## Why (chain reads, 2026-12-22)

- After a rejection the job stays `Rejected` until someone calls
  `finalizeRejectedJob`. Nothing in the backend does. The poster's reserve
  stays locked until then.
- All 21 v3 rejections that ever closed were closed by hand: 11 on
  2026-10-11 by the backend signer (hosted cleanup), 10 on 2026-11-04 from an
  operator wallet. Delay after rejection: 7 to 49 days.
- 19 jobs rejected on 2026-12-14 are past the 7-day window and still
  `Rejected`. They hold **19.00 USDC** of the reward bank. A read-only
  simulation of `finalizeRejectedJob` succeeds for all 19. Measured cost of
  one call: about 0.004 DOT.

## Behaviour

1. **Service** `rejected-job-finalizer.js` on `GuardedSchedulerLoop`, wired in
   `bootstrap.js` next to `JobStaleSweeperService`, same config style:
   `REJECTED_JOB_FINALIZER_ENABLED` (default false), `_DRY_RUN` (default
   **true**), `_INTERVAL_MS` (default 3600000), `_MAX_JOBS_PER_RUN`
   (default 5), `_GRACE_SECONDS` (default 3600).
2. **Candidates** come from stored sessions with status `rejected`, paged with
   no recent-window cutoff. The store only nominates. **The chain decides.**
3. **Eligibility, read fresh from chain for each job right before acting.**
   All must hold, otherwise skip with a fixed reason code:
   - the job lives on the **current** EscrowCore (v3), not a legacy escrow;
   - state is exactly `Rejected`; `Disputed`, `Closed` and all others skip;
   - `poster` equals our own signer (the reward bank). Jobs posted by others
     are out of scope and are only counted;
   - `rejectedAt > 0` and the latest **block** timestamp is greater than
     `rejectedAt + DISPUTE_WINDOW + grace`, with `DISPUTE_WINDOW` read from
     the contract, never hard-coded and never compared to the local clock;
   - the policy is not paused; an unreadable value skips;
   - a static call of `finalizeRejectedJob` succeeds.
4. **Act:** one new gateway method `finalizeRejectedJob(jobId)` using the same
   signer lane and `waitForTransaction` path as `handleClaimTimeout`. One job
   at a time. After the receipt, re-read the job and require `Closed`.
5. **Race-safe:** the call is permissionless. If someone else closed the job
   first, record `already_closed`, not an error.
6. **Dry run** performs every read and the static call, and sends nothing.
7. **Status** in `/admin/status`: enabled, dryRun, last run, counts by reason
   code, eligible count and eligible USDC. Public `/health` gets nothing new.
8. **Log** one line per closed job: job id, tx hash, reward returned, stake
   and fee slashed. The contract slashes the bond of a bonded claim and
   lowers the worker's reputation on finalize; that is existing contract
   behaviour. State it in the PR body.
9. **Env:** add the variables to `deploy/backend.env.template` with
   `ENABLED=true`, `DRY_RUN=true`, then regenerate
   `deploy/backend.mainnet.env.template` with
   `scripts/ops/render-mainnet-backend-env.mjs`. Never edit it by hand.

## Name the consumers (list them in the PR body)

`event-listener.js` (`JobClosed`), session status transitions on close,
settlement counts in `health-capability.js` (a finalize must **not** count as
a new settlement or a paid one), the indexer, the monitor's payout and bank
feeds, `signer-cleanup.mjs`, `rescue-open-job.mjs`, and anything else that
shares the signer nonce.

## Acceptance (each RED when its guard is removed)

- Window not over, or over by less than the grace → zero transactions.
- Local clock ahead of chain time → still zero transactions.
- `Disputed`, `Submitted`, `Closed` → zero transactions.
- Poster is not our signer → zero transactions, counted.
- Legacy escrow job → zero transactions.
- Policy paused or unreadable → zero transactions for the whole run.
- Static call reverts → zero transactions for that job, the run continues.
- Dry run → zero transactions with an eligible job present.
- Cap: 7 eligible jobs, max 5 → exactly 5 sent.
- Receipt succeeded but state is not `Closed` → recorded as an error.
- `already_closed` race → no error, no retry.
- After finalizing, `settled24h` and `paidSettled24h` are unchanged.

## After merge (operator)

1. Claude reads the dry-run status. Expected: 19 eligible, 19.00 USDC, unless
   they were closed by hand first.
2. A one-line PR sets `DRY_RUN=false`. Pascal approves it.
3. Claude verifies on chain: jobs `Closed`, bank available up and reserved
   down by the same amount.
