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
| Tendriller system broadcasts | Chronolog ML-DSA-65 with the fixed external context and the signed `tendriller.broadcast.v1` purpose domain | Same ML-DSA-65 sizes |
| Hosted MCP key material, external OAuth token handoffs and tunnel frames | Chronolog X-Wing HPKE with an application-specific authenticated purpose and context | Same X-Wing sizes; ciphertext includes a 16-byte GCM tag |

Chronolog owns application identity, signed records and HPKE. Tendriller consumes
its public authority and session interfaces. Broadcasts use the same fixed
FIPS context `chronolog/ML-DSA-65/v1`; their signed message is
`tendriller.broadcast.v1`, a newline and the canonical broadcast payload.
The browser broadcast verifier imports only the precisely pinned
`@noble/post-quantum` 0.7.1 ML-DSA primitive, using the same fixed FIPS context.
This keeps passive browser imports inert and excludes the Chronolog application
runtime from the kernel. A bidirectional test checks interoperability with the
public Chronolog authority. The independently packed SDK bundles this primitive;
all application key envelopes reuse the public Chronolog HPKE implementation.

`@tendriller/core/key-envelope` provides the application envelope
`{v:1, alg:"X-Wing/HKDF-SHA256/AES-256-GCM", enc, ct}` over Chronolog's
`hpkeSealBase` and `hpkeOpenBase`. `enc` is the complete 1120-byte encapsulation
in lowercase hex; `ct` is canonical unpadded base64url. The HPKE `info` is the
UTF-8 purpose domain, and AAD is the UTF-8 JSON encoding of `[domain, context]`.
The HPKE key schedule derives the GCM key and nonce; each seal generates a
fresh encapsulation.

Hosted material uses the purpose `tendriller-mcp-keys/v1`, and agent OAuth
handoffs use `tendriller-agent-oauth/v1`. Tunnel frames use
`tendriller-tunnel-relay/v1/X-Wing`; their context binds the application,
tunnel ID, signal topic, both authenticated participant identities and both
endpoint keys through full-key SHA-256 fingerprints. Decoding validates exact
fields, canonical encodings, widths, and the recipient key pair before opening.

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

`BROADCAST_SIGNING_KEY` is a record containing `kid`, `alg: "ML-DSA-65"`,
`publicKey` (3904 lowercase hex characters) and `seed` (64 lowercase hex
characters). `BROADCAST_PUBLIC_KEYS` is an array of the corresponding public
records with the seed omitted. Broadcast storage uses `public_key_json` and
`private_key_json`. Key generation returns `{kid, publicKey, privateKey}`, and
`publicBroadcastKeyFromPrivate` validates the seed/public-key pair before
returning the public record.

Workspace `wrap-key.json` contains exactly `publicKey` (2432 hex) and `privateKey`
(64-hex seed). The current development database schema stores one `wrap_key` and
no secondary post-quantum column. Fresh databases and generated development
artifacts must use the current source and a clean, matching Chronolog archive.

## Qualified device-registry proof profile

The enabled `risc0-device-registry/v2` profile verifies ML-DSA-65 signed source
history inside a pinned RISC Zero 3.1.0 guest and accepts only a fully resolved
succinct STARK receipt. Its fixed registry has one immutable source administrator,
at most 128 signed operations and 64 issued device entries including permanent
removal tombstones. It proves a target-specific device predicate over the complete
ML-DSA-65 signing key and X-Wing wrap key. General QuickJS/SQL programs, arbitrary
private projections and recursive source composition remain unsupported.

The receiver binds the source, target, complete keys, exact sorted coverage and
boolean result to its own query and local admission policy. A false predicate
still contributes authenticated coverage. An older valid receipt cannot remove
newer revocation knowledge. Proof verification supplies no encryption keys;
Home's recovery custody and the normal signed-history replay path remain separate.

The [immutable Chronolog qualification record](https://github.com/werg/chronolog/blob/8da283984663b7c77101dfc6f089c451ea0742b3/proofs/device-registry/qualification.json)
records both newly generated positive receipts, the verifier hashes and completed
Node, Chromium and static-workerd checks. Native verification and public
observation/admission tests are also required and have passed in Chronolog.
The guest image and control roots are pinned by the profile. Each positive
receipt is 236,537 bytes. The two fixtures
consume 51,645 and 51,644 fuel through the shared adapter, with peak WASM linear
memory of 2,490,368 bytes in Node, Chromium and workerd. These are measurements
of the committed synthetic one-operation workloads, not a latency or capacity
promise for every permitted history.

| Verification bound | Fixed limit |
| --- | --- |
| Public receipt | 1 MiB |
| Public journal | 32 KiB |
| Public certificate/disclosure metadata | 65,536 encoded JSON bytes, checked before parsing |
| Declared WASM memory maximum | 16 MiB |
| Proof-verification fuel ceiling | 2,000,000 |

The verifier, guest image, Poseidon2 suite and RISC Zero recursion/Keccak control
roots are pinned. Raw composite, Groth16, fake/development and unresolved receipts
are rejected. Tendriller's Worker receives its verifier as a statically compiled
module indexed by the exact packaged metered-WASM hash; a certificate cannot
supply a replacement module or verifier. Exact Tendriller package, Worker admission
and restart qualification are recorded separately in the cutover PR.

This hash-based proof system has its own security assumptions. The
[RISC Zero 3.1 security model](https://dev.risczero.com/api/security-model)
states conjectural 96-bit RISC-V and 99-bit recursion soundness targets under the
Random Oracle Model and Toy Problem conjecture. These are not ML-DSA-65 category-3
or 192-bit proof guarantees, or measured quantum attack costs. The profile uses
new receipts from the [patched 3.1.0 release](https://github.com/risc0/risc0/releases/tag/v3.1.0)
and no pairing-based Groth16 wrapper. Its narrowly scoped Keccak adapter is
project-owned, not an upstream-audited crate patch; upstream also qualifies its
zero-knowledge argument and does not guarantee constant precompile timing.

Private proofs omit the witness bytes, while the journal exposes source and
target identities, the queried device and wrapping keys, coverage operation IDs
and count, and the predicate result. They cannot erase previously disclosed
information or make a publicly retrievable source log private. The
[pinned proof documentation](https://github.com/werg/chronolog/blob/8da283984663b7c77101dfc6f089c451ea0742b3/proofs/device-registry/README.md)
records these qualifications and the substantial generation cost: an identical
registry witness's successful local proving stages total about 70 minutes under
varying contention. The full 128-operation parser bound has not been benchmarked.

## External standards and release qualification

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
malformed signatures, plus X-Wing round trips, encapsulation/ciphertext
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
