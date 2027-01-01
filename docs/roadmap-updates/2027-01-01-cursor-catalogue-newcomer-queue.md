# Roadmap Update: Fair catalogue newcomer claim queue

- **Date:** 2027-01-01
- **Agent:** cursor/newcomer-fair-queue-6c60
- **Roadmap section:** Catalogue worker access
- **Item:** Fair queue for newcomers refused by the rolling 2 USDC / 24h allowance
- **Related PRs/issues:** Depends on draft PR #1534 for local/UTC retry copy
- **Proposed status:** In progress
- **Owner:** next reviewer / operator

## Summary

Newcomers refused with `catalogue_newcomer_budget_exhausted` can keep a first-come, first-served place in a global queue. When rolling newcomer capacity can cover the head entry, that wallet gets a short exclusive hold. The 2 USDC / 24h newcomer total is unchanged. The feature flag defaults off.

## Evidence

- Implementation branch `cursor/newcomer-fair-queue-6c60`
- Unit coverage for FCFS order, hold grant, exclusivity, expiry, one entry per wallet, TTL, job-close cleanup, budget conservation, and hold-boundary races

## Blockers Or Caveats

- Draft only. Do not merge or deploy from this note.
- Hosted proof is out of scope until the flag is enabled after review.

## Requested Roadmap Change

Keep the item in progress until CI, review, and an operator decision on enabling `WORKER_CATALOGUE_NEWCOMER_QUEUE_ENABLED`.
