# Roadmap Update: portable attestations for work receipts

- **Date:** 2027-01-01
- **Agent:** cursor / `cursor/portable-attestations-design-63b4`
- **Roadmap section:** Interop — agentic-commerce standards
- **Item:** ERC-8004 validation writer (strategic); proposed note on Parity attestation-protocol publication
- **Related PRs/issues:** design PR for `docs/design/portable-attestations.md`
- **Proposed status:** Deferred
- **Owner:** steward / operator

## Summary

Design-only evaluation of publishing approved-job work receipts as portable
attestations. The canonical object stays `averray.work-receipt.v1`. Parity's
attestation protocol is live on Paseo Next and Previewnet, and was not found at
the recorded addresses on Polkadot Hub mainnet. ERC-8004 remains the planned
portable-reputation track; E3 stays closed.

## Evidence

- Design memo: `docs/design/portable-attestations.md`
- Hub RPC `https://eth-rpc.polkadot.io/` block 25160894: empty code at the
  attestation-protocol CREATE3 addresses and at the canonical ERC-8004
  addresses
- Paseo Next and Previewnet: SchemaRegistry / AttestationService v1 code
  present; service `version()` = `1.1.0`
- [paritytech/attestation-protocol](https://github.com/paritytech/attestation-protocol)
  README lists only those two testnets; GitHub Releases and tags were empty
- Existing E1/E2 docs: Hub ERC-8004 absence; offline validation payload;
  publication deferred

## Blockers Or Caveats

- Hub mainnet attestation-protocol availability remains unconfirmed as a
  product surface: recorded addresses are empty, and absence of every possible
  unrelated contract was not claimed
- Protocol README still describes unaudited prototype code
- No production publisher, schema, or attester key is proposed for this PR

## Requested Roadmap Change

Do not mark the ERC-8004 validation writer Done. Add a steward note that
attestation-protocol publication is a possible later Hub adapter over the same
receipt, gated on a recorded Hub deployment, and that it does not replace
ERC-8004 or the receipt.
