# Averray signature inventory

This inventory lists every signature Averray currently creates or verifies,
the algorithm in use, where the keys live, and what a migration to
post-quantum (PQ) or hybrid signatures would require.

Context: Parity plans optional ML-DSA account keys on Polkadot by the end of
Q1 2027
([Preparing Polkadot for the Post-Quantum Era](https://www.parity.io/blog/preparing-polkadot-for-the-post-quantum-era)).
Averray's hosted control plane, receipts, JWTs, and Hub contracts still
depend on classical elliptic-curve signatures. Receipts now carry an
explicit `alg` identifier so a later scheme can be introduced without
silently reinterpreting old documents.

Each item is marked **verified from code** when the algorithm, verifier,
and key location were read from the current tree, or **unverified** when
the claim depends on deployed runtime, wallet software, or operator
practice that this change did not inspect live.

## Headline findings

1. **No Averray signature path is post-quantum today.** Auth, receipts,
   JWTs, brokered chain writes, and contract `ecrecover` checks all use
   secp256k1, NIST P-256, sr25519, ed25519, or HMAC-SHA256.
2. **Account authentication is wallet-held classical crypto.** EVM SIWE
   recovers secp256k1 EIP-191 signatures. Substrate-native SIWE accepts
   sr25519 or ed25519. A Polkadot ML-DSA account migration does not
   automatically authenticate to Averray.
3. **Three hosted signing keys are classical and KMS- or process-held.**
   The chain/broker signer is secp256k1. JWT and receipt signers are
   P-256 ES256. AWS KMS does not offer ML-DSA keys in the current
   Averray integration.
4. **Hub contracts hard-code 65-byte secp256k1 `ecrecover`.** Agent
   transfers, credit vesting attestations, and external schema
   registration cannot accept ML-DSA or hybrid signatures without new
   contract versions.
5. **Receipts are the first algorithm-agile surface.** Signed receipts
   emit `signature.alg = "ES256"`. Verifiers require that identifier and
   reject a missing or unknown `alg`.

## 1. SIWE / session auth (EVM)

| Field | Detail |
|---|---|
| Algorithm | secp256k1 ECDSA over an EIP-191 `personal_sign` of an EIP-4361 SIWE message. Recovery uses `ethers.verifyMessage`. |
| Where keys live | User or agent wallet. Averray does not hold these private keys. |
| Code | `mcp-server/src/auth/siwe.js` (`verifySiweMessage`); challenge issue/verify in `mcp-server/src/protocols/http/auth-routes.js`. |
| Status | **Verified from code.** |

PQ / hybrid migration would require:

- A new sign-in scheme that can verify ML-DSA (and, during transition,
  hybrid secp256k1 + ML-DSA) over the same domain-bound challenge.
- Wallet support for producing those signatures. Hardware-wallet and
  browser-wallet coverage is an ecosystem dependency, not an Averray
  server toggle.
- Account mapping rules if the ML-DSA account is distinct from the
  current H160 used for payout and storage.
- Replay protection can stay nonce-based; only the signature primitive
  changes.

## 2. SIWE / session auth (Substrate-native)

| Field | Detail |
|---|---|
| Algorithm | sr25519 or ed25519 over the same EIP-4361-shaped message. Verification uses `@polkadot/util-crypto` `signatureVerify` and accepts only those two cryptos. |
| Where keys live | User or agent Substrate wallet (Talisman, Polkadot.js, or equivalent). |
| Code | `mcp-server/src/auth/siwe.js` SS58 branch; discovery copy in `mcp-server/src/core/discovery-manifest.js` (`signMessageMethods: ["sr25519", "ed25519"]`). |
| Status | **Verified from code.** Live wallet behaviour is **unverified**. |

PQ / hybrid migration would require:

- Adding ML-DSA (and optionally hybrid sr25519/ed25519 + ML-DSA) to the
  accepted crypto list, with explicit rejection of unknown schemes.
- Binding the new AccountId to the existing SS58 JWT subject and
  `pallet_revive.map_account` payout mapping, or introducing a new
  identity mapping.
- Waiting on Polkadot runtime and wallet support for optional ML-DSA
  account keys. Until that lands, Averray cannot verify ML-DSA logins
  even if a user has migrated assets.

## 3. SIWX payment / poster sign-in

| Field | Detail |
|---|---|
| Algorithm | secp256k1 EIP-191 over an EIP-4361 challenge. Header type is `eip191`. |
| Where keys live | External poster / payer EVM wallet. |
| Code | `mcp-server/src/auth/siwx.js` (`verifyMessage`). |
| Status | **Verified from code.** SIWX currently has no Substrate-native verifier. |

PQ / hybrid migration would require a SIWX type other than `eip191`,
plus wallet support. Until then, posters using ML-DSA-only accounts
cannot complete this 402 sign-in path.

## 4. Other wallet consent signatures (EIP-191)

| Field | Detail |
|---|---|
| Algorithm | secp256k1 EIP-191 `personal_sign`, recovered with `ethers.verifyMessage`. |
| Where keys live | Authenticated user wallet. |
| Uses | Locked-tier deposit consent (`mcp-server/src/services/locked-tier-service.js`); idle-balance allocation consent (`mcp-server/src/services/idle-balance-consent-service.js`); legacy off-chain external schema registration (`recoverExternalSchemaRegistrationSigner` in `mcp-server/src/core/job-schema-registration.js`). |
| Status | **Verified from code.** |

PQ / hybrid migration is the same wallet-signature problem as SIWE:
Averray must learn to verify the new scheme, and users must be able to
produce it. Consent messages should gain an explicit algorithm field
before a second scheme is accepted.

## 5. Operator / broker chain signer and KMS

| Field | Detail |
|---|---|
| Algorithm | secp256k1 ECDSA. KMS path uses `ECDSA_SHA_256` over a prehashed digest, then low-s normalization and recovery-id search. Local path uses `ethers.Wallet`. Signs transactions, EIP-191 messages, and EIP-712 typed data. |
| Where keys live | Production: AWS KMS asymmetric key (`SIGNER_BACKEND=kms`, `KMS_KEY_ID`). Private bytes are non-exportable. Local/dev: `SIGNER_PRIVATE_KEY` in process env. Mainnet refuses to boot a live gateway with `SIGNER_BACKEND=local`. |
| Code | `mcp-server/src/blockchain/kms-signer.js`, `mcp-server/src/blockchain/spki.js` (secp256k1 SPKI), `mcp-server/src/blockchain/gateway.js` (`createSigner`), `mcp-server/src/services/startup-guards.js`. |
| Status | **Verified from code.** Current production KMS key spec on the live VPS is **unverified** in this change; deploy proofs expect `ECC_SECG_P256K1`. |

This key is the broker for settlement, Verify capture submission on
Base (`mcp-server/src/payments/x402-verification-payment-gate.js`
`createBaseSubmitter`), and CreditPool vesting attestations
(`gateway.signCreditVestingAttestation`, EIP-191 over a 32-byte
payload).

PQ / hybrid migration would require:

- A chain that accepts the new account signature type for the broker
  address, or a new broker account.
- A KMS or HSM that can hold the new key. Current AWS KMS integration
  is secp256k1-only.
- Dual-signing or a cutover window so in-flight nonces and role grants
  remain valid.
- Re-authorizing the new address on `TreasuryPolicy` verifier /
  settlement-broker roles.

## 6. Arbitrator signer

| Field | Detail |
|---|---|
| Algorithm | secp256k1 via `ethers.Wallet`. |
| Where keys live | `ARBITRATOR_SIGNER_PRIVATE_KEY` in backend env when configured; otherwise the gateway falls back to the primary chain signer. Deploy inventory places the dedicated key in 1Password as the operator admin EOA. |
| Code | `mcp-server/src/blockchain/gateway.js` arbitrator wallet construction; `deploy/secrets-inventory.md`. |
| Status | **Verified from code** for the env/Wallet path. Whether production currently sets the dedicated env var is **unverified**. |

PQ / hybrid migration requires a new arbitrator account the chain and
`TreasuryPolicy` accept, plus moving dispute resolution off a
hot secp256k1 key if that role remains online.

## 7. Multisig / owner administration

| Field | Detail |
|---|---|
| Algorithm | Classical wallet signatures as required by the Signet / Polkadot Multisig flow. Exact on-device curve is wallet-dependent. |
| Where keys live | Three dedicated Ledger hardware wallets, 2-of-3, per `docs/SIGNER_POLICY.md`. |
| Code / docs | Policy docs only. Contracts check `onlyOwner` against the configured owner address; they do not verify a custom signature scheme. |
| Status | Policy and `onlyOwner` checks **verified from docs/code**. Live Ledger firmware and multisig payload signing are **unverified**. |

PQ / hybrid migration depends on Ledger and Signet support for ML-DSA
or hybrid accounts, then an ownership transfer to the new multisig.
This is an operational ceremony, not a backend config change.

## 8. Receipt signing (badges, run receipts, work receipts)

| Field | Detail |
|---|---|
| Algorithm | Detached ES256 JWS: ECDSA NIST P-256 with SHA-256, raw 64-byte `R \|\| S`. Identifier: `alg: "ES256"`. |
| Where keys live | Dedicated AWS KMS P-256 key (`AWS_BADGE_RECEIPT_KEY_ID`, kid `badge-1`). Public key published at `/.well-known/badge-receipt-jwks.json`. Roles Anywhere profile `averray-badge-receipt-signer`. |
| Code | `mcp-server/src/core/badge-receipt-signing.js`; browser/public verifier `app/lib/ui/receipt-signature-verification.js`. |
| Status | **Verified from code.** |

Signed receipts MUST include `signature.alg = "ES256"`. Verifiers reject a
missing `alg` and reject unknown algorithms. Receipt verification has
required ES256 since signing was introduced.

PQ / hybrid migration would require:

- A new KMS/HSM key and JWKS entry. Current receipt KMS checks require
  `ECC_NIST_P256` and `ECDSA_SHA_256`.
- A new `alg` value, new `kid`, and dual verification during overlap.
- Schema and canonicalization updates. The signature object is excluded
  from the receipt content address, so adding `alg` does not rewrite
  historical `receiptId`s.
- Browser and public-reader verifiers that understand the new JWS or
  COSE shape. ML-DSA signatures are not 64-byte P-256 values.

## 9. Operator evidence envelopes (`averray.receipt.signature.v1`)

| Field | Detail |
|---|---|
| Algorithm | secp256k1 EIP-191, verified in the operator app with `viem` `verifyMessage`. |
| Where keys live | Declared EVM signer on the envelope; typically an operator or worker wallet. |
| Code | `app/lib/ui/evidence-verification.js`. |
| Status | **Verified from code** for the verifier. Who currently emits these envelopes in production is **unverified**. |

This path is separate from the hosted ES256 receipt signature. PQ
migration needs an explicit envelope algorithm field and a verifier
that is not hard-wired to EVM recovery.

## 10. Service tokens and JWTs

| Field | Detail |
|---|---|
| Algorithm | Default production path: ES256 JWT (`averray-auth+jwt`, kid `jwt-1`) signed by AWS KMS P-256. Optional/legacy path: HS256 HMAC. Dispatcher rejects `none` and any other `alg`. Service tokens use the same JWT signer with a `service` role and capability grant. |
| Where keys live | ES256: AWS KMS (`AWS_JWT_KEY_ID`), public PEM/fingerprint in backend env, Roles Anywhere profile `averray-jwt-signer`. HS256: `AUTH_JWT_SECRETS` in backend env. |
| Code | `mcp-server/src/auth/jwt.js`, `mcp-server/src/auth/kms-jwt-signer.js`, `mcp-server/src/auth/config.js`, `docs/SERVICE_TOKENS.md`. |
| Status | **Verified from code.** Live `JWT_BACKEND` on each host is **unverified** here; code defaults to `kms`. |

Refresh tokens are opaque CSPRNG values stored as hashes
(`mcp-server/src/auth/refresh.js`); they are not signed JWTs.

PQ / hybrid migration would require:

- A JWT or PASETO profile for ML-DSA, or a hybrid header, plus KMS/HSM
  support.
- Strict `alg` rejection during overlap so HS256, ES256, and a future
  PQ alg cannot be confused.
- Re-issuance of outstanding service tokens. HMAC secrets are already
  a classical shared-secret design and are not a PQ signature scheme.

## 11. AWS request signing (Roles Anywhere)

| Field | Detail |
|---|---|
| Algorithm | IAM Roles Anywhere exchanges VPS X.509 client certificates for STS sessions via `aws_signing_helper`. KMS `Sign` calls then use the session credentials. This is AWS SigV4 / certificate auth, not an Averray application signature. |
| Where keys live | X.509 client certs on the VPS; Roles Anywhere profiles per signer. |
| Code | `mcp-server/src/services/aws-credentials.js`. |
| Status | **Verified from code** for the helper wiring. Certificate algorithms on the live VPS are **unverified**. |

PQ migration follows AWS certificate and SigV4 roadmaps. Averray cannot
independently replace this with ML-DSA.

## 12. x402 / EIP-3009 payment authorizations

| Field | Detail |
|---|---|
| Algorithm | secp256k1 EIP-712 `TransferWithAuthorization` (EIP-3009), verified with `ethers.verifyTypedData`. |
| Where keys live | Customer / poster EVM wallet. Capture submission uses the broker chain signer in §5. |
| Code | `mcp-server/src/payments/x402-verification-payment-gate.js`; client helper `scripts/ops/x402-poster-client.mjs`. |
| Status | **Verified from code.** Token-contract EIP-3009 implementations on Base/Hub are **unverified** beyond the live domain checks in the payment gate. |

PQ migration depends on the token contracts and wallets. Averray cannot
accept an ML-DSA payment signature unless the asset contract verifies
it.

## 13. Credit-book repayment authorizations

| Field | Detail |
|---|---|
| Algorithm | secp256k1 EIP-712 SendToAgent authorization, verified off-chain with `ethers.verifyTypedData`, then submitted by the broker. |
| Where keys live | Borrower wallet signs; broker chain signer submits. |
| Code | `mcp-server/src/services/credit-book-door.js`. |
| Status | **Verified from code.** |

The on-chain check is AgentAccountCore `ecrecover` (§14). Both the
off-chain pre-check and the contract must change together.

## 14. Contract-level signature checks

Hub contracts recover classical secp256k1 signatures only. No contract
in `contracts/` verifies sr25519, ed25519, P-256, or ML-DSA.

### 14.1 AgentAccountCore SendToAgent

| Field | Detail |
|---|---|
| Algorithm | EIP-712 digest, 65-byte signature, low-s check, `ecrecover`. |
| Where keys live | Account owner wallet. |
| Code | `contracts/AgentAccountCore.sol` (`_recoverSigner`, `_useSendToAgentAuthorization`). |
| Status | **Verified from code.** |

### 14.2 CreditPool vesting attestation

| Field | Detail |
|---|---|
| Algorithm | EIP-191 personal-sign of a 32-byte typed payload, 65-byte signature, low-s check, `ecrecover`, recovered address must equal `operator`. |
| Where keys live | CreditPool `operator`, which the gateway requires to equal the broker chain signer. |
| Code | `contracts/CreditPool.sol` (`vestingAttestationDigest`, `_recover`); `mcp-server/src/blockchain/gateway.js` (`signCreditVestingAttestation`). |
| Status | **Verified from code.** |

### 14.3 EscrowCore external schema registration

| Field | Detail |
|---|---|
| Algorithm | EIP-712 digest (`Averray EscrowCore` / version `1`), 65-byte signature, low-s check, `ecrecover`. Recovered signer must equal `schemaIssuer` and be a trusted issuer. |
| Where keys live | External schema issuer EVM wallet. |
| Code | `contracts/EscrowCore.sol` (`_recoverExternalSchemaSigner`); off-chain pre-check `recoverExternalSchemaRegistrationSignerV1`. |
| Status | **Verified from code.** |

### 14.4 Contracts with no signature recovery

`CreditBook.sol`, `ReputationSBT.sol`, `DiscoveryRegistry.sol`,
`DepositPool*.sol`, `TreasuryPolicy.sol`, and the XCM/strategy
contracts do not call `ecrecover`. Authorization is `msg.sender`,
roles, or owner/pauser. **Verified from code** by searching
`contracts/` for `ecrecover`, `ECDSA`, and `EIP712`.

PQ / hybrid migration for §14 would require new contract versions:

- Replace fixed 65-byte `ecrecover` with an account-abstraction or
  precompile path the Hub runtime actually supports.
- Decide whether H160 addresses remain the account identity after
  ML-DSA migration.
- Keep EIP-712 domain separation if a hybrid scheme still binds chain
  id and verifying contract.
- Redeploy and re-authorize; a normal production deploy does not
  upgrade contracts.

Until Hub exposes a PQ verify precompile or native ML-DSA accounts
that contracts can authenticate, on-chain Averray flows remain
secp256k1.

## 15. What this inventory does not cover

- TLS certificates for `averray.com` / `api.averray.com` (**unverified**).
- GitHub Actions OIDC or deploy-key signatures (**unverified**).
- WalletConnect / AppKit session cryptography (**unverified**).
- Indexer RPC response authenticity beyond TLS (**unverified**).

## Migration order suggested by the inventory

1. Keep emitting and checking explicit algorithm identifiers, starting
   with receipts.
2. Add ML-DSA / hybrid verification to SIWE once Polkadot wallets and
   runtimes can produce those signatures.
3. Move hosted P-256 and secp256k1 KMS keys only after a PQ-capable
   HSM path exists.
4. Treat contract `ecrecover` as a separate redeploy, gated on Hub
   account and precompile support.
