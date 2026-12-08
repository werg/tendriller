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
   accounts on Home that hold a Home device (and Home's owner accounts, which its log names, with
   none; on an organization Home every account its roster gives a role), their Home role, the role
   it maps to on pages and their Home devices, and the pages Home links. A device's key is its own
   on each page (each page keeps its identity in its own store), so the page side is by account. Home publishes that list as a
   Chronolog delegation view and each linked page follows it (**Access through Home**, below).
   Removing a device in Home (`admission.removeHomeDevice`) removes it from Home; once its account has
   no device left on Home, Home publishes its list without the account at once, and pages that follow
   Home take its roles away. A page that does not follow Home has the account's devices removed one
   by one, as Home's keyring. On every page Home reaches it also removes the same device key (one key
   kept across pages: an agent's or a native app's). Delegation grants roles; the keyring and central
   access carry the keys.

## Access through Home

`session/log-home-delegation.mjs`, `server/src/home-delegation.ts`, Chronolog's
`chronolog-delegation-view/v1`.

- **Home publishes.** Home's Worker publishes its delegation view (`delegation`, entries
  `account:<accountId>` → `{ role }`) whenever its roster changes (`watchHomeDelegation`; a burst of
  changes is one cut; nothing is published when the list is unchanged; `homeDelegation.publish` /
  `homeDelegation.status`). Only an owner's or administrator's device can (`bind`). At most 256
  people (the strongest roles are kept beyond that).
- **Roles.** `PAGE_ROLE_OF`: a Home owner or administrator → `admin` on pages, a writer → `writer`,
  a reader → `reader`. A delegation never gives `owner`: the owner's account administers its pages
  through Home, and the device that created a page stays its owner. Keyrings, agents and devices
  without an account are not listed. The per-page override is the cap: a page follows Home up to
  `admin` by default, or lower (`homePages.follow(page, true, { maxRole })`).
- **Who is on the list.** On a Personal Home: every person's account holding a Home device, and
  Home's owner accounts with no Home device (an `owner` account role on Home's own log, which Home's
  administrators signed; that is its owner). Another account role with no device stays off the list.
- **An organization Home follows the host's roster.** A team's Home reads the host's roster of the
  team (`_tendril/log/roster`, `teamRoster` in `server/src/home-delegation.ts`: active members and
  their roster roles; any member of the team, or an agent that manages Home, may read it). An
  administrator's open Home device (`syncHomeRoster`, run as Home opens, every five minutes and on
  `homeRoster.sync`) sets each member's account role on Home's log from it (`ROSTER_HOME_ROLE`:
  owner or admin → `admin`, member → `writer`, billing → none; `PAGE_ROLE_OF` then maps them on to
  pages as for any Home role), and when the roster drops a member it takes the account role away
  (`account_role` with `role: null`), removes the member's Home devices as `removeHomeDevice` does,
  and publishes the list. Every account role on an organization Home is listed, device or not, so
  pages that follow Home give roster members their roles at first sign-in and drop a departed member
  with the next cut. Home's owner account roles stay Home's own decision. Until the host answers,
  Home publishes nothing (it cannot tell an organization Home from a Personal one), so an offline
  device never drops device-less members. A departure takes effect once an administrator's Home
  device is open (within five minutes while one is); until then the host already refuses the
  departed account's new sign-ins on team pages.
- **The trust this adds.** On an organization Home the host's roster, not only an on-log decision,
  drives page roles: whoever controls the host's team records (the host, or a team owner or
  administrator through it) can give any account up to administrator on every page that follows the
  team's Home, at most up to each page's delegation `maxRole`. A page that should not trust that
  lowers the cap (`homePages.follow(page, true, { maxRole: 'writer' })`) or stops following; a
  Paranoid page can do either, and its approvals still decide which devices join. Personal Homes add
  no such trust: nothing the host says lists anyone there.
- **Pages follow.** `linkPageToHome` (run by `openLogPage` on an administrator's device, given
  `homeLogId` in `log/page`) imports Home's view under `home` through the page's own host
  (`_tendril/log/home/*`, which forwards `genesisOf`, `readExportedView` and `takeoversOf` to Home's
  object) and delegates to it up to `admin`. A paranoid page follows too (no keyring needed). The
  page's log checks every cut against Home's sequencer signature. Turned off from Home's sheet
  (`homePages.follow(page, false)`, or unlinking the page), the import stays declared and the page
  stays off: opening it again does not turn following back on.
- **Team pages and agents.** A page a team owns follows the team's Home (`homeOfPage`: the team's
  `home_tendril_id`; Home's object answers its team's pages), as a personal page follows its
  owner's Personal Home. An agent that manages a page (`host:manage`, an administrator on its log)
  is told Home's log in its `log/page` and reaches it through its page API (`log/home/<method>`), so
  a page the agent opens follows Home at once, with no owner device. The host's central-access
  keyring does not do this: it is a key courier (it cannot declare an import or a delegation, which
  need `bind` and `admin`), and giving the host those roles would let it grant itself any role.
- **No staleness bound.** The delegation sets no `maxStalenessMs`. Home publishes only when its list
  changes and no Home device stays online to republish, so any bound would lapse everyone's roles on
  a quiet Home. Removals travel by push instead: the host moves pages at once, members as they open.
- **The host moves pages.** A following page subscribes with its Home's object. After Home
  publishes, Home's object tells each follower; the page's object reads Home's cut and relays it as
  its central-access keyring (a member may relay a cut), so a removal reaches the page with no
  device online. Paranoid pages and pages with central access off are moved by any member device as
  it opens (`followHomeDelegation`), and by an administrator's `refreshRoles`.
- **No default join role.** A page that follows Home sets `default_join_role` to none
  (`setDefaultJoinRole(null)`) in the same step: a signed-in device holds a role only from Home's
  list, its account's role on the page (the owner, agents), an organization group rule, an invite or
  its own approval. Devices that held the page's default role when following was turned on keep it
  as the page's own grant (admitted with that role), so turning following on takes nobody's access
  away. Turned off, the default comes back (the genesis's `writer`; Tendriller pages set no other),
  after the devices whose role Home's list took away are removed, so what Home took away stays away.
- **What a dropped account loses.** Everything Home's list gave it, on the page's own log: with the
  next cut its devices hold no role (Chronolog: a settled join whose sources give no role is no
  member), so nothing waits on an administrator and the host keeps no list of its own. The host's
  sign-in mirror (`member_account_ids`) follows the log's effective roles, so the account no longer
  opens the page by its plain URL either. An account the page names no other way that signs in (a
  guest link, a team or organization rule) asks to join: Home's sheet shows the request (its role is
  null: nothing names it) and lets it in with a role of its own. A page's own removal always wins.
- **Approvals inherit.** On a page that follows Home, approving a listed account's device without
  choosing a role approves it to inherit (`approveJoin(device, 'inherit')`): it holds what its
  account's sources give it, now and later, so its role follows Home's list. That is how a paranoid
  page's approvals keep following Home (paranoid trusts no host sign-in, `approval_scope: every`, so
  every device waits), and Home's own approval sheet does the same. An account nothing names gets a
  fixed role (`writer`, or the one chosen; `tendril page approve --inherit` forces inheriting).
- **Privacy.** Home's view is its roster. On Home's origin `readExportedView` and
  `proveExportedViewLookup` of the `delegation` view answer only Home's owner and the accounts the
  latest cut lists; pages read it through their host, which answers only pages that Home serves
  (their owner and a managing agent always, others while the page follows that Home, when its log
  holds the same grants anyway). Other exported views stay public.
- **Home's sheet.** **Access to connected pages** shows per page whether it follows Home's list, its
  cap, and as of which cut (and whether Home has published a later one), with **Follow Home's list** /
  **Stop following** (`homePages.access` `followsHome`, `homePages.follow`), and each join request
  with whether Home lists its account.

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
