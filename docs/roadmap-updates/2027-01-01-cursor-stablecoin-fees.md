# Roadmap Update: Hub stablecoin fees and optional dotUSD payout

- **Date:** 2027-01-01
- **Agent:** cursor / `cursor/stablecoin-fees-spike-f1fa`
- **Roadmap section:** Bank lane / worker withdrawal friction
- **Item:** Proposed note: first withdrawal without DOT via Hub asset-fee payment
- **Related PRs/issues:** this spike PR
- **Proposed status:** Deferred
- **Owner:** product / operator

## Summary

Hub can charge Substrate extrinsic fees in USDC, USDt, or dotUSD when a DOT
pool exists, but Ethereum `eth_sendRawTransaction` withdrawals still pay DOT.
A `Revive.call` fee-asset path does not make the first AAC withdrawal
DOT-free on runtime 2008000 because `withdraw` still charged a native storage
deposit. dotUSD remains live and unapproved. USDC stays primary.

## Evidence

- Design memo: `docs/spikes/stablecoin-fees.md`
- Live runtime `statemint` specVersion 2008000
- v2.8.0 `EthExtraImpl` sets `ChargeAssetTxPayment::from(tip, None)`
- Read-only ReviveApi dry-run of `AgentAccountCore.withdraw` charged 0.00528 DOT storage
- TreasuryPolicy `approvedAssets(dotUSD)=false` at block 25160896

## Blockers Or Caveats

- Current app wallets sign Ethereum transactions only.
- Storage deposits still fall back to DOT without PGAS.
- RFC-0171 asset-based storage deposits are not live.
- No wallet matrix was executed in this spike.

## Requested Roadmap Change

Add a deferred note, without changing live payout or grant behavior: do not
treat Hub USDT fee payment as a drop-in replacement for the first-withdrawal
DOT grant. Revisit only after a Substrate signing path and a DOT-free storage
deposit path exist. Keep USDC as the payout asset; treat dotUSD as optional
and unapproved.
