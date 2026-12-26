# Passkey unlock: new devices open the page instantly

A synced passkey is one way to open a private Tendril on a new device when every other device is offline. For pages connected to a Personal Home, the owner can also recover through their Tendriller account or with a saved recovery code. A page managed separately can have its own passkey or use admission from an existing key holder.

The account/page passkey flow below is client-driven. Home uses a separate verified sharing protocol described at the end of this guide.

The PRF-derived application keys are ML-DSA-65 and ML-KEM-768. That does not change
the authenticator's assertion algorithm or the passkey provider's synchronization
and account-recovery security. The selected broker and authenticator remain
inside the trust boundary; see [Post-quantum application security](POST_QUANTUM_SECURITY.md).

## What the person sees

- **Devices and access** on an administrator device: "Set up a passkey so this page opens instantly on your new devices", with one button. Once set up, the device list shows **Passkey unlock** with **Remove passkey**.
- **A new device waiting for admission**: "With a passkey, your new devices open this page instantly." If the page has a passkey, an **Open with passkey** button follows. One tap and one biometric prompt let the device in.
- A browser without PRF never sees a passkey button.

## How it works

Pages run on their page log ([Architecture](ARCHITECTURE.md)); the keyring is an ordinary member of it.

1. **The keyring.** The passkey's PRF output yields a 32-byte secret per page. From it, `contract/keyring.mjs` (`deriveKeyringSeeds`) derives an ML-DSA-65 signing seed and an ML-KEM-768 seed: `seed = HKDF(secret, salt = logId, info = "tendriller/keyring/v1")`, then one HKDF per key. The same secret on another page yields unrelated keys.
2. **Enrollment** (an administrator device, one tap): `admission.keyring.enroll(secretHex, { scope })` admits the keyring as a **reader** under the account id `keyring:<scope>` (Home's as an owner), with the keyring's wrap key in the same fact, and seals it every epoch's key the device holds (`LogApplicationSession.enrollKeyring`). It answers `{ keyring, scope, created, repaired }` only once the host holds the wrap key and every lockbox. Running it again is safe: for a keyring the log already names it stores whatever the host lacks (an enrollment that stopped part way, or a lockbox the host lost) and answers `repaired: true`, or changes nothing (`created: false, repaired: false`). A slot that holds something else is refused and kept (`KEYRING_WRAP_KEY_CONFLICT`, `KEYRING_LOCKBOX_CONFLICT`), and keys the host did not take throw `MEMBER_KEYS_NOT_STORED`: run the set-up again.
3. **Rotation needs no prompt.** The keyring is a reader like any other, so every later rotation (a removal) seals the new epoch to it.
4. **Unlock** (a new device of the owner's account, one tap). The device is already a member: the host's sign-in check admits it. It may still hold no page key while no other member is online. `admission.keyring.unlock(secretHex)` rebuilds the keyring keys, then opens every lockbox sealed to the keyring. It keeps each key only if it matches the commitment the log names for that epoch, and stores copies sealed to its own wrap key (`LogApplicationSession.unlockWith`). The host serves those lockboxes as ciphertext and never sees a key.

The new device then reads the whole page, including epochs from before any rotation, and writes like any member. Its admission state shows `waitingForKeys` and `passkeyUnlock` while it lacks a key and the page has a passkey.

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

- **Paranoid mode.** A reader cannot admit an attested device in paranoid mode, and `tendril page paranoid <slug> on` (or the paranoid checkbox) removes every passkey keyring, page scope included, rotating the key. In paranoid mode every key holder was approved by an administrator, or by the owner's own recovery code.
- **Open pages.** A public page has no keys to unlock.
- **Before admission.** Unlock gives page keys to a device that is already a member (the host's sign-in check admits the owner's devices). A device the log has not admitted, for example on a page that requires approval, waits for an administrator.

## Limits

- **PRF support varies.** The page asks `PublicKeyCredential.getClientCapabilities()` and never decides by user agent. A ceremony that returns no PRF output shows "This passkey or browser can't open pages" and the device keeps waiting for a member.
- **Passkeys do not sync across ecosystems.** An Apple device and an Android device of one person hold different passkeys. Set up one passkey per ecosystem: each becomes its own keyring.
- **Custom domains** cannot embed the broker (it accepts only `PAGE_BASE_DOMAIN` origins), and a page reachable on two origins derives a different secret on each. Use `page` scope on a custom domain.
- **Losing every passkey** loses only the shortcut. Data is safe. Remove the keyring, which rotates the key.
- **The keyring is a reader.** A stolen or compromised passkey (or its provider's account) opens the epochs sealed to the keyring, given ciphertext access, and malware during an unlock learns the keyring secret and so future epochs until the keyring is removed. It never admits a device or changes a role. Removing a member rotates the key to the keyring and not to the removed device.
- **One origin per secret.** A page's secret is derived for its own origin as the WebAuthn RP ID, so a hostile page on the same base domain cannot evaluate it.
- **First-visit trust.** An active host that serves malicious first-visit JavaScript can capture keys during a ceremony, as for every web application.

## Home authorization and encrypted key access

At first sign-in, choose how your devices unlock your pages in one step: **Automatic** (Tendriller keeps an encrypted recovery backup so new devices unlock when you sign in, though the service itself could open that backup), **Only I hold the key** (a synced passkey or a saved code recovers Home; the host gives up its [keys](MEMBERSHIP.md#getting-into-a-private-page-with-every-other-device-offline) to Home and every private page, and keeps none for the pages you make later), or under *More options & how this works*: **Trusted contacts** or **Manage each page separately** (skips Personal Home and opens the requested page immediately). Account recovery gives the service the ability to restore Home management and read private content linked to recovery. After setup the browser continues to the original page or invitation. A visit from the website opens your dashboard.

Home links a page with a keyring on the page's log, on its own: at first setup Home publishes an inbox key, and whoever administers a private page and holds its keys (the agent that created it, or the owner's browser) seals the page's keyring secret to it and admits the keyring, with Home closed. A Home without an inbox key yet links by hand: an administrator's tab of a private page offers **Connect to Home**; Home (in a pop-up the page opened) makes a secret for that page log, keeps it with the page's origin in its encrypted `access` group (the owner's devices and the recovery code; no agents), and hands it once to that page origin, whose Worker enrolls the keyring it derives as a reader member `keyring:home`. Members seal it the page's keys like any member's, including owner-only declared groups.

A device of the owner's account that joined the page but holds no key yet chooses **Open with Home** (the page says it is waiting for its key, and Devices and access shows **Open via Home**). Home hands the page's secret only to the origin it linked for that page log, after the page confirms the request, and the device opens the keys sealed to the keyring. The secret opens only that page; On a new device the Home window opens Home itself first: with the account's copy at once, or with your passkey or recovery code. Paranoid pages have no keyring for Home, so they cannot be linked; their own recovery code opens them (`admission.recoveryCode.open`).

Removing the `keyring:home` member (Devices and access) rotates the page's keys and ends the link; removing the bookmark in Home does not.

Opening Home on a device does not give it Home's vault: see [Home's vault](MEMBERSHIP.md#homes-vault).

