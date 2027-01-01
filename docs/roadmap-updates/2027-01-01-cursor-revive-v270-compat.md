# Roadmap Update: Hub runtime v2.7.0 revive compatibility review

- **Date:** 2027-01-01
- **Agent:** cursor / `cursor/revive-v270-compat-be25`
- **Roadmap section:** Blockchain/Mainnet
- **Item:** Hub runtime v2.7.0 compatibility (EIP-7702, EIP-150 63/64, balance-change logs)
- **Related PRs/issues:** this branch
- **Proposed status:** In progress
- **Owner:** steward, after review

## Summary

Reviewed Averray contracts and wallet/gas JS against Hub runtime v2.7.0. Live Asset Hub is already `specVersion` 2008000. User-wallet paths do not treat "has code" as "not a wallet". DepositPoolV22 source now rejects an EIP-7702 designator as a venue adapter. Differential tests against Averray contracts did not complete.

## Evidence

- `docs/compat/revive-v2.7.0.md`
- Read-only Hub RPC: chain id 420420419, live pool identified as DepositPoolV22, withdraw receipt `0xf668d90a7e06032ff9f446c591c40726786ad4995772ba921a921c68ae5ff4b5` includes extra asset `Transfer` logs
- `forge test`: 326 passed

## Blockers Or Caveats

- Source fix is not deployed.
- revive-differential-tests ran a sample fixture and failed on trace decode against the newest public revive-dev-node/eth-rpc binaries (December 2025). Averray contracts were not submitted to that runner.
- No mainnet transaction was sent.

## Requested Roadmap Change

Add a note under Blockchain/Mainnet that the v2.7.0 compatibility review is in this PR, with the live adapter-check deploy still outstanding. Do not mark Done or Proofed.
