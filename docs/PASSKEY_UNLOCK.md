# Passkey unlock: new devices open the page instantly

A synced passkey is one way to open a private Tendril on a new device when every other device is offline. For pages connected to a Personal Home, the owner can also recover through their Tendriller account or with a saved recovery code. A page managed separately can have its own passkey or use admission from an existing key holder.

The design and its threat analysis are in [Self-admission of an owner's own devices](design/SELF_ADMISSION.md). The account/page passkey flow below remains client-driven. Home uses a separate verified sharing protocol described at the end of this guide.

The PRF-derived application keys are ML-DSA-65 and ML-KEM-768. That does not change
the authenticator's assertion algorithm or the passkey provider's synchronization
and account-recovery security. The selected broker and authenticator remain
inside the trust boundary; see [Post-quantum application security](POST_QUANTUM_SECURITY.md).

## What the person sees

- **Devices and access** on an administrator device: "Set up a passkey so this page opens instantly on your new devices", with one button. Once set up, the device list shows **Passkey unlock** with **Remove passkey**.
- **A new device waiting for admission**: "With a passkey, your new devices open this page instantly." If the page has a passkey, an **Open with passkey** button follows. One tap and one biometric prompt let the device in.
- A browser without PRF never sees a passkey button.

## How it works

1. **The keyring.** The passkey's PRF output yields a 32-byte secret per page. From it, `contract/keyring.mjs` derives an ML-DSA-65 signing key and an ML-KEM-768 wrap key: `seed = HKDF(secret, salt = logId, info = "tendriller/keyring/v1")`, then one HKDF per key. The keys belong to a **keyring member**: an ordinary `$admission` member with `subject: 'keyring'`, reader only (`writer`, `administrator` and `publisher` are false), label "Passkey unlock" and the scope `keyring:account` or `keyring:page`.
2. **Enrollment** (an administrator device, one tap): the device evaluates the passkey, derives the keyring keys and admits the keyring with `session.admitMember`. That one public operation seals every retained epoch of the default key group to the keyring (ML-KEM-768). Flat envelope groups the device holds get the keyring too (`session.groups.addMember`). The seed is never stored.
3. **Rotation needs no prompt.** The keyring is a reader like any other, so every later rotation (`rotateOnRemove`, a removal) seals the new epoch to its public keys.
4. **Unlock** (the new device, one tap): the device evaluates the passkey, rebuilds the keyring keys and finds the matching keyring member. It opens the keyring's lockboxes and checks each key against the epoch's `keyCommitment`. Then it signs **one** public operation as the keyring:
   - `$admission setMember`: this device's key and wrap keys, its host attestation, and exactly the on-log owner grant;
   - `$keys grantGroupBoxes`: the epoch keys, sealed to this device's own wrap keys.

   The `chronolog/admission` reducer already lets a reader admit a host-attested owner device with exactly the owner grant, and `chronolog/groups` lets the member's `admittedBy` (the keyring) write its boxes. The host replays the operation blind and serves the device's mailbox from then on.

The new device then catches up on data like any admitted device. Qualify admission latency with the exact current ML-DSA-65/ML-KEM-768 archives and browser; earlier loopback measurements do not measure this cryptographic format.

## Account-wide or per page

| Scope | Passkey | Who runs the ceremony | Choose when |
| --- | --- | --- | --- |
| `account` (default) | One passkey for all of the owner's pages, RP ID = the service host | The service's broker iframe, `/passkey/broker` | Almost always: one passkey, one prompt, every page |
| `page` | One passkey per page, RP ID = the page origin | The page itself | The owner does not want to trust the host-served broker, or the page lives on a custom domain |
| `off` | none | - | The page must never let a device in without a member online |

**The broker** is a small document on the service origin. A page embeds it as an iframe; the button is inside the iframe, so the tap is the iframe's own user activation (Safari requires one). The broker evaluates PRF with one fixed account-wide input and returns to the page only `HKDF(PRF output, salt = page origin, info = "tendriller/keyring/account/v1" ‖ origin ‖ logId)`. The origin is the browser-checked `MessageEvent.origin`, not a value the page claims, so a page can only ever derive a secret for its own origin. The broker answers only page origins on `PAGE_BASE_DOMAIN` (CSP `frame-ancestors` and an origin check), makes no requests and holds no account data. If no passkey exists yet, **Set up a passkey** first tries the existing passkey, then offers **Create a passkey**.

**A per-page passkey** is evaluated with `SHA-256("tendriller/keyring/v1" ‖ logId)` as the PRF input, and its output is the secret.

## Configure it (agents)

```sh
tendril page passkey <slug>             # status: the offer and the keyrings on the log
tendril page passkey <slug> account     # offer the account-wide passkey (default)
tendril page passkey <slug> page        # offer a per-page passkey; removes the account keyring
tendril page passkey <slug> off         # offer nothing and remove every keyring
tendril page passkey <slug> remove      # remove the keyrings, keep the offer
```

The offer is a build setting: the command records it in `.tendriller/pages/<id>/passkey.json`, and the page build writes it into the page's `configuration.json` as `passkey` (`account` when absent). So `account`, `page` and `off` rebuild and republish the page; pass `--no-publish` to do that later. A page with its own build adds `"passkey": "page" | "off"` to `configuration.json` itself. Removing keyrings is an on-log administrator action, and each removal rotates the page key. If the agent is not an administrator (browser-first pages make the agent a writer), remove **Passkey unlock** in Devices and access on an administrator device instead. `tendril page devices <slug>` lists the keyrings too.

In the page owner the admission extension exposes `admission.keyring.status`, `admission.keyring.enroll(secretHex, { scope })`, `admission.keyring.unlock(secretHex)` and `admission.keyring.remove({ scope? })`. The admission state carries `keyrings` (`[{ publicKey, scope }]`), `keyringEnroll` (this administrator device may set one up) and `keyringUnlock` (this waiting device may let itself in). In page code, `docs/tutorial/shared/helpers/passkey.mjs` (`passkeyButton`, `passkeySupported`, `passkeyScope`) runs the ceremony, and `mountDevices({ configuration })` shows it.

## Where it is off

- **Paranoid mode.** A reader cannot admit an attested device in paranoid mode, and `tendril page paranoid <slug> on` (or the paranoid checkbox) removes every keyring, page scope included, rotating the key. In paranoid mode every key holder was approved by an administrator.
- **Multisig and open pages.** Multisig changes members only by M-of-N proposals; open pages have no keys.
- **Tree key distribution** (`distribution: 'tree'`). The keyring would have to replay every tree epoch; v1 refuses to enroll it.
- **Agents and invitees.** v1 limits keyring-signed admissions to the owner account's own devices in the client. The reducer would accept any attested newcomer a reader may admit; enforcing this on the log is the design's v2 (`ownerAdmitters`).

## Limits

- **PRF support varies** (see the design's §3.5). The page asks `PublicKeyCredential.getClientCapabilities()` and never decides by user agent. A ceremony that returns no PRF output shows "This passkey or browser can't open pages" and the device keeps waiting for a member.
- **Passkeys do not sync across ecosystems.** An Apple device and an Android device of one person hold different passkeys. Set up one passkey per ecosystem: each becomes its own keyring.
- **Custom domains** cannot embed the broker (it accepts only `PAGE_BASE_DOMAIN` origins), and a page reachable on two origins derives a different secret on each. Use `page` scope on a custom domain.
- **Losing every passkey** loses only the shortcut. Data is safe. Remove the keyring, which rotates the key.
- **Clock bound.** The keyring-signed admission carries the new device's own clock. The reducer checks only that the attestation has not expired, so the device could date its admission back by up to the attestation lifetime (10 minutes). Chronolog's admission reducer is gaining a lower bound (`issuedAt - 2 min`) for every attested admission; nothing in Tendriller needs to change for it.

## Home authorization and encrypted key access

At first sign-in, choose a Personal Home for unified access or manage each Tendril separately. Separate access opens the requested page immediately. The account dashboard lists your pages and lets you add Home later. With Home, choose whether Tendriller may store recovery, or keep the recovery key private with a compatible passkey or a saved code. Account recovery gives the service the ability to restore Home management and read private content linked to recovery. After setup the browser continues to the original page or invitation. A visit from the website opens your dashboard.

Personal and organization Homes use native controller-authorized device grants and group receive bridges. Home stores target descriptors in its encrypted `homeAccess` directory; it stores no per-page bearer secret or Home keyring signing identity. Account and page passkeys above remain independent standards adapters.

An administrator links the target groups to Home. With Home recovery enabled, the link uses the enrolled recovery recipient and survives Home device rotation. A passkey, saved code, or opt-in account copy can unlock that recipient. An authorized device can then verify the target bridge, receive keys encrypted to its exact wrapping key, and sign its own admission and durable key receipts while target peers are offline. An unknown device requires explicit controller approval in Home. Linking a child origin never authorizes that child to mint Home grants.

After Home's access-group epoch changes, the old bridge becomes unusable when participants learn the update. Renew the connection from a target administrator and Home device. Target rotation excludes retired receive permissions. Already delivered keys and plaintext remain disclosed; existing admitted browsers keep their local behavior under the maintained authority policy.

Use Home's browser enrollment/renewal action. `tendril home link <slug>` and `tendril home rotate <slug>` require an attachment that holds the private Home access group and can administer the target; ordinary workspace agents are excluded from default Home access groups. Removing a directory bookmark does not revoke the target permission. Native generation revocation, ordinary Home membership removal, and target bridge revocation are distinct actions. See [Verified sharing](INFORMATION_SHARING.md) for their consequences and qualification status.
