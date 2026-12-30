# Decide the security scenario

Most Tendriller security settings are chosen once when the page's log is created and managed afterwards with a `tendril` command. The browser shows only simple decisions to people: approve or remove a device, accept an invite, recover with the Home recovery code or passkey. Complexity is the agent's job. Before `tendril page new` (or `tendril page init`), work out the app's security scenario, choose the settings below, and tell the person what you chose and why, in plain words ("Only you and people you invite can read this; if you lose every device, your Home recovery code opens it again").

See [Membership, admission and key groups](MEMBERSHIP.md) for the mechanics and [Authority and publications](AUTHORITY_AND_PUBLICATIONS.md) for the host's role.

## Decide the scenario

Ask (or infer from the request, then confirm) five things:

1. **Who reads?** Only the owner, invited people, a team with sub-groups, or anyone with the link?
2. **Who writes?** Same as readers, a smaller set, or strangers (guestbook)? Which writes need review?
3. **What must be private to a subset?** Notes for one project, one child's photos, an admin-only topic. These become key groups.
4. **What must become final?** Prices, ledger entries, published results, the reducer code itself. A command is final once an anchor statement from the log's settlement signers covers it (the page's host by default, or its owner and admin devices with `finality: 'owners'`). Only these genuine transactions should use the opt-in hook (`op.finalized()`, see [time and finality](TIME_AND_FINALITY.md)); ordinary views act on provisional state, and a write that reaches no signer within the backdating window is refused as `late`. Irreversibly freezing a reducer or a JSON path (seals) and closing history with a signed frontier or a quorum are not on the page log yet: limit who holds `bind` (owners and admins) instead, since only they change a topic's binding.
5. **What could an attacker or a removed member do?** Spam a public page, replay or backdate writes, keep reading after removal, lose every device, or impersonate the assistant.

Then pick the owner grant, Paranoid mode, open roles, groups, invites and recovery from the tables, and report the choice.

## Decision table

| App type | Roles and admission | Groups | Recovery |
| --- | --- | --- | --- |
| Personal journal | `--owner-grant admin`; paranoid mode if devices are shared | `"journal": {"members":["owner"],"agents":false}` when even the agent must not read it | Home recovery code or passkey |
| Team board | `--owner-grant writer`; invite teammates as `writer`, leads as `admin` | one declared group per sub-team (`account:` members) | A second admin or owner device |
| Public guestbook | `--access write` (signed-in visitors write as guests, without joining; `write-anonymous` for no sign-in, `read` for a read-only page; `tendril page guests` for topics and limits, `page ban` / `page withdraw` to moderate); the log is created public (`privateLog: false`) | none (log is public, not encrypted) | Not applicable (no private keys) |
| Booking / payments | `--owner-grant admin`; staff as `writer`; paranoid mode and an M-of-N quorum (`governance.setQuorum`) for access changes | optional finance group | Home recovery and a second admin |
| Family photos | invite relatives by email as `reader`, parents as `writer` | one key group per child or album (`account:` members) | Home recovery; a second owner or admin account |
| Shared house or family list | `page invite --email` for each person, `--role writer` | none | Any second admin device |

Pick the narrowest row that fits and adjust. Live signals (presence, live frames) go through the page's log service to the log's readers and never grant durable read or write.

### State verification

Every device verifies state itself: it folds the log's signed facts, in authored order (`(authorTime, factId)`), provisionally until an anchor statement makes them final. There are no host snapshots or history archives to trust, and no setting gives a checkpoint signer authority to assert state. A checkpoint is derived from facts the device already holds.

### Fuel tier

Every reducer call on a page log is metered, so a reducer that loops forever is rejected (`vm:fuel_exhausted`) the same way on every replica, and nothing waits behind it. This holds for every page and for open-write pages in particular (anyone's write runs on every visitor).

The page log has no fuel tier setting: the unmetered `trusted` tier is not on it. There is no **Skip this update** either (`admission.quarantine` is not ported): it existed to skip a write that an unmetered fold hung on.

## Surfaces

### Setup (agent-created page)

```sh
tendril page init <slug> [--access private|read|write|write-anonymous] [--owner-grant reader|writer|admin] [--paranoid]
```

`tendril page new --template NAME` takes the same flags. `--owner-grant` and `--paranoid` are applied when the agent creates the log; on a `--browser-first` page set them after the first open with `tendril page owner-grant` and `tendril page paranoid`.

History admission schedules and path seals (frozen or append-only JSON subtrees) are not on the page log, and neither are a signal-policy preset, a fuel tier, settlement consensus, an agent grant setting or a `multisig` authority.

In code: `initializePageData(context, { authority, ownerGrant, paranoid, groups, ... })` (`@tendriller/kit/helpers/page-data`) applies the settings above; `openLogPage` (`@tendriller/core/log-page`) takes `privateLog`, `topics` and `imports`.

`page paranoid` confirms its on-log change.

Key groups: declare them in the page's `tendril.json` `"groups"` by label, with members by person and role; they are fixed when the log is created (`page_groups_fixed`), and `tendril page groups <slug> [--apply]` reconciles later changes of who holds them ([Declared key groups](MEMBERSHIP.md#key-groups--declared-groups)). `tendril --page <slug> groups status|get <label>|add-member <label> <member>|remove-member <label> <member>` manage them afterwards. The log has no per-group key policy: `minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor`, `rotateOnRemove`, `distribution` and a group declaration's `policy` field are accepted but not applied, and a group rotates when a member leaves it.

### Key groups: who reads what

For each subset-private part of the page (question 3), declare a group and say it plainly to the person. A group `label` holds the topic called `label` and all below it:

| Need | Declaration | Say |
| --- | --- | --- |
| A journal only the person reads, not even their agent | `"journal": {"members":["owner"],"agents":false}` | "Only you can read your journal, on any of your devices. Your assistant cannot; the journal is set up the next time you open the page." |
| Stats shared with one other person | `"stats": {"members":["owner","account:<id>"]}` | "You, your assistant and Bob can read the stats." |
| Admin-only notes | `"admin-notes": {"members":["role:admin"]}` | "Only administrators can read these notes." |
| One sub-team's board | `"team-a": {"members":["account:<a>","account:<b>"]}` | "Only Ana and Ben (and their assistants) can read team A's board." |

Things to know and tell: every device of a selected account gets the key when it joins, with no extra step; removing a person (or narrowing the group) rotates the key, so they cannot read anything written afterwards, but they keep what they already had. With `"agents": false` the agent never holds the key: it cannot read, back up or repair that data, and changes to the group take effect on the owner's next visit. Any holder can pass the key on, so a group protects against people outside it, not against a member who shares. A topic that already exists for everyone cannot become private; use a new topic for the private data.

### Signal policy

The `writers`, `readers` and `open` signal-policy presets are not on the page log. On the page log, the log service relays signed live signals between the log's readers with their authenticated author. It keeps them in a bounded in-memory ring, never stores them, seals them under the page key on a private page, and pushes them over `_tendril/log/signals`. A signal never grants durable read or write. See [Application signals](APPLICATION_SIGNALS.md).

### Paranoid mode

One per-page switch turns off every optimization that trades security for speed:

- no automatic admission: the log's `admission_mode` is `approval` and its `approval_scope` is `every`, so no host-signed join attestation admits a device. Signed-in owner devices, attested agents, invite redemptions and org groups all wait for an administrator's approval, the owner's own account included;
- passkey keyrings are removed and cannot be set up (a keyring admits devices by itself);
- the owner saves a recovery code before it is switched on. It is the one keyring that stays: with it a device gets in as an owner with every other device off, once; then the owner makes the next code. Without a code or trusted contacts nobody can open the page once its approved devices are gone, the host included;
- there is no central access and no Home keyring, so the host never delivers keys;
- hosted MCP is refused (it is host-trusted; `paranoid_hosted_mcp`);
- each published file is authorized on every request (no 5-second grant cache);
- every fold is metered, as on every page log.

`tendril page paranoid <slug> on|off` (an administrator action; no value prints the state), the **Paranoid mode** checkbox in Devices and access, or `admission.paranoid(true)` in the page owner. `tendril page init <slug> --paranoid` or `tendril page new --paranoid` (`initializePageData({ paranoid: true })`) creates the page paranoid. It applies from the fact onward: members admitted before stay, so review them with `tendril page devices <slug>`. Any admitter may turn it on. Only one of the owner's own devices turns it off: an agent, a passkey keyring or another account's device cannot, and neither can the host.

The account setting **Paranoid mode for new pages** (dashboard settings) makes the host refuse any new page that is not paranoid, including pages agents create (`paranoid_required`); `tendril page new` applies it by itself. With it on, the dashboard, `tendril pages` and `tendril status` flag every page you take part in that is not paranoid, and such a page shows you a notice naming what it trades. Your preference is never written to any page log.

A compromised administrator agent still holds the data keys and can approve members. An agent's log role follows its host grant: an agent with `host:manage` is an admin, and an agent with any other grant is a key courier (it writes and delivers keys). Give an agent no `host:manage` where that matters.

### Admission, invites and devices

- `tendril page paranoid <slug> on|off`: off (default) auto-admits the owner's signed-in devices; on holds each for an administrator (see Paranoid mode).
- `tendril page owner-grant <slug> reader|writer|admin`: rights the owner's devices receive.
- `tendril page access <slug> private|read|write|write-anonymous` (MCP `page_access`): who reads and writes without an invite. `read` lets anyone read and makes a signed-in stranger a reader; `write` lets signed-in visitors write as guests (an account behind every write, and no device record per visitor); `write-anonymous` lets anyone write as a guest without signing in. Guests write commands only, within the page's guest topics and limits (`tendril page guests`, MCP `page_guests`); `tendril page ban` stops a key or an account and `tendril page withdraw` removes facts (MCP `page_moderate`). It is authority registers (open roles, default join role, guest writes), so it changes any time. A private (encrypted) page takes only `private`; to open one to everyone, publish a public copy of it. On `read`, a guest invited by a host share link joins as a reader too: invite with an on-log role (`tendril page invite --role writer`) to give a guest more.
- An agent's role is not a setting on the page log. The owner's devices set each granted agent's role from its host grant: `host:manage` makes it an admin, any other grant a key courier, and the devices of an agent whose grant is gone are removed. The agent that created the page keeps the owner role its genesis gave it.
- Each policy field (admission mode, approval scope, owner grant, open roles, account roles, invites, removals) is its own signed fact on the log's authority. Concurrent changes by administrators on different devices, even offline ones, merge field by field; for one field the later change wins.
- `tendril page invite <slug> --email ADDRESS | --open | --public [--max N] [--expires DAYS] [--role reader|writer|admin]` (or the devices view's invite form) prints a dedicated link `https://<service>/invite/<page-id>/<invite-id>#invite=<token>`; the token is the invite's secret seed and the invite id is the hash of its public key. Email and open invites admit one device, and `--public --max N` admits up to N. The page log holds the invite (role, uses, `expiresAtMs`) and refuses a redemption past the cap (`invite_exhausted`), after the expiry (`invite_expired`) or once revoked. An email binding stays off the log: the host keeps the address beside the invite id, and its invite route opens the page only for an account signed in with that address (`invite_email_mismatch`), checking the token, revocation, uses and expiry against the log first. The invitee's device then redeems the token on the log itself with the invite's role (no member needs to be online). Its join also carries the host's sign-in attestation, so the log knows whose device it is and the person's other devices get in, except where signing in would give more than the invite does: the host then refuses to attest the account (`invite_without_account`), so a reader invite never becomes the default writer role. Somebody invited as a reader to a page where signed-in people write therefore has one device per use of the invite. On a page that asks for approval, only an invite to write carries the account. The account that used an invite may open the page through it again; its other devices join as any device of a member account does.
- `tendril page revoke-invite <slug> <invite-id>` stops an invite.
- `tendril page devices <slug>`, `tendril page approve <slug> <public-key>`, `tendril page remove-device <slug> <public-key>` (removal always rotates the key; on a pending device it is a denial). MCP: `page_devices`, `device_approve`, `device_remove`, `account_remove`, `account_let_back_in`.
- **Trust statement: an account's new devices.** Once a device of an account is a member under that account, the page opens for the account's other devices by its plain URL, and they join by themselves with the host's attestation, nobody else online: with what the page gives the account by name, by a group or list it is in, or as signed in (`writer` by default). An invite gives its role to the device that accepts it. Where signing in gives less than that (an invite's `admin`, or any role on a page that follows a Home), a device of an administrator gives the role to the account by name (`nameInvitedAccounts`, `session/log-grants.mjs`): an invited administrator's own device as it accepts, for everybody else the next one that opens the page; until then the person's next device waits. The authority is the host-signed `accountId` plus the account's on-log membership. So whoever controls the account's sign-in gets its role on a new device, as with the owner's account and invites. Excluded: paranoid pages (each device needs an administrator's approval, at the account's role, after comparing fingerprints), agents, and removed keys. `tendril page remove-account <slug> <account-id>` removes the person: every device and role of the account goes, and the account stays out with any browser, whatever else would let it in, until `tendril page let-back-in <slug> <account-id>`. Removing one of several devices does not; removing the last one does. On a page open to everyone, a removed person can still do what anyone can without signing in. Somebody an owner removed, only an owner lets back in. On a page that follows Home's list, an owner removes them, or Home does.
- `tendril page passkey <slug> [status|account|page|off|remove]`: passkey unlock for the owner's own new devices (see below).

The person's browser shows only: approve or remove this device, accept this invite.

### Passkey unlock

A passkey lets the owner's new devices open a private attested page with no other device or agent online: the device unlocks a reader-only **keyring** member with the passkey and admits itself with exactly the owner grant ([Passkey unlock](PASSKEY_UNLOCK.md)). It is optional; browsers without WebAuthn PRF keep waiting for a member.

| Page | Passkey setting | Why |
| --- | --- | --- |
| Personal or single-owner page, team page | `account` (default) | One passkey opens all of the owner's pages; the broker on the service origin gives each page only its own derived secret. |
| Owner who does not want to trust the host-served broker, or a custom domain | `page` | A passkey for this page only, run by the page itself. |
| Paranoid or open page, or "new devices must wait for a person" | `off` | Paranoid mode removes keyrings anyway; open pages have none. |

Say it plainly: "With a passkey, your new devices open this page instantly. Anyone who has both your passkey and a sign-in to your account can let a device in, so treat the passkey like the account itself." Setting it up and removing it are one button in Devices and access; the agent chooses the setting with `tendril page passkey`.

### Recovery

The owner's access is recovered through Personal Home. Its recovery method (a recovery code, a synced passkey, or sign in and it opens) is a keyring on Home's log, so a new device of the account opens Home, and every private page links itself to Home so the device opens the page through it with no agent or other device online (`docs/design/HOME_KEYRING.md` in the repository; [Passkey unlock](PASSKEY_UNLOCK.md#home-authorization-and-encrypted-key-access)). Paranoid pages and approval-required Homes have no Home link and no account copy. Set recovery up before the person depends on the page.

Trusted contacts are a further Home recovery method: other Tendriller accounts the owner picks, any M of N of whom restore Home on a new device after a day's wait during which any of the owner's devices can cancel; they never see the data (Home settings, Recovery; `HOME_KEYRING.md` "Trusted contacts"). Any page log can name guardians the same way: `tendril admission recovery-setup '{"guardians":[{"publicKey":…,"wrapKey":…,"label":…}],"threshold":2}'`, then `recovery-request`, `recovery-approve <device>`, `recovery-cancel <device>`, `recovery-complete` and `recovery-status` (`kit/ui/trusted-contacts` `mountPageRecovery` shows it on the page). The guardians' keyring holds what the recovered device will hold, so set them up as deliberately as an administrator: M colluding guardians and a host that signs a device in as the account could recover it once the delay passes unless a device cancels.

### Seals, history schedule, and source settlement consensus

None of these is on the page log yet.

- **Seals.** There are no path seals (frozen or append-only JSON subtrees) and no seal on a page's own reducers. Two bindings are sealed: a protected repository's program ([protected merges](PROTECTED_MERGES.md)) and an effects program bound with `bindLogEffects`. After that nobody replaces that reducer. `tendril --page <slug> reducers inspect` lists each topic's bound module and program hash and any sealed action. A binding names its module by content address, and only holders of `bind` (owners and admins) change it; dry-run a risky write first with `tendril simulate`.
- **History admission schedules.** There are none: a page log's writes become final through its settlement signers' anchor statements, so there is no separate signed frontier to close.
- **Settlement consensus.** There is none on the page log. Replayable query witnesses are not on the page log either; sealed external effects are (see [state models](STATE_MODELS.md)).

### Hosted MCP

An assistant reaches a page in one of three ways: an assistant made the page, the owner connected it there, or the owner chose **All my pages** for it at sign-in. Home, team pages and Paranoid pages are never part of the first and third. Nor is a page that was once a Home (it still holds what Home held), or one whose owner turned central access off, which also ends the assistants that had come to it on their own. Taking an assistant off a page lasts over new sign-ins; a client that registered itself or named itself by a document cannot be told from the one taken off, so it then gets that page only when picked there. **Only pages I pick** keeps an assistant from pages that people made and did not connect it to. It does not cover a page that an assistant made: every assistant of the account may use that one, so take each off it that should not. Make a page that no assistant may ever read Paranoid. Connecting an assistant admits it as a member sealed to its OAuth grant's key, so it keeps reading after key rotations. Disconnecting removes it from the roster and rotates the key; an administrator device must be online to do that. See the [MCP agent guide](MCP_AGENT_GUIDE.md).

## Trust boundaries (say these plainly)

- **The host holds ciphertext of private data and encrypted UI payloads.** On private pages, application data, SQLite-CAS databases, Git `source`, and private releases and confidential branches (app files sealed under a key group's epoch key and published as ciphertext CAS nodes, with each branch's release record in the encrypted `[<group>/]tendriller.releases` topic) are encrypted under device-held epoch keys. The host's log service sequences and stores signed facts and ciphertext: it learns how many opaque objects a release has and their sizes, never file paths or plaintext. Reducer modules are public content on the log, on private pages too, so reducer code is not hidden from the host, and neither are programs and packages installed in the page's Chronolog OS, topic and group names, or the page's title, description and icon. It serves the shared generic boot shell and preloaded public dependencies (plus any optional `publicBranding` or explicit `publicAssets` the page opts into), and reads the log's public authority facts to serve releases and branches. Under device-held recovery the host stores ciphertext. Choosing account recovery explicitly gives the service an encrypted copy of the Home recovery secret and the ability to read content linked to that credential. Central access, on by default for pages that are not paranoid, keeps a keyring secret at the host so it can deliver keys to new devices; with it on, the host could read the page, and with it on for Home the host could also act as an owner of every page linked to Home, whose keyring secrets Home keeps. The owner turns it off, for Home and for each page, from Home or with `DELETE _tendril/log/central-access`. (Legacy or explicit `publication: 'public'` pages still store plaintext HTML/JS in R2, where server-side `scanContent()` applies.)
- **Hosted MCP is host-trusted, never blind.** The host runs the page in RAM with the assistant's keys, and the server seals each grant's wrap key under its own signing key. Tell the person that opting a page into hosted MCP lets the host operator read it while connected. While the assistant subscribes to page messages, the server also opens new messages with its central access key to see whether they are for it; the event it sends carries no content. Prefer a local agent for sensitive pages (and note that Paranoid Mode refuses Hosted MCP).
- **A removed member keeps what they already synced.** Removal plus key rotation protects only data written afterwards. Rotate before writing anything the removed person must not see; key disclosure cannot be undone. An honest removed browser does delete its own copy: once the log's `revoke_device` for its key reaches it, the page wipes that device's keys, journal, view snapshots, in-memory private SW mounts, and saved releases and shows a removal page. A modified or offline browser need not, so never rely on the wipe for secrecy.
- **Published public shell files are checked once per visit.** A page's immutable public publication files (its shared boot shell and public dependencies, not its data or encrypted UI) are authorized once per visit and version, then served for up to 5 s without a new check. A revoked session may read already-granted immutable files of the same version for up to 5 s; documents, encrypted blobs, data and sync are checked on every request.
- **An expired sign-in keeps the device copy.** When only the host session lapsed (a sign-in redirect or 401), the saved release and local data keep working with a "Sign in to sync" notice; the host still authenticates every request, so nothing new is granted. A page that is unavailable or gone (403, 404, 410) drops its saved release. See [local-first page loading](LOCAL_FIRST.md).
- **Sign-out offers removal.** Page options → **Sign out** ends this browser's page session and keeps the device copy; **Sign out and remove this page's data from this device** also wipes it, for shared computers. Neither signs the account out of the service itself.
- **The host sees public control state and the public shell layer.** Membership, roles, invites, group policies and key-group structure are facts on the log's authority and are public on the log, along with the public releases, routes and branch read policies, sign-in/account metadata, sync timing, and any public shell assets/branding the page publishes. Group and topic names are public on the log too (contents are not), so name them accordingly. An invite's email address never goes on the log: the host keeps it beside the invite id.
- **First-visit browser trust.** Like every web app, the browser trusts the host on first visit to serve the shared open-source boot shell and Service Worker. Moving bespoke HTML and app code into the encrypted layer means private pages boot from one auditable generic shell instead of per-page server-rewritten HTML, and every decrypted file is checked against its SHA-256 in the signed private release (whose files rebuild its `treeRoot`) before execution. A member removed from a key group keeps the epoch keys it held, so it can still read releases published before its removal. A release published after the rotation is sealed under the new epoch key, which a removed member cannot derive.
- **Invite links carry a secret in the URL fragment** (`#invite=...`), which browsers do not send to servers. Treat the link like a password: use `--email` binding, `--max`, and `--expires` for anything sensitive, and `revoke-invite` if it leaks.
- **Signals are ephemeral** presence and live frames. The log service relays them between the log's readers, never stores them, and they are not part of durable history.
- **State is verified by the device itself.** Every device folds the log's signed facts and checks every signature; there are no host snapshots to accept. An administrator signature authenticates its author and cannot assert computed state.
- **A passkey is a key to the page.** The keyring's secret exists only while the passkey is used; nothing stores it. Whoever holds the synced passkey (the passkey provider's account) and a sign-in to the owner's account can let a device in and read every epoch sealed to the keyring. A host that serves malicious page or broker code during a passkey prompt could capture the keyring secret, the same first-visit trust every page already places in the host. With the account-wide passkey, that broker code sees a secret that opens every page; choose `page` scope if that matters. Removing a lost device does not remove the passkey on it: remove **Passkey unlock** too (it rotates), then set up a new passkey. A stolen sign-in still gets an owner device admitted by an online agent, with or without a passkey; paranoid mode is the protection against that.
- **Public pages are public.** A page whose log is created with `privateLog: false` is unencrypted, and `--access read|write|write-anonymous` lets anyone with the link read it (and signed-in accounts, or anyone, write it); mount `mountGovernanceBanner` so visitors understand that.
- **Org-group branch reads trust the host's group attestation, and lag membership.** A branch with `read.groups` (`tendril source branch access <branch> '{"read":{"mode":"restricted","groups":["github-team:acme/eng"]}}'`) serves members whose host-signed attestation names the group; the host attests only groups the page's policies name, so other memberships stay off the public log. Once a membership ends, the host serves the branch to that account no more: at once with the organization's GitHub webhook, otherwise at its next GitHub sign-in or 30 days after the last one. Use it for UI routing; protect the data itself with a key group when a departure must be immediate.
- **Public Published Branch Views vs. Encrypted Confidential Branches.** Host-routed public branch views (`P~<branch>/` over the log's `release`, `route` and `branch_policy` registers) are a UI/workflow boundary, NOT cryptographic confidentiality: any member with the default epoch key can sync default-group records outside the branch UI. For **cryptographic branch confidentiality** (hiding branch names, UI code, and records from both the host and non-members), publish the branch as a private release under a declared key group (`--group <groupId>`; its record lives in the group's encrypted `[<group>/]tendriller.releases` topic, and the data in the group's own domain), routed client-side via `#~<branch>`. A branch of a declared group is invisible to devices outside it.

## Checklist before delivery

1. Questions answered and the choice stated to the person, with the reason.
2. Genesis options and CLI commands recorded in the page source (README or setup notes) so a later agent can reproduce them.
3. Recovery configured when the page holds private data.
4. Test the real flows in the browser: invite accept, device approve and remove, opening the page on a new device with the Home recovery method, and (if used) an assistant connect and disconnect.
