# Post-quantum application cryptography

This work follows [Chronolog PR 31](https://github.com/werg/chronolog/pull/31)
and the [December 2026 advisory analysis](https://words.filippo.io/nsa-advisory/).
The upstream advisory calls for accelerating post-quantum adoption. It does not
publish evidence establishing a practical Ed25519 break.

See [Post-quantum application security](POST_QUANTUM_SECURITY.md) for exact
encodings, purpose separation, operator key records and external boundaries.

The unpublished application cryptographic format changes directly. There is no
Ed25519 identity importer, legacy signature verifier, or algorithm negotiation.
Storage ownership metadata upgrades within the supported suite are a separate
boundary; they must not convert identities or replace retained keys.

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
device-registry proof backend is disabled pending complete v2 ML-DSA-65 receipt
and portable-verifier qualification; verified full replay remains the supported
sharing path during that work.

## Qualification requirements

- Commit matching clean Chronolog archives and their package-lock integrity
  values before packaging the Tendriller candidate.
- Run the required build, declaration, contract, boundary and consumer gates.
  Browser and Worker qualification must consume that same candidate composition.
- Record exact source commits, archive hashes, runtime versions and test results
  in the candidate PR, distinguishing focused checks from complete gates and
  unavailable environments from passing evidence.

[Tendriller PR 172](https://github.com/werg/tendriller/pull/172) records the
cryptographic cutover. [Chronolog PR 29](https://github.com/werg/chronolog/pull/29)
tracks the ongoing integration and verification across Chronolog, Tendriller
and the independent contributor consumers. Follow
[release composition](RELEASE_COMPOSITION.md) for the candidate qualification
procedure; passing results for an earlier source tuple do not qualify a new one.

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

## External boundaries

WebAuthn and WebPush keep their required P-256 interfaces; external OAuth
providers and deployment TLS remain outside this application format. Application
qualification does not establish post-quantum protection for those boundaries.
