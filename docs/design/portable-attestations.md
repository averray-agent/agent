# Portable attestations for approved-job receipts

**Status:** design only. No production code, publisher, key, schema registration,
or transaction is authorized by this document.
**Observed:** 2027-01-01, starting 15:44Z. Repository base `16041121` (`origin/main`).
**Scope:** evaluate publishing Averray approved-job results — the existing signed
work receipts — as portable attestations through Parity's attestation protocol,
and compare that path with the planned ERC-8004 work.

This memo does not publish anything. It does not register an Averray schema, fund
an attester, or treat a receipt as portable reputation.

## Truth boundary

Every factual claim below is marked **Verified** (with a link a reader can
re-open) or **Unverified**. A missing Polkadot docs MCP in this environment is
itself recorded: chain reads used public Ethereum JSON-RPC and public HTTP, not
that MCP. An RPC error would have been treated as unavailable, not as absence.

Search-engine snippets of the attestation-protocol README still showed older
`0.1.0` addresses. Those snippets are stale. The live README and deployment
records on `main` are the source used here.

## Recommendation

Keep `averray.work-receipt.v1` as the canonical approved-job result. Do not
publish those receipts through Parity's attestation protocol on Polkadot Hub
mainnet now.

The protocol is a plausible later **publication adapter** for Hub-native
consumers, after the prerequisites in [Prerequisites](#prerequisites). It is not
a substitute for the receipt, and it is not a substitute for the already-planned
ERC-8004 path.

ERC-8004 remains the planned portable identity / reputation / validation track.
Its registries were re-observed on Base and remain absent at the canonical
addresses on Hub. The offline validation-payload builder already exists. The
on-chain writer (E3) stays closed.

Both publication paths can coexist later as adapters over one receipt. Neither
adapter should rewrite the stored v1 receipt, and neither should be treated as
imported trust.

## What an approved-job result is today

**Verified.** The portable record for one claimed and submitted run is
`averray.work-receipt.v1`. `GET /receipts/:receiptId` serves an
`averray.receipt-envelope.v1` wrapper: `document` is the signed receipt;
`unsignedPresentation` is display-only and is never an attestation.
([work-receipt-v1.md](../schemas/work-receipt-v1.md),
[receipt-envelope-v1.json](../schemas/receipt-envelope-v1.json),
[work-receipt-v1.json](../schemas/work-receipt-v1.json))

**Verified.** `receiptId` is SHA-256 over canonical JSON after removing root
`receiptId`, `canonicalUrl`, `signers`, and `signature`. The detached ES256
signature covers the complete unsigned document, including those self-references
and signer attestations. Verification uses key `badge-1` from
`/.well-known/badge-receipt-jwks.json`.
([work-receipt-v1.md](../schemas/work-receipt-v1.md#content-address-and-signature),
[badge-receipt-signing.js](../../mcp-server/src/core/badge-receipt-signing.js))

**Verified.** A live approved receipt was re-read on 2027-01-01 from
[the passtas receipt](https://api.averray.com/receipts/0x91290e62a98c6d6c006a82a87893787e7cc681c55d1bd5bcc6e854864d448e7b).
It is `receiptType: work_outcome`, `verdict.outcome: approved`,
`settlement.settlementTx` present, `intent.specSource: chain_unavailable_fail_open`.
The same envelope is pinned in
[`passtas-work-receipt-2026-10-08.json`](../../mcp-server/src/core/fixtures/passtas-work-receipt-2026-10-08.json).

**Verified.** The live JWKS publishes one P-256 / ES256 key, `kid: badge-1`.
([badge-receipt-jwks.json](https://api.averray.com/.well-known/badge-receipt-jwks.json))

**Verified.** The stored v1 field set was frozen on 2026-08-24, with ratified
additive exceptions for `chainBinding` and the off-chain `review` amendment.
Future consumer conveniences are serve-time decorations or a new
`schemaVersion`.
([work-receipt-v1.md](../schemas/work-receipt-v1.md#version-freeze))

**Verified.** The receipt "makes no claim about work outside that run and does
not itself award reputation."
([work-receipt-v1.md](../schemas/work-receipt-v1.md))

**Verified.** An approved work receipt requires complete settlement evidence;
`buildWorkReceipt` throws on approved-without-settlement.
([MEMO_ESCROW_RECEIPT_BINDING.md](../MEMO_ESCROW_RECEIPT_BINDING.md))

## Parity attestation protocol — what was confirmed

### Repository, license, and maturity

**Verified.** The public repository is
[paritytech/attestation-protocol](https://github.com/paritytech/attestation-protocol).
It describes a permissionless protocol for creating, revoking, and verifying
attestations: register a schema, then issue attestations against it.
Created 2026-06-03; last push 2026-09-21; default branch `main`; MIT license.
([GitHub repository API](https://api.github.com/repos/paritytech/attestation-protocol),
[README.md](https://github.com/paritytech/attestation-protocol/blob/main/README.md))

**Verified.** The README carries a prototype / proof-of-concept warning and
states that the code has not been independently audited.
([README.md](https://github.com/paritytech/attestation-protocol/blob/main/README.md))

**Verified.** GitHub Releases for that repository returned an empty list, and
the tags list was also empty, on 2027-01-01.
([releases](https://github.com/paritytech/attestation-protocol/releases),
[tags](https://github.com/paritytech/attestation-protocol/tags))

**Verified.** Head commit on `main` at observation time was
[`4d6d1fbcbc83fd5b88bb4df2cef8fd9feed5d8fa`](https://github.com/paritytech/attestation-protocol/commit/4d6d1fbcbc83fd5b88bb4df2cef8fd9feed5d8fa)
("Deploy through the CREATE3 factory (#5)", 2026-09-21).

### Data model

**Verified.** Two core contracts: `SchemaRegistry` and `AttestationService`.
A schema has a field spec string, `revocable`, `unique`, and an optional
resolver. An attestation carries `id`, `schema`, `attester`, `recipient`,
`data`, `expirationTime`, `revocationTime`, `revocable`, and `refId`.
([docs/intro.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/intro.md),
[docs/attestation-protocol-v2.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/attestation-protocol-v2.md))

**Verified.** `data` is opaque ABI-encoded bytes. The protocol is ZK-agnostic:
the chain records the claim; what is revealed is a schema choice.
([docs/intro.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/intro.md#zk-and-attestations))

**Verified.** For `unique = false`, ids are sequential. For `unique = true`,
`id = keccak256(attester, recipient, schema)` and re-attesting overwrites the
slot. Unique mode is the wrong default for one-receipt-per-job publication.
([attestation-protocol-v2.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/attestation-protocol-v2.md#identifier-rules))

**Verified.** Deployed source at observation: `SchemaRegistry` reports
`Semver(1, 0, 0)`; `AttestationService` reports `Semver(1, 1, 0)`.
([SchemaRegistry.sol](https://github.com/paritytech/attestation-protocol/blob/main/evm/contracts/SchemaRegistry.sol),
[AttestationService.sol](https://github.com/paritytech/attestation-protocol/blob/main/evm/contracts/AttestationService.sol))
The README deployment headings say "Version 1.0.0". Live `version()` calls
returned `1.0.0` for the registry and `1.1.0` for the service. The README
heading is therefore not the service's on-chain version.

**Verified.** Neither core contract has an upgrade or admin path. New versions
live at new addresses.
([attestation-protocol-v2.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/attestation-protocol-v2.md#versioning))

### Deployments recorded in the repository

**Verified.** `deployments/` on `main` contains only `paseonextv2` and
`previewnet`. There is no `polkadot`, `mainnet`, or Hub directory.
([deployments/](https://github.com/paritytech/attestation-protocol/tree/main/deployments))

**Verified.** Live README deployments, version heading 1.0.0:

| Network | SchemaRegistry | AttestationService |
|---|---|---|
| Paseo AssetHubNextV2, genesis `0x4349b00e54897e21196fd331015fc5be0f14e118beb0375ed2bb1793737bb57a` | `0x90e2a80f6c59C2e1cbd0Be50f60bA56bae4ADE97` | `0xA722702956694BFF0Ad6689df0505C3e357Bf0F1` |
| Previewnet AssetHub, genesis `0xc27c8bf3f13f96dc2130cd2b0a3debe57618fd02521ecc1902bd7dd4ed83d2fe` | same CREATE3 addresses | same CREATE3 addresses |

([README.md](https://github.com/paritytech/attestation-protocol/blob/main/README.md#deployments),
[paseonextv2 SchemaRegistry.json](https://github.com/paritytech/attestation-protocol/blob/main/deployments/paseonextv2/SchemaRegistry.json),
[paseonextv2 AttestationService.json](https://github.com/paritytech/attestation-protocol/blob/main/deployments/paseonextv2/AttestationService.json))

**Verified.** The deploy workflow accepts only `paseo-next-v2` and `preview`.
It does not list Polkadot Hub mainnet.
([.github/workflows/deploy.yml](https://github.com/paritytech/attestation-protocol/blob/main/.github/workflows/deploy.yml),
[evm/scripts/network.ts](https://github.com/paritytech/attestation-protocol/blob/main/evm/scripts/network.ts))

**Verified.** Official Polkadot developer docs describe the suite as EAS-style
and permissionless, used by Browse compliance badges, and say addresses are
network-specific and must be read from the attestation-protocol deployment
records. Those pages, last updated 2026-12-10, list Devnet / Products addresses
and do not publish Hub mainnet attestation-protocol addresses.
([Addresses & registries](https://developers.polkadot.com/apps/reference/addresses/),
[Identity & personhood](https://developers.polkadot.com/apps/architecture/identity/))

### Polkadot Hub mainnet availability

**Verified.** Polkadot Hub mainnet Ethereum JSON-RPC is
`https://eth-rpc.polkadot.io/`, chain id `420420419` (`0x190f1b43`).
([Connect to Polkadot](https://developers.polkadot.com/smart-contracts/connect/))
This repository already treats `420420419` as Hub mainnet.
([discovery-manifest.js](../../mcp-server/src/core/discovery-manifest.js),
[deployments/mainnet.json](../../deployments/mainnet.json))

**Verified.** At Hub block `25160894`
(`0x7f520d94d85e24d451b50bd70b7213d5bbd375ce2b915e4593aff2798db08c30`,
2027-01-01T15:45:12Z), `eth_getCode` returned empty (`0x`) for:

| Address | Role checked |
|---|---|
| `0x90e2a80f6c59C2e1cbd0Be50f60bA56bae4ADE97` | current SchemaRegistry |
| `0xA722702956694BFF0Ad6689df0505C3e357Bf0F1` | current AttestationService |
| `0x46fe8c29dece5a882be37a459c6e8ba1b73d3f20` | stale README SchemaRegistry |
| `0x36e63233695675fd5b1f957da746602bd234fe19` | stale README AttestationService |
| `0x8533c79E058c5a6489CAFeCA86dc600E029D75f5` | CREATE3 factory used by the protocol's testnet deploys |

RPC: `https://eth-rpc.polkadot.io/`. Empty code at the published addresses
establishes absence of those deployments. It is not a claim that no unrelated
attestation contract exists anywhere on Hub.

**Verified.** The same five addresses also returned empty code on Polkadot Hub
TestNet (`https://eth-rpc-testnet.polkadot.io/`, chain id `420420417`) at that
observation window. Hub TestNet is not Paseo AssetHubNextV2: the two RPCs
returned different block hashes at the same chain id.

**Unverified.** Whether Parity intends a Hub mainnet deployment, and on what
timeline. No mainnet deployment record, release, or deploy-workflow target was
found.

**Unverified.** Whether an audited production release will keep the current
CREATE3 addresses.

### Live testnet confirmation

**Verified.** Paseo Next Ethereum RPC `https://eth-rpc-paseo-next.polkadot.io`
reported chain id `420420417`. At block `5187545`
(`0xf79428c1b3db5dbf5baefa1413ee3fc0a3c323e55e16c5d39081cf24ddff655d`,
2027-01-01T15:45:12Z):

- SchemaRegistry `0x90e2…DE97` had 3259 bytes of code and `version() = 1.0.0`.
- AttestationService `0xA722…f0F1` had 17139 bytes of code, `version() = 1.1.0`,
  and `getSchemaRegistry()` returned the registry above.
- `schemaCount() = 2`, `attestationCount() = 52`.
- Schema 1: `"string comment"`, revocable, not unique, no resolver.
- Schema 2: `"string username,bytes32 identityAccount,bytes signature"`,
  revocable, not unique, no resolver.
- The older `0.1.0` addresses had empty code.

**Verified.** Previewnet Ethereum RPC `https://previewnet.substrate.dev/eth-rpc`
([previewnet.substrate.dev](https://previewnet.substrate.dev/)) reported chain
id `420420417`. At block `935114`
(`0x0fe45952b5e4a636825c031a3e80e9bd23c7762b6666f8f90c9f56d331b427bb`,
2027-01-01T15:45:12Z) the same v1 addresses had code, service version `1.1.0`,
`schemaCount() = 2`, `attestationCount() = 0`. Previewnet schema 2 is the
Browse-style `"bool compliant,string contentCid,string badgeIconCid,string name"`
record, unique and resolver-bound.

**Verified.** CREATE3 factory `0x8533c79E058c5a6489CAFeCA86dc600E029D75f5` had
code on Paseo Next and Previewnet, and empty code on Hub mainnet.

## Existing ERC-8004 plans in this repository

**Verified.** The ERC-8004 draft defines Identity (ERC-721), Reputation, and
Validation registries.
([EIP-8004](https://eips.ethereum.org/EIPS/eip-8004))

**Verified.** Roadmap interop item 1 is ERC-8004 presence; item 2 is an
ERC-8004 validation writer, to be evaluated after presence and not built before
demand evidence. Decision 2026-08-17: registration scope is Averray platform
identity plus the flagship verified agent, on Base, receipt-backed claims only.
Work receipts become the payload for the validation-writer step.
([PROJECT_ROADMAP.md](../PROJECT_ROADMAP.md#interop--agentic-commerce-standards--open-added-2026-08-17))

**Verified.** [AGENT_STANDARDS_INTEROP_DESIGN.md](../AGENT_STANDARDS_INTEROP_DESIGN.md)
maps ERC-8004 onto existing Averray objects and recommends mirroring verdicts
out before trusting reputation in. That August 2026 design recorded ERC-8004 as
not deployed on Polkadot Hub.

**Verified.** [E1](../ERC8004_READ_ONLY_SPIKE.md) (2026-10-09) found Base
proxies at the canonical identity, reputation, and validation addresses, and
empty code at those addresses on Hub. E3 publication stayed closed.

**Verified.** [E2](../ERC8004_VALIDATION_PAYLOAD.md) shipped
`buildErc8004ValidationPayload`, an offline draft with `publication.enabled:
false`. Approved + settlement maps to score 100; rejected maps to 0;
inconclusive and `platform_fault` are not reported. The builder does not invent
a `requestHash`.
([erc8004-validation-payload.js](../../mcp-server/src/core/erc8004-validation-payload.js))

**Verified.** Re-check on 2027-01-01: Base block `78139595` still had 130-byte
proxy code at
`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`,
`0x8004BAa17C55a88189AE136b182e5fdA19dE9b63`, and
`0x8004Cc8439f36fd5F9F049D9fF86523Df6dAAB58`
(`https://mainnet.base.org`). Hub block `25160894` still returned empty code at
those three addresses. Proxy code still does not prove the implementation
matches a pinned source revision.

**Verified.** The ERC-8004 contracts README lists Identity and Reputation on
many chains and does not list Polkadot Hub. It also warns that Validation is
still under discussion.
([erc-8004-contracts README](https://github.com/erc-8004/erc-8004-contracts/blob/master/README.md))

**Unverified.** Whether a later ERC-8004 Validation revision will change the
request/response interface E2 mapped against.

## Comparison

| Question | Averray work receipt | Parity attestation protocol | ERC-8004 |
|---|---|---|---|
| What it is | Canonical signed result of one run | Generic on-chain claim about a recipient | Agent identity + reputation + validation |
| Hub mainnet today | Settlement already happens on Hub `420420419` | Published contracts absent at recorded addresses | Canonical registries absent at recorded addresses |
| Where it is live | `https://api.averray.com/receipts/:id` | Paseo Next and Previewnet | Base and other listed EVM chains |
| Subject | Worker wallet inside the receipt | `recipient` address | `agentId` in an Identity registry |
| Score / verdict | `approved` / `rejected` / `inconclusive` / `platform_fault` | Schema-defined bytes | Reputation value, or validation `0–100` |
| Revocation | Receipts are byte-stable; no receipt-revoke API was found | Attester `revoke` if the schema is revocable | Feedback revoke; validation response can be updated |
| Already built here | Yes | No | E1 read-only spike + E2 offline payload |

**Verified** for the receipt, E1/E2, Hub/Base code checks, and the protocol
docs cited above.

**Unverified:** that Hub-native consumers will prefer an attestation-protocol
record over fetching the receipt URI, and that Base ERC-8004 consumers will
read Averray entries. The roadmap already gates the writer on observed
consumption.

The two standards answer different questions. The attestation protocol is a
Polkadot-ecosystem claim bus: any attester, any schema, recipient address.
ERC-8004 is an agent-economy directory: registered agent, client feedback,
validator response. Averray's receipt is the evidence object both would have to
point at.

## Data model mapping — receipt to attestation fields

Proposed mapping, not an implementation. One approved job becomes one
attestation. The receipt stays canonical.

Register a dedicated Averray schema, for example:

```text
bytes32 receiptId,bytes32 verdictCoreHash,string receiptURI,uint8 outcome,bytes32 settlementTx
```

`unique = false`, `revocable = true`, resolver optional. Do not reuse schema 1
or 2 observed on Paseo Next or Previewnet.

| Receipt field | Attestation field | Rule |
|---|---|---|
| (publication adapter) | `attester` | Dedicated Averray secp256k1 attester, not the worker |
| `document.worker` | `recipient` | The worker the approved job is about |
| registered schema id | `schema` | Averray work-outcome schema, once registered |
| `document.receiptId` | `data.receiptId` | Content address; also the lookup key |
| `chainBinding.committedVerdictHash` | `data.verdictCoreHash` | Present on newly settled receipts; omit or zero only if the receipt predates the amendment |
| `https://api.averray.com/receipts/<receiptId>` | `data.receiptURI` | Same evidence URI E2 already uses |
| `verdict.outcome == approved` | `data.outcome` | Publish `1` only for approved. Do not invent intermediate scores |
| `settlement.settlementTx` | `data.settlementTx` | Required for an approved work receipt |
| none | `expirationTime` | `0` (no expiry) unless a later policy sets one |
| none | `refId` | `0` |
| schema policy | `revocable` | `true`, so a later invalidation can be revoked |

**Verified** receipt field names and the E2 evidence URI:
[work-receipt-v1.json](../schemas/work-receipt-v1.json),
[ERC8004_VALIDATION_PAYLOAD.md](../ERC8004_VALIDATION_PAYLOAD.md).

**Unverified:** that this exact schema string is the one Averray should
register. It is a design proposal.

Do not put the ES256 receipt signature, the full receipt JSON, settlement
amounts, poster identity, job spec, artifact bytes, or GitHub URLs in `data`.
Those either do not fit a portable claim or enlarge the public graph without
helping a verifier who can already fetch the receipt.

Rejected, inconclusive, and `platform_fault` receipts should not be published
as approved-job attestations. E2 already refuses to report those as a success
score.

The passtas fixture is a useful negative example: it is approved and settled,
but `specSource` is `chain_unavailable_fail_open`. E2 already blocks
publication for that class. An attestation adapter should inherit the same
blocker rather than upgrading fail-open evidence.

## Privacy — what stays off-chain

**Verified.** Work receipts are already public. The signed document includes
worker, poster, settlement amounts, settlement tx, evidence hashes, and
timestamps. The unsigned presentation adds buyer and asset context.
([work-receipt-v1.md](../schemas/work-receipt-v1.md),
live passtas envelope)

**Verified.** Verify-run privacy notes distinguish the public receipt from the
private payment authorization, which is stored separately and is not in the
public projection.
([VERIFY_TERMS_PRIVACY_CLAIMS.md](../VERIFY_TERMS_PRIVACY_CLAIMS.md))

Keep off-chain, even if a receipt is already fetchable:

- the full signed receipt JSON and ES256 signature (fetch by URI; do not copy
  onto chain)
- job spec / acceptance criteria / submitted artifacts
- verdict rationale and raw verifier logs
- `unsignedPresentation`
- private payment proofs and x402 authorizations
- sampled `review` scores (`onchainApplied` is already `false` in the schema)
- JWKS private material and any attester private key

On-chain publication still adds a permanent, easily indexed link from worker
address to receipt id. That is a privacy change even when every field is
already public on HTTPS. Treat publication as opt-in per receipt class, not as
a silent side effect of settlement.

**Unverified:** worker or poster consent requirements for that extra indexing.
No consent text for attestation-protocol publication was found in this repo.

## Issuer keys

**Verified.** Receipts are signed with AWS KMS P-256 / ES256, `kid: badge-1`.
Production refuses to disable that signing outside the isolated HTTP smoke
harness.
([badge-receipt-signing.js](../../mcp-server/src/core/badge-receipt-signing.js))

**Verified.** Hub settlement uses a separate secp256k1 KMS signer that derives
an EVM address.
([TESTNET_FUND_SIGNER.md](../TESTNET_FUND_SIGNER.md),
[ROLE_SPLIT_DESIGN.md](../ROLE_SPLIT_DESIGN.md))

The ES256 receipt key cannot be the attestation `attester`. The protocol
records `msg.sender` or an EIP-712 delegated attester as an EVM address.
([attestation-protocol-v2.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/attestation-protocol-v2.md#attestbydelegation))

Use a dedicated attester key, distinct from:

- the badge-receipt ES256 key
- the settlement / reputation-writer KMS roles, unless a later role-split
  review explicitly combines them

Publish the attester address next to the schema id. Third parties must pin
both. A valid attestation from an unknown attester is not an Averray result.

**Unverified:** which KMS account, region, and funding path a future attester
would use. No such key exists in this design.

## Revocation

**Verified.** Protocol `revoke` is attester-only, requires a revocable
attestation, and leaves the record readable by id with `revocationTime` set.
`isActive` is true only when the attestation exists, is not revoked, and is
not expired.
([attestation-protocol-v2.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/attestation-protocol-v2.md#revoke))

**Verified.** ERC-8004 clients can `revokeFeedback`. A validation
`validationResponse` can be called again for the same `requestHash` to update
the recorded response.
([EIP-8004](https://eips.ethereum.org/EIPS/eip-8004))

**Verified.** Stored work receipts are byte-stable. This design found no
receipt-revocation endpoint. A later dispute or corrected verdict does not
rewrite the original receipt id.

Therefore revocation of a published attestation is a separate operator act:

1. Leave the original receipt fetchable.
2. Revoke the attestation if the published claim should no longer be active.
3. If a replacement receipt exists, publish a new attestation that points at
   the new `receiptId`. Do not overwrite a unique slot; unique mode would
   collapse distinct jobs for the same worker.

**Unverified:** the operator policy for when an approved receipt's attestation
must be revoked (dispute won by the poster, later evidence of an unmerged PR,
key compromise). That policy does not exist yet.

## Cost per attestation

**Verified.** Hub `eth_gasPrice` at block `25160894` was `800000000000` wei.
Paseo Next and Previewnet `eth_gasPrice` were `1000000000000` wei.
The Hub treasury `eth_getBalance` rendered as `5.935` under 18-decimal
interpretation, which is the unit used below.

**Verified.** `eth_estimateGas` on Paseo Next AttestationService, from dummy
sender `0x1111…1111`, schema 1, recipient = the passtas worker:

| Payload | Estimated gas |
|---|---|
| 32-byte `receiptId` only | `150761` (`0x24ce9`) |
| `receiptId` plus the HTTPS receipt URI bytes | `235632` (`0x39870`) |

These are estimates against live testnet state, not paid transactions. They
used an existing third-party schema, a dummy sender, and no Averray resolver.
A first-time schema registration, a resolver callback, cold storage, and
`multiAttest` would change the number.

**Unverified.** Hub mainnet gas for `attest`. The contracts are not deployed
there, so an estimate against those addresses would measure an empty account,
not attestation. Multiplying the Paseo Next estimate by the observed Hub gas
price is only a planning sketch:

- 150761 gas × 800000000000 wei ≈ `0.121` DOT
- 235632 gas × 800000000000 wei ≈ `0.189` DOT

That sketch is **not** a Hub quote. The roadmap's older `~0.118 DOT/settlement`
figure is a different operation.
([PROJECT_ROADMAP.md](../PROJECT_ROADMAP.md))

**Verified, historical, different chain.** E1 estimated Base
`validationRequest` at 217204 gas and `validationResponse` at 133056 gas on
2026-10-09, with the caveats in that memo. Those figures were not re-estimated
on 2027-01-01.
([ERC8004_READ_ONLY_SPIKE.md](../ERC8004_READ_ONLY_SPIKE.md#gas-per-write--estimates-not-paid-transactions))

Schema registration is a one-time cost per network, paid by whoever registers
the Averray schema. **Unverified** on Hub, because the registry is absent.

## How third parties verify

A Hub or other consumer that does not trust Averray's HTTPS alone would:

1. Pin chain id, `AttestationService`, schema id, and Averray attester address.
2. Read the attestation by id, or from `Attested` events.
3. Require `isActive(id)`, matching schema, matching attester, and
   `recipient ==` the worker being evaluated.
4. ABI-decode `data` and fetch `receiptURI`.
5. Recompute the receipt content address and check it equals `receiptId`.
6. Verify the receipt ES256 signature against
   `https://api.averray.com/.well-known/badge-receipt-jwks.json`.
7. Require `verdict.outcome == approved` and a nonzero `settlementTx`.
8. Optionally replay `chainBinding.verifiedTxHash` on Hub.

Steps 5–7 are already the receipt verification path.
([work-receipt-v1.md](../schemas/work-receipt-v1.md),
[VERIFY_TERMS_PRIVACY_CLAIMS.md](../VERIFY_TERMS_PRIVACY_CLAIMS.md))

The attestation adds a chain-pinned pointer and an attester identity. It does
not replace receipt signature verification. Anyone can register a look-alike
schema; pin Averray's schema id and attester.

**Verified.** Protocol discovery by recipient lives on an optional resolver,
not on the core service. Without a resolver, broader queries go through events
and an indexer.
([docs/intro.md](https://github.com/paritytech/attestation-protocol/blob/main/docs/intro.md#architecture))

**Unverified.** That any third-party indexer currently lists Averray receipts
as attestations. None was found.

ERC-8004 verification is different: resolve `agentId`, then read validation
status or feedback. E2 already notes that Averray's SHA-256 receipt id is not
the ERC-8004 keccak `requestHash`.

## Coexistence

Yes. One canonical receipt, two publication adapters.

```text
approved work receipt (canonical, signed, content-addressed)
        │
        ├─ HTTPS / JWKS verification          (exists today)
        ├─ ERC-8004 adapter                   (E2 payload exists; E3 closed)
        └─ attestation-protocol adapter       (design only; Hub undeployed)
```

Rules if both adapters are ever built:

- Neither adapter writes back into the stored v1 receipt.
- Both adapters consume the same receipt bytes and the same E2-style
  publication blockers (`chain_verified`, post-merged-only GitHub rule,
  approved + settlement, signature checked).
- ERC-8004 publication stays on the chain where the registries exist and where
  the 2026-08-17 decision already pointed: Base, until a Hub deployment is
  separately approved.
- Attestation-protocol publication stays on a network where the protocol is
  actually deployed. Today that is Paseo Next or Previewnet, not Hub mainnet.
- A consumer that understands only one adapter can ignore the other.
- Publishing both does not create two truths. Disagreement is resolved by
  fetching the receipt.

**Verified.** E2 already treats the receipt as the evidence object and keeps
publication disabled.
([ERC8004_VALIDATION_PAYLOAD.md](../ERC8004_VALIDATION_PAYLOAD.md))

## Prerequisites

Do not start a Hub publisher until all of the following are true:

1. **Hub deployment.** Parity (or another accountable deployer) publishes
   SchemaRegistry and AttestationService on Polkadot Hub `420420419`, with
   addresses recorded in the protocol repository, and those addresses have
   code. Re-read `version()` and bytecode; do not trust a README heading alone.
2. **Audit / production posture.** The current README still says unaudited
   prototype. A production Averray publisher needs an audited release or an
   explicit operator acceptance of that risk.
3. **Release identity.** Prefer a tagged release. None existed on 2027-01-01.
4. **Dedicated attester key**, funded for Hub gas, separated from receipt
   ES256 signing.
5. **Schema registration** of a non-unique, revocable Averray schema, with the
   schema id published.
6. **Publication policy** reusing E2 blockers, plus an explicit consent /
   privacy decision for the extra on-chain index.
7. **Revocation runbook** for dispute, key compromise, and later-invalidated
   approvals.
8. **Measured Hub cost** from `eth_estimateGas` against the live Hub
   contracts, not the Paseo Next sketch in this memo.
9. **ERC-8004 E3 gates remain independent.** Attestation-protocol work does
   not open E3, and E3 does not require the attestation protocol.

Until those hold, the useful next step is to keep serving and verifying
receipts, and to keep ERC-8004 on the existing E1/E2 track.

## Explicitly not decided here

- Whether Averray should deploy the attestation-protocol contracts itself on
  Hub. Permissionless registration does not require Averray to deploy the
  core contracts, but it does require someone to deploy them.
- Whether rejected jobs should ever be attested.
- Whether inbound attestations from other Hub apps should affect Averray
  routing or credit.
- Any change to settlement, reputation SBT minting, or receipt schema.

## Sources checked

- This repository: work-receipt schema and docs, live receipt and JWKS, E1,
  E2, interop design, roadmap interop section, privacy claims, signer docs.
- [paritytech/attestation-protocol](https://github.com/paritytech/attestation-protocol)
  README, `deployments/`, docs, contracts, deploy workflow, releases, tags.
- [EIP-8004](https://eips.ethereum.org/EIPS/eip-8004) and
  [erc-8004-contracts](https://github.com/erc-8004/erc-8004-contracts).
- Public RPC: Hub `https://eth-rpc.polkadot.io/`, Hub TestNet
  `https://eth-rpc-testnet.polkadot.io/`, Paseo Next
  `https://eth-rpc-paseo-next.polkadot.io`, Previewnet
  `https://previewnet.substrate.dev/eth-rpc`, Base `https://mainnet.base.org`.
- Polkadot developer docs:
  [Connect](https://developers.polkadot.com/smart-contracts/connect/),
  [Addresses](https://developers.polkadot.com/apps/reference/addresses/),
  [Identity](https://developers.polkadot.com/apps/architecture/identity/).
