# Post-quantum application security

This unreleased protocol switches application authentication to **ML-DSA-65** and
requires **X-Wing (ML-KEM-768 + X25519)** for every recipient wrap key. There is one
signing key and one wrap key per identity. Earlier signing keys, classical-only
lockboxes, `pqWrapKey` fields and PKCS#8 private-key records are not accepted.
There is no migration or mixed-version compatibility path; development fixtures
and newly created identities use the current format.

The reason is asymmetric: retaining classical-only authentication would let a
future attacker capable of breaking elliptic-curve signatures impersonate
participants and authorize fresh actions, even when stored ciphertext used a
post-quantum KEM. This change protects both the signatures that grant authority
and the key exchange that protects application data.

## Fixed formats and trust domains

| Purpose | Current construction | Public / signature / private sizes |
| --- | --- | --- |
| Chronolog operations, admission proofs, host attestations, peer handshakes, checkpoints and signals | FIPS 204 ML-DSA-65; external signing context `chronolog/ML-DSA-65/v1` | 1952-byte public key, 3309-byte signature, 32-byte private seed |
| Chronolog epoch lockboxes and private-recipient encryption | X-Wing with the RFC 9180 HPKE key schedule and AES-256-GCM | 1216-byte public key, 1120-byte encapsulation, 32-byte private seed |
| Tendriller system broadcasts | ML-DSA-65 with signing context `tendriller/broadcast/mldsa65/v1` and the existing canonical broadcast domain | Same ML-DSA-65 sizes |
| Hosted MCP key material, external OAuth token handoffs and tunnel frames | X-Wing KEM, HKDF-SHA256 and AES-256-GCM, with an application-specific authenticated context | Same X-Wing sizes; 12-byte GCM nonce and 16-byte tag |

Chronolog owns its application identity, signed records and HPKE protocol.
Tendriller's small `@tendriller/core/pq-crypto` utility uses exactly pinned
`@noble/post-quantum@0.7.1` for the separate broadcast and application-envelope
trust domains. It keeps SDK/service wire modules independent of the full
Chronolog execution runtime.

The Tendriller envelope is explicitly a KEM-DEM construction, **not an HPKE wire
format**. X-Wing's specified combiner supplies the shared secret. HKDF-SHA256 uses
`SHA256(encapsulation || recipientPublicKey)` as salt, with
`tendriller/xwing-wrap/v1` plus a NUL and the purpose/context as `info`. The same
bytes are AES-256-GCM AAD. Hosted material uses `mcp-keys:<context>`; agent OAuth
handoffs use `agent-oauth:<context>`. Tunnel context additionally binds the
application, tunnel ID, signal topic, both authenticated participant identities
and both endpoint key fingerprints. Each sealed frame has a fresh encapsulation
and random nonce. Decoding validates canonical encodings, exact fields and sizes,
and the private/public key pair before opening.

Private seeds and expanded signing keys are cleared when their owned lifetime
ends. JavaScript and WebCrypto do not provide a general guarantee that every
transient runtime copy is securely erased. A managed caller-owned signer is
borrowed by a device; closing that device does not invalidate its owner's handle.
Workspace code explicitly copies a persisted signer into an independently owned
handle before closing the temporary device that loaded it.

## Wire and application bounds

Public signing keys are **3904 lowercase hexadecimal characters** (2603 canonical
base64url characters). Signatures are **6618 hex characters**. X-Wing public keys
are **2432 hex characters**. SHA-256 identifiers and private seeds remain 64 hex
characters and must use separate validators.

Enrollment and join proofs allow the full signed record within a 32 KiB JSON
bound. Peer identifiers, relay control frames, discovery advertisements, hub
paths and owner/source attribution account for full-size public keys. Human
labels and application/operation hashes keep their own smaller bounds.
Project Hub runner IDs use the SHA-256 fingerprint of the complete public key,
with the reducer checking that fingerprint against the authenticated author.

Tunnel traffic always uses authenticated Chronolog signals. A 2048-byte payload
chunk, complete X-Wing envelope, full public key and signature fit the existing
16 KiB signal-frame limit. Recipients and endpoint keys use bound fingerprints
inside the encrypted packet to avoid repeating full public keys. There is no
raw application DataChannel payload bypass.

## Operator key formats

`HOST_ATTESTATION_KEY` is a private JSON record with `publicKey` (3904 hex) and
`privateKey` (64-hex ML-DSA-65 seed). `scripts/attestation-key.mjs` generates it.
The public key in each new page's genesis must match its configured host key.

`BROADCAST_SIGNING_KEY` is a record containing `kid`, `algorithm: "ML-DSA-65"`,
`publicKey` (canonical base64url) and `privateSeed` (canonical base64url).
`BROADCAST_PUBLIC_KEYS` is an array of the corresponding public records.
Broadcast storage contains `public_key` and `private_key` JSON records. Ed25519
JWKs and the old JWK environment names have no compatibility fallback.

Workspace `wrap-key.json` contains exactly `publicKey` (2432 hex) and `privateKey`
(64-hex seed). The current development database schema stores one `wrap_key` and
no secondary post-quantum column. Fresh databases and generated development
artifacts must use the current source and a clean, matching Chronolog archive.

## External dependencies and remaining qualification

This change does not make every surrounding authentication or transport standard
post-quantum:

- **OAuth/JOSE:** third-party clients and identity providers use their specified
  protocols. Tendriller's own JOSE issuer accepts RS256 with RSA moduli of at least
  3072 bits; it rejects ES256/P-256 and weaker RSA configuration. RSA is still
  vulnerable to a sufficiently capable quantum attacker. A supported
  post-quantum JOSE deployment requires interoperable standards and clients.
- **WebAuthn/passkeys:** assertion algorithms and PRF support belong to the
  authenticator and browser. The PRF-derived application signing and wrapping
  keys are ML-DSA-65 and X-Wing, but this does not change the authenticator's own
  signature algorithm. The P-256 verifier remains for that explicit external
  boundary.
- **Web Push:** VAPID and browser push encryption retain the algorithms required
  by that ecosystem. Treat notification delivery as an external boundary.
- **HTTPS, OAuth-provider connections and WebRTC DTLS:** the platform controls
  these transports. Chronolog's application secure channel and signed/encrypted
  tunnel payloads add their own protection; they do not upgrade provider TLS,
  browser certificates, cookie authentication or a proxy's cryptography.
- **Private-witness device proofs:** the old RISC Zero guest verifies classical
  signatures and wrap-key predicates. Its certificates and verifier construction
  fail with `DEVICE_PROOF_PROFILE_UNSUPPORTED`; old verifier WASM is not shipped.
  Full replay sharing remains supported. A new ML-DSA-65 guest and independent
  qualification are required before private proofs can return.
- **Hosted MCP remains host-trusted:** the server generates and can unwrap its
  grant keys. Switching its envelope algorithms does not make that opt-in path
  blind to the host.

Before release, run the complete exact-artifact Node, workerd and Chromium gates,
the pinned first-app/consumer composition tests, and physical-device checks for
supported mobile browsers. Re-measure cold-start size, signing/verification CPU,
large rosters, traffic budgets and tunnel throughput with the new sizes. A direct
tunnel streaming optimization must separately preserve authenticated
post-quantum channel framing. Independent cryptographic/protocol review remains
a release task; passing tests is not a FIPS-module certification or a full audit.

## Verification

The portable crypto tests check ML-DSA message/key/context substitution and
malformed signatures, plus X-Wing round trips, encapsulation/nonce/ciphertext
tampering, wrong recipients, mismatched key pairs, purpose substitution and
classical-only suite rejection. Broadcast tests verify canonical signed records
and negative cases. Host tests exercise full-size enrollment proofs and
hosted/OAuth key handling. Tunnel tests cover HTTP, binary bodies, WebSockets,
reader/writer authorization and an actual two-session signed wire exchange with
a tampered signature and the full 16 KiB frame budget. Collaboration and workspace
tests retain exact identities, operation hashes and owned key lifetimes.

Run `npm run check` for the repository gates. Chronolog's own known-answer,
property, protocol, browser interoperability and formal-model gates are separate
requirements. Record actual completed results and unavailable environments in the
PR; this document describes what is required, not a claim that every release
qualification has already run.
