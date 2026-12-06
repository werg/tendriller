# Post-quantum application cryptography

This work follows [Chronolog PR 31](https://github.com/werg/chronolog/pull/31)
and the [December 2026 advisory analysis](https://words.filippo.io/nsa-advisory/).
The upstream advisory calls for accelerating post-quantum adoption. It does not
publish evidence establishing a practical Ed25519 break.

See [Post-quantum application security](POST_QUANTUM_SECURITY.md) for exact
encodings, purpose separation, operator key records and external boundaries.

The unpublished application format changes directly. There is no migration,
legacy verifier, algorithm negotiation, or upgrade path.

## Required application boundaries

- Pin clean, matching Chronolog authority, session and pack archives containing
  ML-DSA-65 identities and mandatory ML-KEM-768 key encapsulation.
- Use the complete 1,952-byte signing public key and 3,309-byte signature for
  identities, host attestations, broadcasts and signed request proofs.
- Use one 1,184-byte ML-KEM-768 wrap key. Remove the separate optional `pqWrapKey`
  and every classical-only X25519 envelope or key-distribution path.
- Preserve original signed operation bytes for retries. ML-DSA signing is
  randomized, so signing a second time is not an exact retry.
- Keep hashes, symmetric keys, seeds and unrelated opaque IDs at their specified
  sizes; a signing public key is not a content hash.
- Qualify actual Node, browser and Worker consumers against the exact clean
  archive bytes and update source-linked contributor guidance.

Implementation details, exact key formats and remaining external boundaries are
recorded in [Post-quantum security](POST_QUANTUM_SECURITY.md). The obsolete
device-registry proof backend has been removed. The unified sequence backend
supports qualified authored attributes and bounded records. Historical authority
receipts bind their original guest computation and do not qualify the current
pinned authority program. Home verifies that program through ordinary source
replay, including its declared interpretation, admission and request identity.

## Implementation checklist

- [x] Replace workspace/device and host signing interfaces and validators.
- [x] Replace OAuth hosted-key and connection handoff encryption.
- [x] Update broadcasts, SDK types, generated contracts and examples.
- [x] Disable unqualified private-witness proof profiles and retain signed-history replay.
- [ ] Pin clean Chronolog archives and package-lock integrity values.
- [ ] Run required build, declaration, boundary and consumer gates.
- [ ] Record focused and full test results in the draft PR.

Application envelopes do not change provider TLS, OAuth provider signatures,
WebAuthn authenticators, WebPush, or SSH. Their actual capabilities and deployment
settings require separate verification; this source change makes no claim that
external infrastructure is post-quantum.

## Current direct format

| Purpose | Current representation |
| --- | --- |
| Signing identity | ML-DSA-65 public key: 1,952 bytes / 3,904 lowercase hex; agent registration: 2,603 unpadded base64url characters |
| Signature | ML-DSA-65: 3,309 bytes, with Chronolog's fixed signing context and the existing signed purpose domain |
| Signing secret | 32-byte seed imported into a destroyable opaque handle; callers never serialize an expanded private key |
| Wrapping identity | One ML-KEM-768 public key: 1,184 bytes / 2,368 lowercase hex; one 64-byte d||z private seed |
| Handoff envelope | `{v:1, alg:"ML-KEM-768/HKDF-SHA256/AES-256-GCM", enc, ct}`; `enc` is the complete 1,088-byte encapsulation, `ct` is canonical unpadded base64url |
| Broadcast configuration | `BROADCAST_SIGNING_KEY`: `{kid,alg:"ML-DSA-65",publicKey,seed}`; `BROADCAST_PUBLIC_KEYS`: public records without seeds |
| Host attestation configuration | `HOST_ATTESTATION_KEY`: `{publicKey:<3904 hex>,privateKey:<64 hex seed>}` |
| Owned OAuth issuer | `RS256`, RSA of at least 3,072 bits, as the interoperable JOSE boundary; this remains classical cryptography |

Hosted signing-seed handoffs authenticate `tendriller-mcp-keys/v1` and the page,
application and grant context. Outbound OAuth handoffs authenticate
`tendriller-agent-oauth/v1` and the connection, agent and provider context. Live
tunnel traffic uses authenticated Chronolog signals and ML-KEM-768 HPKE with the
exact application, topic and tunnel, plus SHA-256 fingerprints of both complete
participant identities and endpoint wrapping keys, in its authenticated context.
Each payload chunk is bounded at 2048 bytes to leave room for the full keys,
encapsulation and signature inside the 16 KiB signal-frame limit.

Full signing identities change transport sizes as well as cryptographic APIs.
Socket hibernation metadata uses compact durable references while preserving
full identities and rechecking authorization after wake; no identity is truncated.

## Remaining integration qualification

The draft is tested against provisional packages only while Chronolog's clean
checkpoint is being finalized. Provisional archives are never committed. The
final package pins and complete gate results must be recorded before this draft
is ready. WebAuthn and WebPush keep their required P-256 interfaces; external
OAuth providers and deployment TLS remain outside this application format.
