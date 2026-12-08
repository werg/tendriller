# Home as every page's keyring

Goal: in the default (non-paranoid) mode a new device of an account opens any of the account's
private pages with **nobody else online**: no agent program, no other device, no passkey. Paranoid
mode keeps none of what follows.

## The chain

1. **Home opens on a new device.** The account's sign-in opens Home through the recovery method the
   owner chose at first setup: **Sign in and it opens** (the account's copy, kept by the host and
   released only to a signed-in device of the account on Home's log) or **Only I hold the key** (a
   synced passkey or a recovery code). Each option states its trade-off in one line, with details
   behind a disclosure; setup returns to where the visitor was going (`resume`).
2. **Home publishes an inbox key.** At first setup (and whenever its dashboard opens on a device
   that holds its access group) Home makes once an inbox seed in its owner-only `homeAccess`
   directory (a reserved entry, `HOME_INBOX_ENTRY`), derives an ML-KEM-768 key pair and publishes
   the public half to the account (`PUT _tendril/account/home-inbox`, `home_tendrils.inbox_key`).
3. **Every private page links itself.** The host names the inbox key to a page's owner and agents
   (`homeInbox` in `log/page`). An administrator that holds the current key of every group it
   belongs to (`session/log-home-keyring.mjs` `linkPageToHome`) makes a 32-byte secret, seals it to
   the inbox key (`tendriller/home-keyring/v1`, bound to the log id and the keyring key), stores
   the seal at the host (`PUT _tendril/log/home-seal`) and admits the keyring the secret derives
   (`keyring:home`, sealing it the keys in the same step). A device that joined a moment ago retries
   until its own keys arrive. A seal for an earlier inbox (a replaced Home) is replaced.
4. **Home opens a page for a device.** A device of the account that holds no key yet shows "Open
   this notebook with your Home" / **Open via Home**. Home (a pop-up) opens itself if needed,
   confirms with the host that the page is the account's at that origin and log, fetches the seal
   (public ciphertext, CORS), opens it, checks the derived keyring key, keeps the secret in its
   access directory, and hands it to that page origin only. The page's Worker opens the keys sealed
   to the keyring. Home's inbox key never leaves Home; each page only ever sees its own secret.

5. **Invites carry keys.** An invite link's fragment holds the invite's token, which browsers never
   send to the host. A device that creates an invite on a private page and holds the current key of
   every group it belongs to also admits a reader keyring `keyring:invite:<inviteId>`, whose keys
   derive from the token (HKDF `tendriller/invite-keyring/v1` over the log id, then the keyring
   chain), with its wrap key in the same fact (`member_wrap_key`), and seals it every epoch
   (`session/log-invite-keyring.mjs`). The invitee's device joins with the invite, derives the same
   keyring and adopts the keys (`admission.redeem`): nobody else need be online. The keyring is a
   reader, so it carries the groups a reader holds; a group declared for writers or owners only still
   waits for an online member. It retires (rotating the keys) when the invite is withdrawn, and when
   any administrator device opens the page after the invite expired or was used up. Until then
   whoever holds the link reads what is sealed to it: the link is the key. An invite made by a device
   without the keys (hosted MCP) carries none (`carriesKeys: false`).

6. **Home manages its pages.** Home's keyring on a linked page is an **owner** of the page log
   (`HOME_KEYRING_ROLE`; an older reader link is renewed when an administrator device opens the
   page). Home's Worker opens a page's log as that keyring, through Home's account route
   (`_tendril/account/t/<page>/log/<sub>`, owner only; the host's `access` summary, the page's Home
   seal, email binding, central access, and the signed log methods), with the page closed
   (`homePages.*` in `session/log-home.mjs`): who holds access, approve or decline join requests,
   remove a device, **Create invite link** (an invite on the page's log whose link carries the page
   keys, email-bound through the host when an address is given), and central access. A paranoid page
   has no keyring: Home lists its requests and sends the owner to the page.
7. **Home's list is the source of truth.** `homeRoster` (`homeDevices.roster`) lists the people's
   accounts on Home, their Home role, the role it maps to on pages and their Home devices, and the
   pages Home links. A device's key is its own on each page (each page keeps its identity in its own
   store), so the page side is by account. Removing a device in Home (`admission.removeHomeDevice`)
   removes it from Home and, on every page Home manages, the same key and, once its account has no
   device left on Home, every device of that account; the page access sheet leaves those accounts to
   Home. Cross-log delegation will make this an import: `linkPageToHome` is where a page will declare
   its import of Home's exported roster and the `delegate` cap. Delegation grants roles; the keyring
   and central access carry the keys.

## Central access

The successor to Cloud Steward: the host keeps a keyring per private page log (Home included) and
delivers keys to new devices with nobody else online. On by default for non-paranoid pages, never on
paranoid ones (`server/src/central-access.ts`).

- The host makes a 32-byte secret per log lazily (DO key `central_access`) and offers the public
  keys the secret derives (`contract/keyring.mjs`, account `keyring:central`) to an owner's device
  in `log/page` (`centralAccess`). An administrator device admits it as a **key courier** with its
  wrap key (`session/log-central-access.mjs` `syncCentralAccess`, run by `openLogPage`), so members
  seal it every epoch's keys; owner-only groups include it like the owner's other keyrings.
- After each authority change the host, as that keyring, seals the current keys to every member the
  group's policy admits that lacks them (`deliverKeyringKeys`): owner devices, invitees, and devices
  that joined with an open role.
- Turning it off (the owner: Home's card, a page's row in **Access to connected pages**, or
  `DELETE _tendril/log/central-access`) removes the keyring (rotating the keys) and the host forgets
  the secret; removing the keyring on the log does the same. Turning it on makes a new secret.
- The copy says the trade-off: with it on the host could read the page.

## Governance

Home and its pages govern by roles: an owner's device acts alone. An organization can require M of
N approver accounts (`session/log-governance.mjs`, Chronolog's quorum): Home offers it once after an
organization Home's setup and in **Approvals for access changes**, where pending proposals are
approved or withdrawn. While a quorum is set, a gated change (from a page, or from Home on a page)
becomes a proposal (`governed`).

## Trust

The host could name a key of its own as the inbox key. In the default mode it already vouches for
the account's devices (host-attested admission), so this adds no trust; nor does Home's keyring
being an owner, since the host can already attest an owner device. Central access is the one
addition: the host holds key material and could read the page, which is why it can be turned off.
Paranoid pages and Homes have no keyrings, no inbox and no central access.

## Removal

Removing `keyring:home` (Devices and access: **Disconnect from Home**) rotates the page's keys and
ends the link; removing `keyring:central` turns central access off; switching a page to paranoid
mode removes every keyring.
