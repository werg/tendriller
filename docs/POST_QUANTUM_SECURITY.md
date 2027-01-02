# Post-quantum application security

This unreleased protocol switches application authentication to **ML-DSA-65** and
requires **ML-KEM-768** for every recipient wrap key. There is one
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
| Chronolog epoch lockboxes and private-recipient encryption | ML-KEM-768 with the RFC 9180 HPKE key schedule and AES-256-GCM | 1184-byte public key, 1088-byte encapsulation, 64-byte d||z private seed |
| Tendriller system broadcasts | Chronolog ML-DSA-65 with the fixed external context and the signed `tendriller.broadcast.v1` purpose domain | Same ML-DSA-65 sizes |
| Hosted MCP key material, external OAuth token handoffs and tunnel frames | Chronolog ML-KEM-768 HPKE with an application-specific authenticated purpose and context | Same ML-KEM-768 sizes; ciphertext includes a 16-byte GCM tag |

Chronolog owns application identity, signed records and HPKE. Tendriller consumes
its public session interfaces (`@chronolog/peer-session/signing` for signed records). Broadcasts use the same fixed
FIPS context `chronolog/ML-DSA-65/v1`; their signed message is
`tendriller.broadcast.v1`, a newline and the canonical broadcast payload.
Broadcasts are signed and verified with Chronolog's one ML-DSA-65 implementation
(`@chronolog/peer-session`, its `mldsa65.wasm`); the Worker installs the compiled
module. The browser runtime carries only the broadcast codec and loads the
verifier beside it (`broadcast-verify.mjs`) once a broadcast arrives, so passive
browser imports stay inert and the kernel holds no Chronolog code. A test checks
that signatures made by the former `@noble/post-quantum` path still verify. The
independently packed SDK bundles the verifier; all application key envelopes
reuse the public Chronolog HPKE implementation.

`@tendriller/core/key-envelope` provides the application envelope
`{v:1, alg:"ML-KEM-768/HKDF-SHA256/AES-256-GCM", enc, ct}` over Chronolog's
`hpkeSealBase` and `hpkeOpenBase`. `enc` is the complete 1088-byte encapsulation
in lowercase hex; `ct` is canonical unpadded base64url. The HPKE `info` is the
UTF-8 purpose domain, and AAD is the UTF-8 JSON encoding of `[domain, context]`.
The HPKE key schedule derives the GCM key and nonce; each seal generates a
fresh encapsulation.

Hosted material uses the purpose `tendriller-mcp-keys/v1`, and agent OAuth
handoffs use `tendriller-agent-oauth/v1`. Tunnel frames use
`tendriller-tunnel-relay/v1/ML-KEM-768`; their context binds the application,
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
base64url characters). Signatures are **6618 hex characters**. ML-KEM-768 public keys
are **2368 hex characters**. SHA-256 identifiers and signing seeds remain 64 hex
characters and must use separate validators.

Enrollment and join proofs allow the full signed record within a 32 KiB JSON
bound. Peer identifiers, hub paths and owner/source attribution account for full-size public keys. Human
labels and application/operation hashes keep their own smaller bounds.
Project Hub runner IDs use the SHA-256 fingerprint of the complete public key,
with the reducer checking that fingerprint against the authenticated author.

Relayed tunnel traffic uses authenticated Chronolog signals. A first slice of up to 2048
bytes, its complete ML-KEM-768 envelope, full public key and signature fit the existing
16 KiB signal-frame limit, and brings the AES-256-GCM key of the slices after it. Recipients
and endpoint keys use bound fingerprints inside the encrypted packet to avoid repeating full
public keys. Two directly connected devices send the same slices over their authenticated
WebRTC DataChannel instead.

## Operator key formats

`HOST_ATTESTATION_KEY` is a private JSON record with `publicKey` (3904 hex) and
`privateKey` (64-hex ML-DSA-65 seed). `scripts/attestation-key.ts` generates it.
The public key in each new page's genesis must match its configured host key.

`BROADCAST_SIGNING_KEY` is a record containing `kid`, `alg: "ML-DSA-65"`,
`publicKey` (3904 lowercase hex characters) and `seed` (64 lowercase hex
characters). `BROADCAST_PUBLIC_KEYS` is an array of the corresponding public
records with the seed omitted. Broadcast storage uses `public_key_json` and
`private_key_json`. Key generation returns `{kid, publicKey, privateKey}`, and
`publicBroadcastKeyFromPrivate` validates the seed/public-key pair before
returning the public record.

Workspace `wrap-key.json` contains exactly `publicKey` (2368 hex) and `privateKey`
(128-hex d||z seed). The current development database schema stores one `wrap_key` and
no secondary post-quantum column. Fresh databases and generated development
artifacts must use the current source and a clean, matching Chronolog archive.

## External dependencies and remaining qualification

Controller authority and outboxes are ordinary pinned programs. Home verifies
their source queries through the same replay and observation boundary as other
application programs. The optional sequence proof backend authenticates original
signed operations, bounded attribute programs, and commitments to replay-derived
snapshots. A proof receipt qualifies only its exact pinned guest image; receipts
for an earlier image do not qualify a changed program.

This change does not make every surrounding authentication or transport standard
post-quantum:

- **OAuth/JOSE:** third-party clients and identity providers use their specified
  protocols. Tendriller's own JOSE issuer accepts RS256 with RSA moduli of at least
  3072 bits; it rejects ES256/P-256 and weaker RSA configuration. RSA is still
  vulnerable to a sufficiently capable quantum attacker. A supported
  post-quantum JOSE deployment requires compatible clients. ML-DSA JOSE is now
  standardized by [RFC 9964](https://www.rfc-editor.org/rfc/rfc9964.html), including
  the `AKP` key type and 32-byte private seed representation. An owned issuer
  can add it after its token consumers support and test that exact algorithm;
  changing the issuer alone would break those consumers. The current issuer
  retains RS256.
- **WebAuthn/passkeys:** assertion algorithms and PRF support belong to the
  authenticator and browser. The PRF-derived application signing and wrapping
  keys are ML-DSA-65 and ML-KEM-768, but this does not change the authenticator's own
  signature algorithm. The P-256 verifier remains for that explicit external
  boundary. [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/#dom-publickeycredentialcreationoptions-pubkeycredparams)
  negotiates signature algorithms through `pubKeyCredParams`. Adding ML-DSA
  requires matching COSE parsing, assertion verification and actual authenticator
  support; retaining P-256 permits existing authenticators to work.
- **Web Push:** VAPID and browser push encryption retain the algorithms required
  by that ecosystem. [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291.html)
  specifies P-256 for push encryption. Keep sensitive content in Chronolog's
  encrypted messaging; browser push can carry a content-free wakeup.
- **HTTPS, OAuth-provider connections and WebRTC DTLS:** the platform controls
  these transports. Chronolog's application secure channel and signed/encrypted
  tunnel payloads add their own protection; they do not upgrade provider TLS,
  browser certificates, cookie authentication or a proxy's cryptography.
- **Sequence proofs:** transparent STARK verification uses pinned guest images
  and a pinned portable verifier. There is no elliptic-curve proof wrapper. CPU
  proving, portable verification and disclosure trade-offs are qualified
  separately; protocol use remains contingent on matching verified artifacts.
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
malformed signatures, plus ML-KEM-768 round trips, encapsulation/ciphertext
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
