# Self-admission of an owner's own devices (design)

> **Decisions (product owner, 2026-11-29):**
> - Browsers without WebAuthn PRF fall back to today's agent-admitted flow.
> - Default: ONE account-wide passkey, brokered on the service origin. The broker derives a separate key per page, so a page only ever receives its own key. Per-page passkeys are an optional setting for users who don't want to trust the host-served broker.
> - The passkey is an optional speed-up, never a requirement: owner-device admission keeps working without it (`ownerAdmitters` stays opt-in).
> - The UI must say plainly that setting up a passkey makes the page load fast on new devices.


Status: v1 implemented (2026-11-29): the keyring member, the account-wide broker (default) and per-page passkeys, client-only. [Passkey unlock](../PASSKEY_UNLOCK.md) describes what shipped. v2 (`ownerAdmitters`, on-log keyring limits) is not implemented; the issue-time lower bound is being added to Chronolog's admission reducer.

## Executive summary

- **Yes, with one tap.** A new device of the owner's account can be admitted and get the page keys with no other member online. The design is a per-page **keyring principal**: an ordinary reader-only member whose Ed25519, X25519 and X-Wing keys are derived from a synced passkey's WebAuthn PRF output. Admins seal every epoch to it as they would to any member.
- **It needs no Chronolog change for v1.** The keyring is a reader, and the `attestedAdmission` reducer already lets any reader admit a host-attested owner device with exactly the owner grant. The new device unlocks the keyring and signs one op as the keyring: `setMember` plus `grantGroupBoxes` to itself.
- **Self-admission from the attestation alone is not worth doing on its own.** It gives membership but no keys, so the device still waits for a key holder. It also gives up the clock bound an honest admitter provides.
- **Rotation needs no PRF.** Sealing to the keyring uses only its public keys. `rotateOnRemove` therefore keeps working with nobody unlocking the passkey. The boxes are X-Wing, so they are post-quantum.
- **Security improves if the owner opts in.** Today a stolen OAuth session, or an active host forging attestations, gets an owner device auto-admitted by the agent with every key. An opt-in `ownerAdmitters: 'keyring'` policy would make owner-device admission need the passkey too.
- **Latency:** admission falls from about 4–6 RTT plus agent work (about 1.5 s on loopback, unbounded with no member online) to about 1 RTT after the bootstrap, plus one biometric prompt. The prompt overlaps the bootstrap. The data download is unchanged, so it is close to a warm visit but not equal to one.
- **Off where human approval is the point:** paranoid mode (the reducer already refuses it), multisig and open pages. Existing attested pages work as they are and get the feature when the owner next visits.

## 1. Background: what happens today

1. The new device signs a fresh `EnrollmentRequest` with a single-use `nonce` and `issuedAt` within the host's proof window. The host consumes the nonce (`consumeEnrollmentNonce`) and returns a `chronolog/host-attestation/v2`: `{ logId, publicKey, wrapKey, pqWrapKey, accountId, email digest, subject, issuedAt, expiresAtMs = issuedAt + 10 min, nonce }`.
2. The host stores the attestation as pending and pushes the `admissions` revision to the members.
3. An online member, usually the agent, runs `classify` and `adminDuties` (`session/admission.mjs`). It checks the signature, expiry, `removed`, paranoid mode and whether the account is in `accounts`. Then `session.admitMember` writes one public op: `$admission setMember{attestation}` plus `$keys grantGroupBoxes` for every retained epoch.
4. The member uploads the op. The host replays it blind and pushes it to the device. The device syncs, unseals its box and fetches the mailbox.

In attested mode the member makes **no judgement**. Every check it runs is also enforced by the reducer (`preauthorizedGrant`, `verifyHostAttestation`). The member contributes three things only:

- it is online;
- it holds the keys;
- its own clock is the op's `authorTimestampMs`.

## 2. Membership without an online admin

### 2.1 Variant M1: pure self-admission (the device signs `setMember` for itself)

The reducer change would be small. Today `setMember` by a non-admin requires `env.can('reader', tx.author)`. M1 would also accept `tx.author === input.member.publicKey`, with a valid attestation, when the policy says `selfAdmission: true`.

**What changes in trust.** The authority is the same as today: the on-log policy plus the host's attestation. The online member already auto-admits mechanically, so for membership the two are almost equivalent. Here is what is lost or changed:

| Today's admitter provides | Lost under M1? | Notes |
| --- | --- | --- |
| A chance to refuse | No, in effect | In attested mode the admitter never refuses beyond the reducer's own checks. Strict mode is where refusal lives, and the reducer already blocks attested admission there. |
| Rate limiting | Partly | No admitter rate-limits today. The host's `PENDING_LIMIT` of 64 and the page and account budgets still apply. A stolen session can mint keys faster, because no admitter's queue serialises them. Add a per-account enrollment budget at the host. |
| Noticing | No | Members still raise `new-device` notices from `observeMembership` when they next sync. A host Web Push "new device on page X" to the owner's other devices makes noticing faster than today. |
| An honest clock | **Yes** | The self-admitter chooses `authorTimestampMs`. The reducer checks only `expiresAtMs > authorTimestampMs`, with no lower bound, so a device could date its admission before a concurrent `setMode strict` or `removeAccount`. Fix: also require `authorTimestampMs >= issuedAt - skew`, for example a 2 min skew. That bounds backdating to the 10-minute attestation window. It is a good tightening for every attested admission, not only self-admission. |
| Being `admittedBy` | Yes | `admittedBy` becomes the device itself. `chronolog/groups` lets only an administrator, the member itself or its `admittedBy` write its boxes, so a **non-admin agent can no longer backfill** a self-admitted device. Only admin devices, the agent if it is an admin, can. |
| The keys | **Yes** | This is the real problem. A self-admitted member has no epoch key. It cannot decrypt, and it cannot write encrypted ops. It has to wait for a key holder (§3). |

**Revocation.** The `removed` list blocks the removed key from being admitted again, and the attestation must name the signing key. But neither M1 nor today's flow stops a stolen OAuth session from minting a *new* key and being admitted again. Today the agent does that within seconds. The fix is the same in both cases: a device removal should also revoke the host sessions that enrolled that key (the host knows key→account through `member_accounts`). An owner who suspects compromise can also switch to paranoid mode or to `ownerAdmitters: 'keyring'` (§5).

**Replay.** An attestation is bound to `publicKey`, `wrapKey`, `pqWrapKey`, `logId` and its expiry. A replayed attestation is useless without the device's private signing key. Proofs are single-use at the host, and the reducer counts invite uses in canonical order. Replay is not a new issue.

**A stolen OAuth session (without a device).** Today this means full compromise: the agent auto-admits the attacker's key as an administrator (default owner grant) and seals every epoch. Under M1 the attacker becomes an admin member without keys. An admin can still do damage: it can change `$reducers`, publish a release, or `removeMember` the real devices after rotating to a key of its own, which wipes them. And any admin device that later comes online heals the attacker's missing boxes (`backfillMissingEpochBoxes`). So M1 is no worse than today and no better.

**Verdict.** M1 alone does not deliver the goal (keys) and loses the clock bound. Don't ship it alone.

### 2.2 Variant M2: the keyring principal admits (recommended)

The keyring is a member (`subject: 'keyring'`, reader only, §3.3). A device that can derive the keyring's keys signs the admission *as the keyring*. The reducer already allows this today, because a reader may admit an attested owner device with exactly the owner grant. So M2 needs no reducer change, and the backfill problem disappears: `admittedBy` is the keyring, which the device can act as.

The trust becomes "**host attestation AND passkey**", where today it is "host attestation AND some member is online". That is strictly stronger only once the agent stops auto-admitting owner devices (`ownerAdmitters: 'keyring'`, §5). Until then the agent path stays as an alternative, and the floor is still today's.

## 3. Keys without an online key holder

### 3.1 The constraint: origins and RP IDs

Each page has its own origin (`<id>.<PAGE_BASE_DOMAIN>`, or a custom domain). A WebAuthn PRF output depends only on the credential and the salt, not on the calling origin. So the RP ID is the only boundary.

If many pages shared a parent RP ID, a hostile agent's page on the same base domain could evaluate the victim page's PRF. The salt is public, and the user sees an ordinary passkey prompt. So **pages must not share an RP ID**. A passkey is per page (RP ID = page origin) unless a service-origin broker is used (option B2 below).

### 3.2 Options

**(a) A symmetric key from a WebAuthn PRF secret** (the current `PASSKEY_UNLOCK.md` draft). PRF output → HKDF → AES key, which wraps the epoch key in a new lockbox kind.

- Security: the secret never rests on a device.
- Rotation is the weak point: every rotation needs someone to run a PRF ceremony with a user gesture, or the lockbox is dropped. So `rotateOnRemove` silently disables the shortcut.
- It also needs a non-HPKE lockbox kind in `$keys`, which is an upstream change.
- Verdict: **rejected** as specified. Keep the PRF, change what it derives (option c).

**(b) An account-level key shared by the user's devices through device linking.** A random account secret S moves from device to device by QR code or SAS-verified relay. Each device keeps it.

- Security: every device at rest holds a secret that opens every page now and in the future. Compromise of one device means compromise of the whole account until S is rotated.
- Linking needs another of the user's devices present. If it is present, it could simply admit the new device directly.
- Its only advantage is account-wide reuse. Origin isolation prevents that unless S lives on the service origin (B2).
- Verdict: **rejected as the primary design.** It is usable only as a fallback for browsers without PRF (§7, Q4).

**(c) Epoch keys sealed in advance to a PRF-derived keypair, the keyring as a group member (recommended).**

- Derivation: `prf = PRF(credential, salt = SHA-256("tendriller/keyring/v1" ‖ logId))`, then `seed = HKDF(prf, salt = logId, info = "tendriller/keyring/v1")`. Separate `info` values derive an Ed25519 signing key, an X25519 `wrapKey`, and an X-Wing `pqWrapKey` from a 32-byte seed, as `xwingPublicKeyFromSeed` does. No PRF salt or credential id needs storing:
  - the salt is a function of the `logId`;
  - the credential is discoverable on a per-page RP ID;
  - the device checks the derived `publicKey` against a keyring member, so a wrong passkey only fails to match.
- Rotation: the keyring is an ordinary reader, so **every rotation (`rotateOnRemove`) seals to it with public keys only**. Nobody needs to unlock the passkey.
- PQ: its boxes are `hpke-xwing-aes256gcm`, so they meet `minSuite: 'xwing'`.
- Cost: about 1.2 KB per epoch per keyring.

**(d) A TreeKEM leaf for the account principal.** In a `distribution: 'tree'` group the keyring could be a leaf. But Key-Tagged TreeKEM expects members to keep node private keys from earlier epochs, and copath boxes target internal-node keys. A stateless principal, rebuilt from the passkey, would have to replay every tree epoch since it joined to recover those node secrets. Possible, but O(epochs · log N) at unlock time.

- Verdict: in tree groups, give keyring members a **direct sidecar box** per rotation (one extra box, using the epoch's `boxes` field next to `treeRef`, if `chronolog/groups` accepts that; see Q6). Keep the keyring out of the tree.

**(e) Others considered**

| Option | Why not (or when) |
| --- | --- |
| Host-held escrow (HSM or threshold) | The host could decrypt. That breaks the blind-host property, as hosted MCP already does by design. |
| Password-derived key (Argon2id) | The ciphertext sits in public control state, so it can be brute-forced offline. Rejected. |
| Push-woken admitter: Web Push wakes an owner device's service worker, which admits in the background | Needs a device that is online but asleep, and on iOS an installed PWA. A useful extra fast path, not "nobody online". |
| Social recovery (`setupTrustedContacts`) | Exists, but takes M-of-N humans. Recovery, not daily speed. |
| `$keys.recovery` vault (`setRecoveryVault`) | A symmetric vault that only an admin can rewrite, so it has the same rotation problem as (a). |
| WebAuthn cross-device (hybrid QR) | This is a *transport* for (c): unlock this laptop with my phone's passkey. Whether PRF works over hybrid varies by platform (Q3). |

### 3.3 The keyring member (option c)

```js
$admission.members[pkKeyring] = {
  publicKey: pkKeyring, wrapKey, pqWrapKey,
  reader: true, writer: false, administrator: false, publisher: false,
  subject: 'keyring', label: 'Passkey unlock',
  admittedBy: <owner admin device>,
}
```

- **Enrollment** (an admin owner device, one user action): create a passkey on the page's RP ID with `prf`, evaluate it, derive the keys, then `session.admitMember(keyringMember)`. Admins may admit anyone, and this already seals every retained epoch to the keyring in one op. Also add the keyring to every non-default envelope group the owner's devices belong to; the group helpers do this automatically. Clear the seed from memory afterwards. One page can have one keyring per passkey provider, for example iCloud and Google.
- **Unlock** (the new device, §5.2): evaluate PRF, derive the keys, find the matching keyring member, unseal its boxes, and sign the self-admission op as the keyring.
- `normalizeMember` drops unknown fields, so passkey metadata could not live on the member anyway. The design needs none.

### 3.4 Per-option comparison

| | (a) PRF → symmetric wrap | (b) device-linked account key | **(c) PRF-derived keyring member** | (d) TreeKEM leaf |
| --- | --- | --- | --- | --- |
| One device compromised (at rest) | Nothing extra | **All pages and future epochs** | Nothing extra; the seed is never stored | As (c) |
| Device compromised during an unlock | Current epoch only | n/a | The keyring secret, so future epochs until the keyring is removed | As (c) |
| Passkey provider compromised (or Apple/Google account takeover) | Wrapped keys, if it also gets the ciphertext | n/a | Every epoch sealed to the keyring, if it also gets `$keys` and the mailbox. That needs host access or an OAuth session, and a Google sign-in plus Google Password Manager collapses both into one account. | As (c) |
| Host compromised | Learns nothing | Learns nothing | Learns nothing passively. Actively it can serve page JS that captures the PRF output during a ceremony; that is the same first-visit code trust as today. | As (c) |
| PQ posture | AES (fine) plus a new box kind | depends | **X-Wing boxes** | X-Wing tree |
| `rotateOnRemove` | Needs a PRF ceremony or breaks | Needs S on the rotator | **Automatic** (public key) | Needs a stateless replay or a sidecar box |
| Chronolog change | New lockbox kind | none | **None (v1)** | Sidecar boxes in tree epochs |
| Recovery when the passkey is lost | Falls back to member admission | Re-link | Falls back; remove the keyring (rotates) | As (c) |
| UX | One prompt | A second device in hand | **One prompt** | One prompt |

### 3.5 Browser support for PRF (verify before shipping; Q3)

The PRF extension is a CTAP `hmac-secret` passthrough. Whether it works depends on the browser, the OS authenticator and the credential manager. Indicative status in late 2026:

| Platform | Status (indicative) |
| --- | --- |
| Chrome and Edge, desktop and Android, with Google Password Manager passkeys | Supported (synced). |
| Windows Hello | Supported only with the Feb 2026 Windows 11 24H2/25H2 update (KB5077181). Earlier builds have no PRF. |
| Safari / iCloud Keychain | iOS 18+ platform passkeys are reported to work. macOS and cross-device (hybrid) flows have had gaps, and security keys over Safari return wrong output (WebKit bugs 259934 and 311099). Safari also requires a user activation for `credentials.get()`, so the page must show an **"Unlock with passkey"** button rather than prompting at load. |
| Firefox | Works with security keys and Windows Hello in recent versions. The macOS platform path is still open (bugs 1863819 and 1985777). |
| Third-party managers (1Password, Bitwarden, Enpass, Microsoft Password Manager) | Inconsistent. Some accept the request and return no PRF output, or a non-compliant one. |

Detect support at run time: `PublicKeyCredential.getClientCapabilities()` reports `extension:prf`, and a failed evaluation returns no `results.first`. Never decide by user agent. When PRF is missing, fall back silently to member admission.

## 4. How this composes

- **Snapshot trust (data):** independent. A self-admitted device adopts the host's data bundle under the page's `snapshotTrust` like any device. The `administrators` mode keeps meaning administrators. The keyring is never an administrator, so it can never seal a trusted bundle.
- **Control-log snapshots** (`server/src/control-snapshot.ts`, in progress): self-admission needs `$admission` (keyring member, owner grant, `removed`) and `$keys` (the keyring's boxes) before it can act. A control snapshot from the 1-RTT bootstrap gives it both without a replay. The host already refuses a bundle whose roots differ from its own blind replay.
  - The remaining risk is the existing first-visit trust in the host. An active host could serve a forged control state with a box it sealed to the keyring's public key, and HPKE base mode does not authenticate the sender. The device would then write under a key the host knows.
  - Mitigation:
    - Let the device read at once from the provisional state.
    - Let it author the self-admission at once, since a wrong op is only rejected.
    - Defer its **first encrypted application write** until its own replay of the control log has verified the epoch's `keyCommitment` back to a `logId` it trusts. Control logs are short.
  - Optionally the keyring can close the first-visit trust-on-first-use (TOFU) on the logId: at enrollment, store `AEAD(K_pin, logId ‖ genesis hash)`, keyed from the PRF seed, in the page's public configuration. A device that unlocks the keyring then knows the real logId without trusting the host (Q7).
- **One op per admission:** kept. The self-admission is one public op: `$admission setMember{device, owner grant, attestation}` + `$keys grantGroupBoxes{default}` + `grantGroupBoxes` for each other group the keyring holds. It is authored by the keyring, with `admittedBy = keyring`. Enrolling the keyring is also one op.
- **History-key hierarchy:** this composes well and removes the O(epochs) cost.
  - Without it, the keyring holds one box per retained epoch, and each self-admission re-seals N epoch keys to the device: about 1.2 KB × N per op with X-Wing.
  - With a history key H (wrapping epoch keys 0..e, each new H wrapping the previous one), the keyring holds a box for the current H and the current epoch, and the self-admission op is a constant two boxes per group.
  - Build the two together. It is not a dependency.
- **Paranoid mode:** must be off, and already is. `preauthorizedGrant` returns `attestation_policy_mismatch` in paranoid mode for any non-admin admitter, and the keyring is never an admin. `tendril page paranoid <slug> on` removes the keyring (with rotation), so that in paranoid mode every key holder was approved by an administrator.
- **Multisig pages:** off. `multisigAdmission` changes members only through M-of-N proposals and has no attestation path. Tendriller refuses to enroll a keyring there.
- **Open pages:** not applicable; there are no keys.
- **Invites and agents:** a keyring must not admit invitees or agents, only the owner's own devices. v1 enforces this in the Tendriller client. v2 enforces it in the reducer (§5.1).
- **Expiring passes and `removed`:** unchanged. A removed device key cannot self-admit (`member_removed`). The keyring can be removed like any member, and `removeMember` rotates.

## 5. Recommended design

### 5.1 On-log policy

**v1 (no Chronolog change):** the keyring is a reader member with `subject: 'keyring'`, added by an admin. Owner-device admission rules stay as they are (`ownerAdmitters` effectively `any-reader`). Tendriller's client limits keyring-signed ops to owner-account device attestations.

**v2 (small `chronolog/admission` change, one std module release):**

```js
$admission.admission.ownerAdmitters = 'any-reader' | 'keyring'   // LWW register; admin action setOwnerAdmitters
```

- With `'keyring'`, an attested **owner-account device** admission must be authored by an administrator or by a member with `subject: 'keyring'`. Otherwise it fails with `keyring_required`. Agent and invite admissions are unchanged.
- `subject: 'keyring'` members:
  - must be reader-only (`keyring_grant_invalid` otherwise);
  - may author only owner-device `setMember` and their own `grantGroupBoxes` for the members they admitted;
  - get only administrator-signed `setMember` (the host never attests `keyring`, so a non-admin cannot create one).
- Every attested admission (not only keyring ones) requires `issuedAt - 2 min <= authorTimestampMs < expiresAtMs`.

### 5.2 Ops and the device flow

1. **Boot:** run the 1-RTT bootstrap (genesis plus control snapshot) **in parallel with** `enroll` (attestation), as `tick()` already does.
2. Once control state shows a keyring member and PRF is available, offer "Unlock with passkey". On Chromium this can be a prompt right away. On Safari it must be a button.
3. Keep the normal attested flow running alongside. If an online member admits the device first, cancel the WebAuthn ceremony (`AbortController`).
4. **Unlock:**
   - evaluate PRF and derive the keyring keys;
   - match `publicKey` against the keyring members;
   - unseal the keyring's boxes and check each against `keyCommitment`;
   - build one op signed by the keyring: `setMember` + `grantGroupBoxes`;
   - zero the seed.
5. Push it on the control scope. The host replays it blind, verifying the attestation inside QuickJS, and from then on serves this principal's mailbox. Ideally the same sync-v3 round carries the control upload and the first mailbox pull (Q8).
6. Data catch-up proceeds as for any admitted device (data snapshot or mailbox).
7. A gap from a concurrent rotation is healed by an admin's `backfillMissingEpochBoxes`, or by the device itself at its next unlock.

**Enrollment:** on the owner's first admin device the agent's page offers once: "Open this page instantly on your other devices?" This follows "agents configure security", so the agent decides whether the page offers it. Removal and listing go through Devices and access (the keyring shows as "Passkey unlock") and the CLI: `tendril page passkey <slug> [status|remove]`.

**Removing a lost or stolen device:** the dialog asks "Was it lost or stolen?". A yes also removes the keyring and revokes the device's host sessions. The device's synced passkey is still on the stolen phone.

### 5.3 Defaults

- **The keyring offer is on** for attested private pages whose owner uses a browser with PRF. It concerns only the owner's own devices. Strongest fit: personal and single-owner pages.
- **`ownerAdmitters: 'keyring'` is opt-in**, recommended for "Personal journal"-class pages in [Security scenarios](../SECURITY_SCENARIOS.md). It turns a stolen OAuth session, or a host forging attestations, from full compromise into nothing. The cost: a device without PRF or the passkey needs explicit approval from an admin device or the agent CLI. Whether to make it the default for single-owner pages is Q1.
- It is off and refused for strict, multisig and open pages.

### 5.4 Migration

- **Existing attested pages work unchanged.** v1 is client-only: the owner's next visit to an admin device offers enrollment, and the agent path remains.
- **v2** ships as a new pinned `chronolog/admission` module. Pages upgrade through `planReducerSync` after `dryRunReducerUpgrade`. A page whose admission reducer is sealed (`$seals`) stays on v1 semantics, which is safe, just without `ownerAdmitters`. There is no compatibility layer: `ownerAdmitters` absent means `any-reader`, which is today's behaviour.
- **`docs/PASSKEY_UNLOCK.md`:** once this is accepted, mark it as superseded by this document; don't delete it. Its lockbox-kind question disappears.
- **Host:** no change is required. Recommended additions:
  - a per-account enrollment budget;
  - a Web Push "new device admitted" notice;
  - revoking the sessions that enrolled a removed key.

### 5.5 Expected latency (new device, no other member online)

| Step | Today | Proposed |
| --- | --- | --- |
| Bootstrap + attestation (parallel) | 1 RTT | 1 RTT |
| Waiting for an admitter | Host push → agent sync + admit (N box seals) + upload → push → device sync: about 4–6 RTT plus agent CPU. Measured about 1.5 s of a 3.2 s loopback cold load. **Unbounded** if nobody is online. | PRF ceremony: about 0.3 s of browser UI plus about 0.5–1.5 s of human time, overlapped with the bootstrap. Derive keys and unseal N boxes in under 50 ms (O(1) with a history key). Sign, upload, blind replay and first mailbox pull: 1 RTT. |
| Data | Snapshot or mailbox download | Same |

Expected result: the admission cost falls to about 2 RTT plus one biometric prompt, with no dependency on any other device. "About as fast as a warm visit" holds for the admission part. A new device still downloads state, which a warm visit does not. A truly prompt-free first open is possible only with keys kept at rest on the device, as in (b) or B2, which trades away the strongest security property.

## 6. Threat model

| Threat | Today (agent auto-admit) | M1: self-admit on attestation | **Keyring v1** | **Keyring v2 + `ownerAdmitters: 'keyring'`** |
| --- | --- | --- | --- | --- |
| Stolen OAuth session, no device | **Full compromise**: an admin with all keys | An admin without keys, healed by the next admin device | As today (the agent path remains) | Nothing without the passkey |
| Active host forges an attestation for its own key | **Full compromise** (agent auto-admits) | An admin member | As today | Nothing without the passkey |
| Active host serves malicious first-visit JS | Captures that device's keys | Same | Same, plus the keyring secret during a ceremony | Same |
| Host serves a forged control snapshot so the device writes under a host key | First-visit TOFU on the logId (exists) | Same | Same; mitigated by deferring encrypted writes until control replay, and by a logId pin (§4) | Same |
| One device compromised at rest | Its held keys plus its admin signing key | Same | Same (the seed is not stored) | Same |
| Malware during an unlock | n/a | n/a | Keyring secret, so future epochs until the keyring is removed | Same |
| Passkey provider compromised or account taken over | n/a | n/a | Keyring-sealed epochs, given also ciphertext access (host or OAuth). One account if the OAuth and passkey providers are the same. | Same, plus the ability to admit devices if it also has an OAuth session |
| Stolen unlocked phone (synced passkey and session) | Re-enrolls after removal | Re-enrolls | Re-enrolls through the keyring | Re-enrolls; the fix is "lost or stolen" removal of keyring and sessions |
| Attestation replay | Blocked (bound key, TTL, `removed`) | Same | Same | Same |
| Backdated admission across a policy change | Possible within the TTL, unbounded below | Self-chosen clock | Same as today | Bounded to `[issuedAt − 2 min, expiresAtMs)` |
| Enrollment spam or bloat | Host `PENDING_LIMIT`, budgets | Faster (no admitter queue) | Needs the passkey per device | Same |
| Hostile page on the same base domain evaluates the PRF | n/a | n/a | Prevented: one RP ID per page origin | Same |
| Lost every passkey | n/a | n/a | Shortcut lost; data safe; remove the keyring | Devices need explicit admin approval |
| Removed member reads later epochs | Prevented by rotation | Same | Same; the keyring gets the new epoch, the removed device does not | Same |

## 7. Open questions for the owner

1. **Default policy.** Should `ownerAdmitters: 'keyring'` be the default for single-owner pages once a keyring exists? It is a real security gain, but owners whose browsers lack PRF then need an approval step.
2. **Account-wide broker (B2).** Run one passkey on the *service* origin, possibly the same credential as passkey sign-in, so sign-in and unlock are one prompt and one passkey covers every page. Per-page seeds would go to page origins over `postMessage`. The cost: host-served code on one origin sees a secret that opens every page, a more concentrated target than today's per-page first visits. Per-page RP IDs (recommended here) clutter password managers with one passkey per page. Which do you prefer?
3. **PRF test matrix.** Before shipping, verify on real devices: iCloud Keychain on macOS and iOS, Google Password Manager on desktop and Android, Windows Hello post-KB5077181, Firefox macOS, 1Password and Bitwarden, and the hybrid QR flow. Should support gaps hide the feature or show "not available on this browser"?
4. **Fallback without PRF.** Accept member admission only, or also offer a linked, device-stored keyring (option b) as an explicit "trust this device" choice?
5. **The agent's role.** With the keyring, should the agent keep auto-admitting owner devices when `ownerAdmitters` is `any-reader` (fastest when online), or should auto-admission be retired for owner devices altogether?
6. **TreeKEM groups.** Accept a per-rotation sidecar box for keyring members in tree epochs (a `chronolog/groups` check is needed), or keep tree groups out of passkey unlock?
7. **logId pin.** Use the keyring to authenticate the page's `logId` on first visit (closes the existing host TOFU for owner devices)? It costs one small encrypted value in the page's public configuration.
8. **One-round admission.** Should sync-v3 let a control upload that admits the principal answer the mailbox scope in the same round, saving about 1 RTT?
9. **Custom domains.** A page reachable on two origins needs a passkey per origin, or Related Origin Requests (`/.well-known/webauthn`, not yet in every browser). Which origin is canonical for unlock?

## Sources (PRF support, indicative)

- [Corbado: passkeys and the PRF extension](https://www.corbado.com/blog/passkeys-prf-webauthn)
- [WebKit bug 259934 (PRF / hmac-secret)](https://bugs.webkit.org/show_bug.cgi?id=259934), [WebKit bug 311099](https://bugs.webkit.org/show_bug.cgi?id=311099)
- [Mozilla bug 1863819 (PRF meta)](https://bugzilla.mozilla.org/show_bug.cgi?id=1863819), [Mozilla bug 1985777](https://bugzilla.mozilla.org/show_bug.cgi?id=1985777)
- [Chromium Intent to Ship: WebAuthn PRF](https://groups.google.com/a/chromium.org/g/blink-dev/c/iTNOgLwD2bI)
- [Apple forums: PRF not supported in Safari cross-device flow](https://developer.apple.com/forums/thread/774112)
- [1Password community: PRF extension not spec compliant](https://www.1password.community/developers-69/browser-extension-webauthn-prf-extension-not-spec-compliant-24672)
