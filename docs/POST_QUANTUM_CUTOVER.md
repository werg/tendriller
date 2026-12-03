# Post-quantum application cryptography

This work follows [Chronolog PR 31](https://github.com/werg/chronolog/pull/31)
and the [December 2026 advisory analysis](https://words.filippo.io/nsa-advisory/).
The upstream advisory calls for accelerating post-quantum adoption. It does not
publish evidence establishing a practical Ed25519 break.

The unpublished application format changes directly. There is no migration,
legacy verifier, algorithm negotiation, or upgrade path.

## Required application boundaries

- Pin clean, matching Chronolog authority, session and pack archives containing
  ML-DSA-65 identities and mandatory X-Wing key encapsulation.
- Use the complete 1,952-byte signing public key and 3,309-byte signature for
  identities, host attestations, broadcasts and signed request proofs.
- Use one 1,216-byte X-Wing wrap key. Remove the separate optional `pqWrapKey`
  and every classical-only X25519 envelope or key-distribution path.
- Preserve original signed operation bytes for retries. ML-DSA signing is
  randomized, so signing a second time is not an exact retry.
- Keep hashes, symmetric keys, seeds and unrelated opaque IDs at their specified
  sizes; a signing public key is not a content hash.
- Qualify actual Node, browser and Worker consumers against the exact clean
  archive bytes and update source-linked contributor guidance.

Implementation details, exact key formats and remaining external boundaries are
recorded in [Post-quantum security](POST_QUANTUM_SECURITY.md). The optional
classical device-registry proof profile is disabled; verified full replay remains
the supported sharing path.

## Implementation checklist

- [x] Replace workspace/device and host signing interfaces and validators.
- [x] Replace OAuth hosted-key and connection handoff encryption.
- [x] Update broadcasts, SDK types, generated contracts and examples.
- [ ] Pin clean Chronolog archives and package-lock integrity values.
- [ ] Run required build, declaration, boundary and consumer gates.
- [ ] Record focused and full test results in the draft PR.

Application envelopes do not change provider TLS, OAuth provider signatures,
WebAuthn authenticators, WebPush, or SSH. Their actual capabilities and deployment
settings require separate verification; this source change makes no claim that
external infrastructure is post-quantum.
