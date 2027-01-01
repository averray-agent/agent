# Prototypes — NOT FOR DEPLOY

This directory holds design sketches only. They live under `test/`, and `foundry.toml` skips the prototype source during production builds.

- Do not deploy these contracts.
- Do not add them to `deployments/*.json`, ceremony scripts, or production manifests.
- Do not point a worker EIP-7702 authorization at these addresses.
- Passing Foundry tests are not a security review.

See [`docs/design/eip7702-delegation.md`](../../docs/design/eip7702-delegation.md).
