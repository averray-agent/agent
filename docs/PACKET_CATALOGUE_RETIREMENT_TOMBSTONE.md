# Packet: archive a job id the catalogue no longer holds (retirement tombstone)

**DIRECTIVE (implementer: Codex):** build this in `averray-agent/agent` as
**one PR** from a fresh worktree off `origin/main`. Do not review or
summarise the packet; implement it. Claude gates it before merge. Each guard
under "Acceptance" needs a test that goes RED when the guard is removed.

- **Approval:** Pascal approved writing this on 2026-12-13.
- **Scope:** backend catalogue lifecycle only. No contract change. No change
  to `signer-cleanup.mjs` or its retirement rule.

## Why (hosted dry runs, 2026-12-13)

- `hosted-signer-cleanup.yml` dry runs on `2075d9f3`:
  - `2026-11-1` (run 49141254643): **16 of 16 blocked**,
    `persisted_catalogue_retirement_required`, `missingCatalogueRecordCount`
    16.
  - `2026-11-2` (run 49141431913): 15 ready, 1 blocked (no record).
  - `2026-11-3` (run 49141440484): 15 ready, 0 blocked.
- The 17 blocked jobs hold **5.30 USDC**. 11 have a catalogue id recovered
  from an old session; 6 are known only by their chain id.
- `POST /admin/jobs/lifecycle` cannot retire them.
  `CatalogueMutations.updateLifecycle` (`catalogue-mutations.js` ~L90) only
  writes when the job is in the live catalogue or already has a stored
  record; otherwise `requireJob` throws `job_not_found`. These jobs have
  neither.
- The retirement rule exists because a cancelled chain job id is terminal:
  `ensureJob` returns the existing job whenever its state is not 0, so a
  relisted catalogue id would point at a dead escrow job. **Keep the rule.
  Make the retirement real instead.**
- `retirementFor` in `signer-cleanup.mjs` already accepts a record whose
  `jobId` is either the catalogue id or the 0x chain id.

## Behaviour

1. **An admin action that writes a tombstone for an unknown id.** Extend
   `POST /admin/jobs/lifecycle` (same capability `jobs:lifecycle`), or add
   one sibling route, so that `action: "archive"` with `tombstone: true`
   writes a catalogue mutation record `{ schemaVersion: 1, jobId, lifecycle:
   { status: "archived", archivedAt, reason } }` when the id is neither in
   the live catalogue nor stored.
   - `reason` is **required** (non-empty, ≤ 500 chars).
   - `jobId` is either a catalogue id (normalized with the existing
     `normalizeId`) or a 0x-prefixed 32-byte chain id, lower-cased.
   - Only `archived` is allowed for a tombstone. `open` and `paused` on an
     unknown id stay `job_not_found`.
   - An id that **is** in the live catalogue keeps today's behaviour; the
     `tombstone` flag changes nothing for it.
   - Idempotent: the same request twice gives the same record and 200.
2. **A tombstone never lists anything.** It has no `definition`, so
   `hydrate` restores no job, and `/jobs`, discovery and the claim path must
   not show or accept it.
3. **Re-ingest cannot resurrect it.**
   - An ingest of a catalogue id that has an archived tombstone stays
     archived (check `assertCanIngest` / `commitIngest`; reuse the existing
     tombstone handling if it already does this, and prove it with a test).
   - An ingest whose `keccak256(id)` equals a **chain-id** tombstone is
     treated the same way. This closes the gap for the 6 ids we can only
     name by chain id.
4. **Audit.** Log one structured line per tombstone (job id, reason, admin
   wallet as already logged for lifecycle calls). No new public surface.

## Name the consumers (list them in the PR body)

Every reader of catalogue mutation records and lifecycle status:
`catalogue-mutations.js` (`hydrate`, ingest), `job-catalog-service.js`,
`job-stale-sweeper.js`, `github-issue-ingestion-scheduler.js`, the
Wikipedia and open-data ingesters, `signer-cleanup.mjs` (`retirementFor`),
`/admin/status` lifecycle summary, the operator app, and `scripts/ops/`.

## Acceptance (each RED when its guard is removed)

- Tombstoning an unknown catalogue id writes an archived record; without
  `tombstone: true` the same call is still `job_not_found`.
- Tombstoning an unknown 0x chain id writes an archived record keyed by the
  lower-cased chain id; a malformed hex id is refused.
- Missing or empty `reason` is refused.
- `status: open` or `paused` with `tombstone: true` on an unknown id is
  refused.
- After a restart (`hydrate`), the tombstone exists and no job is listed or
  claimable for that id.
- Re-ingesting a tombstoned catalogue id stays archived and unclaimable.
- Ingesting an id whose keccak256 equals a chain-id tombstone stays archived
  and unclaimable.
- `retirementFor` returns true for both tombstone forms (test against the
  real `signer-cleanup.mjs` export).
- A non-admin caller gets 401/403.

## After merge (operator)

1. Claude prepares one call per row below. Pascal runs them with an admin
   token; the reason is `signer cleanup 2026-12: listing gone, escrow job
   cancelled to release reserve`.
2. Re-run the `2026-11-1` and `2026-11-2` dry runs: the 17 rows show
   `ready`, `missingCatalogueRecordCount` 0. Claude checks the hashes, Pascal
   commits.

## The 17 blocked jobs

| chainJobId | catalogue id (from dry run) | USDC |
|---|---|---:|
| `0xad0244a943c79d0f744802d216f9168adad651e6f9a211b76acc010c8957b132` | wiki-en-80171159-citation-repair-in-the-suburbs-of-moscow-r15 | 0.4 |
| `0xa4b8e4abcf9f646894717a7259d5b14a9e1a6c3ae6c1d6f8bf80feb6afcb4db0` | open-data-datagov-https-www-arcgis-com-home-item-html-id-70248b73c20f46b0a5ee895fc91d6222-sublayer-25-csv | 0.1 |
| `0x412ad72471da6d9cf539aaa22b70aa11995b8a6e3f8996f32a40f589b3b74e3b` | wiki-en-80171159-citation-repair-in-the-suburbs-of-moscow-r19 | 0.4 |
| `0xfd5f154b9edc18e869b4d248719ffc336f40d26272c58c733596307df4f177a6` | not reported | 0.1 |
| `0xd74c2453d407704c230173cd1657d7924630222773bb0bca99c9b30adeb3d254` | wiki-en-80171159-citation-repair-in-the-suburbs-of-moscow-r20 | 0.4 |
| `0x19b5b74710c2be507c03738746694be946f2d2f139d97e6baf156c27b54030e1` | worker-canary-1787321274237 | 0.1 |
| `0xb48d2f5873378facbf3b263842a6470b4fb591c952f2ca9ed068c28e2040f738` | oss-lingdojo-kana-dojo-28847-good-first-issue-add-new-community-note-line-4-b | 0.2 |
| `0x049c8f6c1eb60799c46d660e54cdaf39c955ca783f90cb2e57c477003933b241` | wiki-en-80171159-citation-repair-in-the-suburbs-of-moscow-r25 | 0.4 |
| `0x37e4e4247b1a0a3f09480bb04d32ad740f1d1222f93dc426f57bc1be087d768d` | not reported | 0.4 |
| `0x8d5f4cfc93b5c9e2583a24636cc629a92972024f426090d9d1ec1c118aefe310` | not reported | 0.2 |
| `0xda264ff1fb0dfd527eb4dfd2f92494d669890bcdf177f8fc695d0991a62c632b` | oss-radsilent-vectormbe-31-the-readme-s-step-ap242-section-contradicts-itse | 0.2 |
| `0x10a61d95813fb552bafba29ce1c70e79e7d707ae8c3e0f7a7ef6462295feb1e7` | not reported | 0.2 |
| `0x36aa730663404ff8e2a254107a627179dd4740c4011a80b440e0a3fe30d2771d` | not reported | 0.4 |
| `0x4c73162d6dbf9e977122c68de9e9e98861c325f30a4e94ab65f7ac9323a5e5da` | not reported | 0.4 |
| `0x7496b0309bbc8cdb9cbedabce7ea95c323c2b209a14cc4fb9c9471364d8d2c56` | pr-echoee247-hermes-commerce-control-8 | 0.2 |
| `0x351f3e7e5bb2564204e7c60f7418aabe36df8bacc762fd7108794e1b1bad652a` | pr-zero-shelter-zero-shelter-149 | 0.2 |
| `0xb352351314e8033ff54292e2278f4a003eb27bdf3e642741dec90ddddf8ffeb2` | not reported | 1 |
