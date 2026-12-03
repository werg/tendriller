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
recorded in [Post-quantum security](POST_QUANTUM_SECURITY.md). The fixed
`risc0-device-registry/v2` backend is enabled with newly generated, independently
verified succinct STARK receipts. It verifies ML-DSA-65 source signatures and
complete X-Wing keys without sending the private witness to the receiver.
Verified full replay remains available and is the Home enrollment path. The
proof system's separate soundness and privacy assumptions, public statement
metadata and generation cost are documented explicitly.

## Implementation checklist

- [x] Replace workspace/device and host signing interfaces and validators.
- [x] Replace OAuth hosted-key and connection handoff encryption.
- [x] Update broadcasts, SDK types, generated contracts and examples.
- [x] Qualify and enable the fixed ML-DSA-65 device-registry proof backend while retaining signed-history replay.
- [x] Generate both real proof fixtures and check native/public APIs plus Node, Chromium and static-workerd verification with bounded fuel and memory.
- [x] Refresh the clean proof-enabled Chronolog archives and package-lock integrity values to the final checkpoint below.
- [x] Qualify Tendriller's exact static-Worker proof admission, forged-proof rejection, signed revocation and restart path.
- [ ] Rerun the final package composition gates and unchanged performance budgets.
- [ ] Record final archive hashes and focused/full test results in the draft PR.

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
| Wrapping identity | One X-Wing public key: 1,216 bytes / 2,432 lowercase hex; one 32-byte private seed |
| Handoff envelope | `{v:1, alg:"X-Wing/HKDF-SHA256/AES-256-GCM", enc, ct}`; `enc` is the complete 1,120-byte encapsulation, `ct` is canonical unpadded base64url |
| Broadcast configuration | `BROADCAST_SIGNING_KEY`: `{kid,alg:"ML-DSA-65",publicKey,seed}`; `BROADCAST_PUBLIC_KEYS`: public records without seeds |
| Host attestation configuration | `HOST_ATTESTATION_KEY`: `{publicKey:<3904 hex>,privateKey:<64 hex seed>}` |
| Owned OAuth issuer | `RS256`, RSA of at least 3,072 bits, as the interoperable JOSE boundary; this remains classical cryptography |

Hosted signing-seed handoffs authenticate `tendriller-mcp-keys/v1` and the page,
application and grant context. Outbound OAuth handoffs authenticate
`tendriller-agent-oauth/v1` and the connection, agent and provider context. Live
tunnel traffic uses authenticated Chronolog signals and X-Wing HPKE with the
exact application, topic and tunnel, plus SHA-256 fingerprints of both complete
participant identities and endpoint wrapping keys, in its authenticated context.
Each payload chunk is bounded at 2048 bytes to leave room for the full keys,
encapsulation and signature inside the 16 KiB signal-frame limit.

Full signing identities change transport sizes as well as cryptographic APIs.
Socket hibernation metadata uses compact durable references while preserving
full identities and rechecking authorization after wake; no identity is truncated.

## Remaining integration qualification

Chronolog's proof-enabled source checkpoint is
`0fbedcd10cac44d9478e6a9cb14502b384fc1d25`. Its
[qualification record](https://github.com/werg/chronolog/blob/0fbedcd10cac44d9478e6a9cb14502b384fc1d25/proofs/device-registry/qualification.json)
pins both complete receipts, verifier hashes and three-runtime measurements.
Independent native verification and current public authorization tests also pass,
including revocation and rejection of stale proof redelivery. Public certificate
and disclosure JSON is capped at 65,536 bytes before parsing, separately from
the receipt and journal limits. The shared proof adapter consumes 51,645/51,644 fuel
for those fixtures; its fixed ceiling is 2,000,000 with a 16 MiB declared memory
maximum. This qualification covers the fixed device predicate, not arbitrary
private application computation.

Tendriller pins coherent clean authority/session/pack archives from that
checkpoint. Its actual workerd regression uses the statically imported verifier,
rejects a rehashed forged receipt, admits the proved device, and replays the host's
persisted public history. Later signed source revocation retracts writer authority
and the dependent application output across host restarts. The separate hosted
sharing regression retains evidence-only revocations, and native owner retries
preserve their operation identity and binding scope.

The installed public-package Worker check accepts both qualified positive
receipts through the production static module map, rejects unresolved or altered
receipts and wrong targets, and refuses any runtime verifier compilation. All 16
focused Worker cases and four native owner cases pass against the final archives.

Final composed package, installed-consumer and performance results must still be
recorded against matching clean archive bytes in the draft PR. Provisional
archives are never committed. WebAuthn and WebPush keep their required P-256
interfaces; external OAuth providers and deployment TLS remain outside this
application format.
