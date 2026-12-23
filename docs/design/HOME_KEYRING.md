# Home as every page's keyring

Goal: in the default (non-paranoid) mode a new device of an account opens any of the account's
private pages with **nobody else online**: no agent program, no other device, no passkey. Paranoid
mode keeps none of what follows.

## The chain

1. **Home opens on a new device.** The account's sign-in opens Home through the recovery method the
   owner chose at first setup: **Automatic** (the account's copy, kept by the host and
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
   A page has one Home keyring, and the host's seal names it. The host stores a seal only while
   its seal still names the keyring the writer saw (`replaces`), so when the agent and the owner's
   browser link at once, one wins and the other adopts its keyring instead of admitting its own.
   Whenever the log's `keyring:home` members differ from the sealed one, any administrator device
   removes the others (each removal rotates the page keys, as every removal does). A sealed keyring
   that is not on the log yet is waited for briefly, since its device admits it right after
   sealing; one the log removed is replaced at once. Linking runs one call at a time per session.
   The Chronolog authority does not limit an account alias to one member: the seal, not the log,
   decides which keyring Home holds, and replacing a keyring admits the new one before removing
   the old, so the page always has one Home can reach.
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
   accounts on Home that hold a Home device with a role of Home's own (and Home's owner accounts,
   which its log names, with none), their Home role, the role it maps to on pages and their Home
   devices, and the pages Home links; on an organization Home also every member the team's roster
   gives a role, device or not, as Home's log imported the roster (`source: 'roster'`). A device's
   key is its own on each page (each page keeps its identity in its own store), so the page side is
   by account. Home publishes the people its own log names as a Chronolog delegation view and each
   linked page follows it (**Access through Home**, below); a team's pages follow the team's roster
   directly.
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
  `homeDelegation.status`). Only an owner's device can: pages take the list from the owners' devices
  Home's log names, so what an administrator changes on Home reaches them once an owner has Home open.
  When the list cannot go out, Home says so and names the pages that lag behind
  (`homeDelegation.failure`, `homeDelegation.behind`). It publishes only what changed (`{ set, removed }`). At most 100,000 people (Chronolog's
  `MAX_DELEGATION_GRANTS`; the strongest roles are kept beyond that).
- **Roles.** `PAGE_ROLE_OF`: a Home owner or administrator → `admin` on pages, a writer → `writer`,
  a reader → `reader`. A delegation never gives `owner`: the owner's account administers its pages
  through Home, and the device that created a page stays its owner. Keyrings, agents and devices
  without an account are not listed. The per-page override is the cap: a page follows Home up to
  `admin` by default, or lower (`homePages.follow(page, true, { maxRole })`).
- **Who is on the list.** Every person's account holding a Home device with a role Home's own log
  gives it, and Home's owner accounts with no Home device (an `owner` account role on Home's own
  log, which Home's administrators signed; that is its owner). Another account role with no device
  stays off the list, and so does a member whose Home role comes only from the team's roster: Home's
  view lists only what Home's log itself decides.
- **An organization Home follows the host's roster.** The host keeps one **team roster log** per
  team (`server/src/team-roster.ts`), next to Home's own log in the team Home's object (the same
  log service). Its only member is an identity the host derives from a per-team secret it keeps there,
  as it keeps central access's `keyring:central` secret. Whenever the team's roster changes (a
  member joins through an invite, leaves or is removed, changes role or expiry, the team or a
  member's account is deleted: `announceTeamRoster` in `server/src/teams.ts` and
  `server/src/accounts/data.ts`), the host publishes that log's delegation view (`roster`, entries
  `account:<id>` → `ROSTER_PAGE_ROLE`: owner or admin → `admin`, member → `writer`, billing → none,
  each expiring with its membership) and, before the change returns, moves every log that follows
  it (**The host moves pages**). An organization's Home and each page that follows it import the
  view under `roster` and delegate to it up to `admin` (`delegateToRoster`, set up by
  `linkPageToHome` alongside `home`; a page's cap applies as for Home), so a member holds its roster
  role on Home and on the team's pages at first sign-in, and a member who leaves loses it with the
  next cut, with no device online. `homeRoster` shows the members as Home's log imported them.
  A change is durable before it is announced: its D1 batch bumps the team's `roster_revision`, and
  Home's object records the revision each cut carries (`roster_published_revision`). One Home's
  object did not take (unreachable, failed) is retried with backoff (`roster_retry_at`, 15 seconds
  growing fourfold up to an hour): by the next request that touches the team, when a team page or
  the team's Home opens (`catchUpTeamRoster`, which also moves a page whose imported cut a push
  missed), and by the scheduled sweep (`retryTeamRosters`). Deleting a team keeps a tombstone
  (`team_roster_tombstones`) until the Home publishes the roster log's last, empty cut; the sweep
  retries it the same way, and the team's former Home also publishes it when it next opens.
- **Trust.** Unchanged: the host's roster already drove page roles. Whoever controls the host's team
  records (the host, or a team owner or administrator through it) can give any account up to
  administrator on an organization's Home and on every page that follows the team's roster, at most
  up to each log's delegation `maxRole`. The roster log changes who signs the cut (an identity the
  host keeps, not an administrator's Home device), not whose word it is. A page that should not
  trust that lowers the cap (`homePages.follow(page, true, { maxRole: 'writer' })`) or stops
  following; a Paranoid page can do either, and its approvals still decide which devices join.
  Personal Homes follow no roster: nothing the host says lists anyone there.
- **Pages follow.** `linkPageToHome` (run by `openLogPage` on an administrator's device, given
  `homeLogId` in `log/page`) imports Home's view under `home` through the page's own host
  (`_tendril/log/home/*`, which forwards `genesisOf` and `readExportedView` to Home's
  object) and delegates to it up to `admin`; given `rosterLogId` (a team's page, or the team's Home
  itself) it imports the roster's view under `roster` the same way (`_tendril/log/roster/*`). A
  paranoid page follows too (no keyring needed). The page's log checks every cut's signature by an
  exporter of the source log. Turned off from Home's sheet (`homePages.follow(page, false)`, or
  unlinking the page), both imports stay declared and the page stays off: opening it again does not
  turn following back on.
- **Team pages and agents.** A page a team owns follows the team's Home and roster (`homeOfPage`:
  the team's `home_tendril_id`; Home's object answers its team's pages), as a personal page follows
  its owner's Personal Home. An agent that manages a page (`host:manage`, an administrator on its
  log) is told Home's log and the roster log in its `log/page` and reaches them through its page API
  (`log/home/<method>`, `log/roster/<method>`), so a page the agent opens follows both at once, with
  no owner device. The host's central-access
  keyring does not do this: it is a key courier (it cannot declare an import or a delegation, which
  need `bind` and `admin`), and giving the host those roles would let it grant itself any role.
- **No staleness bound.** The delegations set no `maxStalenessMs`. Home and the roster publish only
  when their lists change, so any bound would lapse everyone's roles on a quiet Home. Removals travel
  by push instead: the host moves pages at once, members as they open.
- **The host moves pages.** A following page subscribes with its Home's object. After a new cut
  (Home's devices publish Home's; the host publishes the roster's), Home's object tells each
  follower, six at a time, with what changed since the previous cut; the page's object relays it
  as its central-access keyring in one fact (a member may relay a cut; the page's log checks it
  against the source's signed root), so a removal reaches the page with no device online. For the
  roster, Home's object first moves Home's own log the same way, and answers the roster change once
  every follower was told or after 10 seconds, the rest continuing after the answer. Moves are
  durable: before telling anyone, Home's object records every follower as behind the cut
  (`home_delegation_behind`), and clears a page once it reports the cut (or that it follows no
  more, or that its members move it). Its alarm retries the rest, six at a time, 15 seconds after
  and each time four times later up to an hour, until every follower is current. Paranoid pages and
  pages with central access off are moved by any member device as it opens
  (`followHomeDelegation`, `followRosterDelegation`), and by an administrator's `refreshRoles`.
- **No `@signed-in` grant.** A page that follows Home takes its `@signed-in` grant away in the
  same step: a signed-in device holds a role only from Home's list, its account's role on the page
  (the owner, agents), an organization grant (`org:<group>`), an invite or its own approval. Devices
  that held their role through the `@signed-in` grant when following was turned on keep it as their
  own grant, so turning following on takes nobody's access away. Turned off, the grant comes back (the genesis's `writer`; Tendriller pages set no other),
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
  holds the same grants anyway). The team roster log is read only through `_tendril/log/roster/*`:
  on the team's Home its active members and managing agents, on a team's page as Home's view
  (forwarded to Home's object, which answers only the team's pages); the generic log routes refuse
  every call that names it. Other exported views stay public.
- **Home's sheet.** **Access to connected pages** shows per page whether it follows Home's list (and
  the team's roster, `followsRoster`), its cap, and as of which cut (and whether Home has published a
  later one), with **Follow Home's list** / **Stop following** (`homePages.access` `followsHome`,
  `homePages.follow`, which on an organization's Home turns the roster on and off with it), and each
  join request with whether Home or the roster lists its account.

## Central access

The successor to Cloud Steward: the host keeps a keyring per private page log (Home included) and
delivers keys to new devices with nobody else online. On by default for non-paranoid pages, never on
paranoid ones (`server/src/central-access.ts`).

- The host makes a 32-byte secret per log lazily (DO key `central_access`) and offers the public
  keys the secret derives (`contract/keyring.mjs`, account `keyring:central`) to an owner's device
  in `log/page` (`centralAccess`), before the page has a log too. The device that makes the log
  admits it as a **key courier** with its wrap key in the log's first fact, the first keys sealed to
  it in the same request (`session/log-central-access.mjs` `firstCentralAccess`): the page never
  exists without them. Turned on later, an administrator device admits it (`syncCentralAccess`, run
  by `openLogPage`). Members seal it every epoch's keys; owner-only groups include it like the owner's other keyrings.
- After each authority change the host, as that keyring, seals the current keys to every member the
  group's policy admits that lacks them (`deliverCentralKeys`, `server/src/central-access.ts`): owner devices, invitees, and devices
  that joined with an open role.
- Turning it off (the owner: Home's card, a page's row in **Access to connected pages**, or
  `DELETE _tendril/log/central-access`) removes the keyring (rotating the keys) and the host forgets
  the secret; removing the keyring on the log does the same. Turning it on makes a new secret.
- The copy says the trade-off: with it on the host could read the page; on Home, also read the linked
  pages and act on them as their owner (Home's `access` group holds their `keyring:home` secrets).
- Choosing **Only I hold the key** does not turn it off: that choice covers Home's recovery key alone.

## Trusted contacts

A Personal Home's further recovery method, beside **Automatic** and **Only I hold the
key**: other Tendriller accounts the owner trusts, any M of N of whom restore Home on a new device.
It is Chronolog's guardian recovery on Home's log (`session/log-recovery.mjs`; any page log can use
it through `tendril admission recovery-*`).

- **A contact's key.** Each account that agrees to help has one guardian key, derived (Chronolog
  `deriveLogPrincipal`, info `tendriller/guardian/v1`) from a 32-byte secret its own Home keeps as a
  reserved entry of its owner-only `homeAccess` directory (`HOME_GUARDIAN_ENTRY`, beside the inbox
  key's), so it survives the helper's own device changes. Its Home publishes the public halves
  (`PUT _tendril/account/guardian-key`, table `guardian_keys`).
- **Choosing contacts.** The owner invites by email or by link (`homeGuardians.invite`,
  `POST _tendril/account/guardians/invite`; table `home_guardians`, a hashed one-time token, 30 days,
  email-bound invitations shown only to an account with that verified email). The invitee accepts in
  their own Home (`homeGuardian.accept`, or the `#guardian-invite=<token>` link), which makes their
  key first. Once enough accepted, **Turn on** (`homeGuardians.setup`) names the accepted contacts'
  keys on Home's log with M (two of three by default) and a day's delay; the setter's account (the
  owner's) becomes the guardians' account. Setup offers **Trusted contacts** next to the other two
  methods: it sends the invitations and keeps a passkey or recovery code until they accept.
- **What they hold.** Chronolog admits a fresh recovery keyring and Shamir-splits its secret among
  the contacts, each share sealed to the contact's ML-KEM key. The keyring holds the key groups the
  recovered device will hold (Home's administrator role and the owner account, so the owner-only
  `access` group too). Contacts never become members and never see Home's data.
- **Recovering.** A device that lost access (signed in as the owner, so the host's sign-in
  attestation goes with its request: `recovery.request`) shows a six-digit code, the contacts and
  when it is ready ("ready in 23 h; ask 2 of Ana, Ben and Chris to approve"). Each contact's Home
  lists the request ("Ana asks for your help getting back into their Home"), with the code, the
  remaining delay, **The codes match: approve** and **Not now**; the host leaves the contacts an
  account notice when the request appears. After the delay, M approvals reseal their shares to the
  device, which rebuilds the keyring, takes the role and adopts every key with nobody else online
  (`recovery.complete`), then opens Home and its linked pages as any device of the account. The
  request is on the log, so a reload resumes it; unanswered requests lapse a week after their ready
  time.
- **Cancelling.** Every live device of the account shows a pending request at the top of Home with
  **Cancel recovery** (`recovery.cancel`); the day's delay is for that.
- **The contacts' route.** A contact reaches the Homes it guards through its own Home's origin
  (`_tendril/account/guarding/<home>/log/<method>`, `server/src/home-guardians.ts`): the guarded
  Home's object answers only an accepted contact whose guardian key Home's log lists now, only the
  methods a non-member session needs to read the log's authority and public programs, and only a
  submitted fact signed by that key that asserts `recovery_share`. The log decides who guards it;
  Chronolog checks every share again.
- **Trust.** M colluding contacts with a host that signs a device in as the owner could recover
  Home once the delay passes, unless one of the owner's devices cancels. A Home whose owner keeps
  no live device and turned central access off relies on the contacts' honesty for that day. The
  host learns who guards whom, never a share.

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
addition: the host holds key material and could read the page (with Home's, act as an owner of every
linked page), which is why it can be turned off.
Paranoid pages and Homes have no keyrings, no inbox and no central access.

## Removal

Removing `keyring:home` (Devices and access: **Disconnect from Home**) rotates the page's keys and
ends the link; removing `keyring:central` turns central access off; switching a page to paranoid
mode removes every keyring.

### One of the person's own devices

**Remove from Home and all pages** (`homeRemoval.*`, `session/log-home-removal.mjs`) removes a device
of one's own everywhere. A device has another key on each page, so the host notes which browser holds
which key (`server/src/device-browsers.ts`: a random id per browser and account, told to the
account's person alone). The host's word only finds entries; the page's log decides. An entry without
an id, or with one that does not fit, is asked about, and nothing counts as done that is still on the log.

1. The account's sign-ins on that browser end, on other people's pages too, and the host refuses its
   keys on the person's pages from then on.
2. The device leaves Home, and Home's inbox key is made anew.
3. Page by page, five at a time, private pages with other people first: Home's new list, then the
   device and the invitations it made, then a new `keyring:home` in place of the old one. A page
   without that keyring is joined for the moment with a key of its own, marked `grp:home-visit`, which
   leaves in the same way whatever happens.

A page that approves every device is left to the person, with the way there. The record in Home's
private directory (`removals`) outlives a closed Home: the next opening goes on by itself, and what
could not be done stays listed with its reason and **Try again**. It costs about 15 to 20 requests a
page, once; nothing polls.
