# Passkey unlock for same-account devices (design draft)

Status: proposal (2026-11-28). Not implemented.

## Problem

A new browser device of the page owner's account is admitted only when another member
that holds the epoch key is online: the host attests the device, an online member runs
`admitMember` (seals an HPKE lockbox of the epoch key to the device's wrap key in `$keys`),
and the device unwraps it. Measured on loopback this chain costs about 1.5 s of a 3.2 s
cold load (`npm run bench`, boot phases `admission:*` and `owner admission:*`). If no
member is online (the laptop is closed, the agent program is stopped), the device waits
indefinitely. The host cannot help: it never holds data keys.

OAuth does not change this. The host is the OAuth client, so anything derived from the
sign-in (tokens, claims, account id) is also known to the host; a key derived from it
would let the host decrypt.

## Proposal

Use a WebAuthn passkey with the PRF extension as a per-account unlock factor whose secret
never leaves the authenticator and which the platform syncs across the account's devices
(iCloud Keychain, Google Password Manager).

1. **Enrollment** (an admitted owner device, explicit user action "Unlock new devices with
   a passkey"): create or reuse a passkey for the page origin's RP ID with
   `extensions.prf`, evaluate PRF on a random per-page salt, derive a wrapping key with
   HKDF (`info = "tendriller/passkey-unlock/v1" || applicationId || credentialId`), and
   wrap the current epoch key (and later epochs, see rotation).
2. **Publication**: append the wrapped key as a passkey lockbox to `$keys`
   (public control topic, ciphertext only): `{ kind: 'passkey-prf', credentialId, salt,
   epoch, accountBinding, ciphertext }`. The host stores and serves it like any other
   lockbox and learns nothing.
3. **Unlock** (a new device of the same account, after host attestation): the host's
   attestation proves the account; the device reads the passkey lockbox, calls
   `navigator.credentials.get({ allowCredentials: [credentialId], extensions: { prf: { eval: { first: salt } } } })`,
   derives the same wrapping key and unwraps the epoch key locally. It then admits
   **itself** only if policy allows (see below); otherwise it can read immediately while
   its membership op waits for an administrator.
4. **Rotation**: on `removeMember(..., { rotate: true })` the rotating member re-wraps the
   new epoch key under every still-valid passkey lockbox it can unlock (it needs a PRF
   evaluation, i.e. a user gesture on that device) or drops them; a dropped lockbox falls
   back to member admission. Revoking a passkey removes its lockboxes.

## Admission policy

The epoch key alone gives read access. Writing needs membership in `$admission`. Options:

- a **self-admission grant** in the admission policy: a device holding a host attestation
  for an owner account *and* proof of passkey unlock (a signature over the attestation
  with a key derived from the PRF output, verifiable against a public key stored with the
  lockbox) may append its own `setMember` op; the `$admission` reducer checks both.
- or read-only until an online member admits it (no reducer change; still removes the
  "nothing to show" wait).

## Limits

- Passkeys do not sync across ecosystems (Apple and Android devices of one person);
  those devices keep using member admission. WebAuthn cross-device authentication (scan
  a QR code with the phone that holds the passkey) covers "unlock this laptop with my
  phone" without an online member.
- PRF support: Chrome/Edge and Android, Safari 18+ with iCloud Keychain; others fall back.
- Losing every passkey loses only this shortcut, never data (members still hold keys).
- The RP ID is the page origin, so each page needs its own credential, or pages share a
  parent RP ID: a decision for the hosting layout.

## Open questions

1. Lockbox schema in `$keys` and whether Chronolog's `$keys` reducer accepts a non-HPKE
   lockbox kind (likely an upstream change).
2. Self-admission rule in the `$admission` reducer (upstream or a custom reducer module).
3. UX for enrollment: offer it right after the first device creates the page, or on the
   first time a second device had to wait.
