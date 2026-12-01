# Decide the security scenario

Every Tendriller security feature is declared once at setup (genesis) and managed with a `tendril` command. The browser shows only simple decisions to people: approve or remove a device, accept an invite, request or approve recovery. Complexity is the agent's job. Before `npm run init`, work out the app's security scenario, choose the settings below, and tell the person what you chose and why, in plain words ("Only you and people you invite can read this; if you lose every device, two of your three trusted contacts can restore access").

See [Membership, admission, seals and key groups](MEMBERSHIP.md) for the mechanics and [Authority and publications](AUTHORITY_AND_PUBLICATIONS.md) for the host's role.

## Decide the scenario

Ask (or infer from the request, then confirm) five things:

1. **Who reads?** Only the owner, invited people, a team with sub-groups, or anyone with the link?
2. **Who writes?** Same as readers, a smaller set, or strangers (guestbook)? Which writes need review?
3. **What must be private to a subset?** Notes for one project, one child's photos, an admin-only topic. These become key groups.
4. **What must become final?** Prices, ledger entries, published results, the reducer code itself. These get `$seals` and a history schedule.
5. **What could an attacker or a removed member do?** Spam a public page, replay or backdate writes, keep reading after removal, lose every device, impersonate the assistant, or forge a snapshot of the page's state.

Then pick the admission preset, key policy, groups, seals, history schedule, signal policy, snapshot trust and recovery from the tables, and report the choice.

## Decision table

| App type | Admission preset | Key policy | Groups | Seals | History schedule | Signal policy | Recovery |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Personal journal | `attested`, `--owner-grant admin`, paranoid mode if devices are shared | `minSuite: 'xwing'` (post-quantum floor), `hideEnvelopeAuthor: true`, bucket padding | `"journal": {"members":["owner"],"agents":false}` when even the agent must not read it | optional: seal the reducer once stable | `open` | `writers` | Trusted contacts (M-of-N) |
| Team board | `attested`, `--owner-grant writer`; invite teammates as `writer`, leads as `admin` | defaults; `rotateOnRemove` stays on | one declared group per sub-team (`account:` members) | seal reducers after review | `open` | `writers` | Two admins hold recovery |
| Public guestbook | `open` (`--authority open`); read-only pages use `openWrite: false` | none (log is public, not encrypted) | none | seal the moderation reducer and `$admission` paths | `open` | `open` | Not applicable (no private keys) |
| Booking / payments | `attested` or `multisig` for membership changes | `minSuite: 'xwing'` | optional finance group | `--seals` on reducers; `append-only` ledger paths | `member-quorum` (`threshold: 2`, `scope: 'admission:attest'`) | `writers` | Trusted contacts and 2 admins |
| Family photos | `attested`; invite relatives by email as `reader`, parents as `writer` | defaults with padding | one key group per child or album (`account:` members) | none needed | `open` | `readers` | Social recovery with relatives |
| Shared house or family list | `attested`; `page invite --email` for each person, `--role writer` | defaults | none | none | `open` | `writers` | Any second admin device |

Pick the narrowest row that fits and adjust. Signal policy controls only ephemeral presence and live frames; it never grants durable read or write.

### Snapshot trust

A new device can skip replaying the whole history by adopting a snapshot bundle another member sealed. `$admission.snapshotTrust` decides whose bundles it adopts without replay:

| Page | Snapshot trust | What it means |
| --- | --- | --- |
| Personal or single-owner page (journal, one person's devices and agent) | `administrators` (default for new pages) | Fast cold start. A bundle sealed by a member who was an administrator at its frontier is used as is, without waiting for a replay. Devices that hold the covered operations replay them in the background and discard a bundle that does not match. The host serves it only while its sealer is still an administrator. |
| Multi-party page with members you do not fully trust (team board, family list, invited people) | `verify` | The bundle is adopted provisionally: reads are served at once and a background replay checks it. A bundle the replay disproves is discarded. |
| High assurance (booking, payments, anything audited) | `none`, or paranoid mode | Another device's bundle is never adopted. The device replays history before it reads, so a first visit to a large page is slow. |

The trade-off, in plain words: trusting administrators' snapshots means trusting them not to forge state, including content attributed to other people. A forged administrator bundle is caught only on devices that hold the operations it covers (they replay them in the background) or that call `session.auditSnapshot()`; a cold device that never fetches them reads the forged state. Keep `administrators` only when the administrators are the person and their own devices and agent; pick `verify` for pages with other administrators.

Administrators write the checkpoints the host serves (the owner's agent first): a device writes one only when a cold visitor's replay would cost clearly more than its upload, waits a random delay scaled by the online administrators, and stands down when the host already holds a newer one. The host accepts at most one per page per 5 minutes.

When a replay or an audit disproves a bundle, the session discards it, re-derives the state from signed operations and never adopts it again. Devices and access then shows a security notice: "A snapshot from <member> did not match the page's history and was discarded." Diagnostics report a `SNAPSHOT_REJECTED` finding. Ask who controls that member and consider removing it.

### Fuel tier

Every reducer call runs under a fuel budget, so a reducer that loops forever is rejected (`vm:fuel_exhausted`) the same way on every replica. A new page picks its tier at genesis with `fuel`:

| Tier | What runs unmetered | When to choose it |
| --- | --- | --- |
| `metered` (default) | Nothing. Every binding runs under genesis `limits.maxFuel` (200,000 ticks by default, minutes of worst-case CPU per call). | Every page unless you have a reason: a runaway call is rejected deterministically everywhere. Required for open-write pages in practice (anyone's op runs on every visitor). |
| `trusted` (opt-in) | The standard control bindings (`$admission`, `$keys`, `$reducers`, `$seals`, `$publications`, ...), as native jets, and the page's own reducer modules and packages pinned at genesis (listed on `$reducers.unmetered`). Code added later, imported third-party code and direct-hash bindings stay metered. | A members-only page whose code is entirely your own and whose calls legitimately exceed the budget. Risk: a reducer that loops hangs every replica until an administrator skips the op (below); never choose it for open-write pages or code you did not write. Not allowed on paranoid pages. |

Unmetered code keeps its deterministic memory and stack limits; only the fuel count is gone. If it hangs, a local watchdog (30 s) stops it on that device. The op gets no outcome, later ops wait behind it, and `session.status.stuck` names it (`opId`, `topic`, `method`). Devices and access shows "A data update is stuck; an administrator can skip it." An administrator's **Skip this update** (`admission.quarantine`, which calls `session.quarantine(opId)`) authors a `$reducers` quarantine just before the op. Every replica then records the op as `quarantined` without evaluating it, and later ops resume. Fix the reducer before more such ops arrive.

## Surfaces

### Setup (agent-created page)

```sh
npm run init -- <slug> [--authority attested|multisig|open] [--owner-grant reader|writer|admin] \
  [--admission-schedule JSON] [--seals JSON] [--signal-policy writers|readers|open] \
  [--snapshot-trust verify|administrators|none] [--fuel metered|trusted] [--paranoid]
```

`tendril page new --template NAME` takes the same flags, including `--fuel trusted` (opt-in).

In code: `openPageGenesis({ authority, ownerGrant, admissionSchedule, seals, keysPolicy, signalPolicy, snapshotTrust, fuel, paranoid, ... })` or `createPageGenesis({ ..., fuel: 'metered' })` from `@tendriller/core/admission`.

`tendril page snapshot-trust <slug> [verify|administrators|none]` changes snapshot trust later (an administrator action); with no value it prints the current mode. After a change the command reads the mode back and prints `confirmed: true`; when the page did not take it (a page created with an older kit pins a `chronolog/admission` module that rejects `setSnapshotTrust` as `unknown_action` or ignores it) it exits non-zero with `error.code: "snapshot_trust_unsupported"`, the pinned and current module refs, and a `hint` for re-pinning the standard module (`tendril --page <slug> reducers set '{"imports":{"chronolog/admission":"cas:sha256-…"}}'`; earlier ops keep their outcome). `page signals` and `page paranoid` confirm the same way (`signal_policy_unsupported`, `paranoid_unsupported`). In the page owner, `admission.snapshotTrust` does the same. `session.auditSnapshot()` waits for (or runs) the background replay of the history a trusted bundle covers and compares (`confirmed`, `rejected`, `incomplete` or `none`); `session.status.snapshotTrusted` is true until that replay settles.

Key policy of the default group (`minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor`, `rotateOnRemove`, `distribution`): genesis option `keysPolicy`. Key groups: declare them in the page's `tendril.json` `"groups"` by label, with members by person and role, and `tendril page init` / `sync-template` / `tendril page groups <slug> [--apply]` reconcile them ([Declared key groups](MEMBERSHIP.md#declared-key-groups-by-person-and-role)). A group's `policy` field sets its own key policy. `tendril --page <slug> groups status|get <label>|add-member <label> <member>|remove-member <label> <member>` manage them afterwards.

### Key groups: who reads what

For each subset-private part of the page (question 3), declare a group and say it plainly to the person:

| Need | Declaration | Say |
| --- | --- | --- |
| A journal only the person reads, not even their agent | `{"members":["owner"],"agents":false,"topics":["journal"]}` | "Only you can read your journal, on any of your devices. Your assistant cannot; the journal is set up the next time you open the page." |
| Stats shared with one other person | `{"members":["owner","account:<id>"],"topics":["stats"]}` | "You, your assistant and Bob can read the stats." |
| Admin-only notes | `{"members":["role:admin"],"topics":["admin-notes"]}` | "Only administrators can read these notes." |
| One sub-team's board | `{"members":["account:<a>","account:<b>"],"topics":["team-a"]}` | "Only Ana and Ben (and their assistants) can read team A's board." |

Things to know and tell: every device of a selected account gets the key when it joins, with no extra step; removing a person (or narrowing the group) rotates the key, so they cannot read anything written afterwards, but they keep what they already had. With `"agents": false` the agent never holds the key: it cannot read, back up or repair that data, and changes to the group take effect on the owner's next visit. Any holder can pass the key on, so a group protects against people outside it, not against a member who shares. A topic that already exists for everyone cannot become private; use a new topic for the private data.

### Signal policy

| Preset | Who may publish signals |
| --- | --- |
| `writers` (default) | Members who can write. |
| `readers` | Any reader. |
| `open` | Anyone; use for public pages. |

Each preset is a fixed list of on-log role rules (`writer`, `reader` or `*`), so it applies to new members at once without anyone rewriting it. In every preset, `agent/*` topics (agent streams, presence and RPC replies) are accepted only from agent members, except the two that viewers send to agents: `agent/presence/ping` and `agent/rpc/req`. The protocol enforces this: every peer drops an `agent/*` signal from a human member, so clients do not need to filter. `tendril page signals <slug> [writers|readers|open]` sets the preset; with no argument it prints the current one. See [Application signals](APPLICATION_SIGNALS.md).

### Paranoid mode

One per-page switch turns off every optimization that trades security for speed:

- no snapshot is trusted (`snapshotTrust: 'none'`): every device replays the history itself, and the host stores and serves no app or control bundle;
- no automatic admission: signed-in owner devices, attested agents, invite redemptions and org groups all wait for an administrator's approval;
- passkey keyrings are removed and cannot be set up (a keyring admits devices by itself);
- hosted MCP is refused (it is host-trusted);
- each published file is authorized on every request (no 5-second grant cache);
- page reducers are metered (`$reducers.unmetered` is cleared; standard modules stay native).

`tendril page paranoid <slug> on|off` (an administrator action; no value prints the state), the **Paranoid mode** checkbox in Devices and access, or `admission.paranoid(true)` in the page owner. `tendril page new --paranoid` (or `openPageGenesis({ paranoid: true })`) creates the page paranoid. It applies from the op onward: members admitted before stay, so review them with `tendril page devices <slug>`. Turning it off is an administrator op that every replica accepts only from one of the owner's own devices: an administrator whose recorded host attestation names an account the page admits (`accounts`), with subject `device`. An agent, a passkey keyring or another account's device gets `paranoid_downgrade_forbidden`, and so does changing the host key or the admitted accounts while the mode is on. The host refuses such an op too and never relays it. A device admitted without an attestation (the creator of a browser-first page) records its own when it turns paranoid mode on or off.

The account setting **Paranoid mode for new pages** (dashboard settings) makes the host refuse any new page that is not paranoid, including pages agents create (`paranoid_required`); `tendril page new` applies it by itself. With it on, the dashboard, `tendril pages` and `tendril status` flag every page you take part in that is not paranoid, and such a page shows you a notice naming what it trades. Your preference is never written to any page log.

A compromised administrator agent still holds the data keys and can approve members, so keep agents non-administrators (`--agent-grant writer`) where that matters.

### Admission, invites and devices

- `tendril page paranoid <slug> on|off`: off (default) auto-admits the owner's signed-in devices; on holds each for an administrator (see Paranoid mode).
- `tendril page owner-grant <slug> reader|writer|admin`: rights the owner's devices receive.
- `tendril page agent-grant <slug> reader|writer|admin`: rights the owner's attested agents receive (default `writer`, which also publishes). Any member admits an attested agent with exactly this grant; `admin` makes attested agents administrators. The agent that created the page is its administrator from genesis.
- Each policy field (mode, owner grant, agent grant, host key, accounts, invites, removals) is its own signed action. Concurrent changes by administrators on different devices, even offline ones, merge field by field; for one field the later change wins.
- `tendril page invite <slug> --email ADDRESS | --open | --public [--max N] [--expires DAYS] [--role reader|writer|admin]` prints a dedicated link `https://<service>/invite/<page-id>/<invite-id>#invite=...`. Email and open invites admit one member, and `--public --max N` admits up to N. The page itself counts uses and enforces expiry (`expiresAtMs` on the log): it refuses a further admission by a non-administrator past the cap (`invite_exhausted`) or authored at or after the expiry (`invite_expired`). The host also refuses both early. The invitee signs in, the host checks the binding and expiry, and an online member (reader, writer or admin) admits them automatically with the invite's role. In paranoid mode they stay pending for an administrator.
- `tendril page revoke-invite <slug> <invite-id>` stops an invite.
- `tendril page devices <slug>`, `tendril page approve <slug> <public-key>`, `tendril page remove-device <slug> <public-key>` (removal always rotates the key; on a pending device it is a denial). MCP: `page_devices`, `device_approve`, `device_remove`, `account_remove`.
- **Trust statement: an account's new devices.** Once any device of an account is a member, the account holds that role: a new device of the same account (subject `device`) that the host attests for it is admitted by any online member with the role of the account's highest-ranked member device, never higher, and the page opens for it by its plain URL. The authority is the host-signed `accountId` plus the account's on-log membership; the admitting member cannot forge either. So whoever controls the account's sign-in gets its role on a new device, as with the owner's account and invites. Excluded: paranoid pages (each device needs an administrator's approval, at the account's role, after comparing fingerprints), agents, and removed keys. `tendril page remove-account <slug> <account-id>` removes every device of the account and ends the role; removing one device does not.
- `tendril page passkey <slug> [status|account|page|off|remove]`: passkey unlock for the owner's own new devices (see below).

The person's browser shows only: approve or remove this device, accept this invite.

### Passkey unlock

A passkey lets the owner's new devices open a private attested page with no other device or agent online: the device unlocks a reader-only **keyring** member with the passkey and admits itself with exactly the owner grant ([Passkey unlock](PASSKEY_UNLOCK.md)). It is optional; browsers without WebAuthn PRF keep waiting for a member.

| Page | Passkey setting | Why |
| --- | --- | --- |
| Personal or single-owner page, team page | `account` (default) | One passkey opens all of the owner's pages; the broker on the service origin gives each page only its own derived secret. |
| Owner who does not want to trust the host-served broker, or a custom domain | `page` | A passkey for this page only, run by the page itself. |
| Paranoid, multisig or open page, or "new devices must wait for a person" | `off` | Paranoid mode removes keyrings anyway; multisig and open pages have none. |

Say it plainly: "With a passkey, your new devices open this page instantly. Anyone who has both your passkey and a sign-in to your account can let a device in, so treat the passkey like the account itself." Setting it up and removing it are one button in Devices and access; the agent chooses the setting with `tendril page passkey`.

### Recovery

`tendril --page <slug> admission recovery-setup '{"threshold":2,"guardians":[...]}'`, then `recovery-request`, `recovery-approve <requestId>`, `recovery-status` (and `recovery-complete` on the new device). The browser side uses `docs/tutorial/shared/helpers/social-recovery.mjs` (`setupTrustedContacts`, `mountRecoveryPanel`). A threshold of guardians must approve before the new device becomes an administrator, so choose guardians the person trusts with full access. Set it up before the person depends on the page.

### Seals and history schedule

- `--seals '{"reducers":["notes"],"paths":[...]}'` at init, or `tendril --page <slug> seals seal <json> --operation ID`. Irreversible: sealing a reducer ends live evolution for that topic. Dry-run first with `tendril simulate`. `tendril seals` inspects.
- `--admission-schedule '{"kind":"member-quorum","threshold":2,"scope":"admission:attest"}'` (or `signed-frontier`, `threshold-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`). Closing checkpoints need real signers online: exercise `tendril --page <slug> admission notarize` before promising finality. History schedules never order operations and never block local saving.

### Hosted MCP

Connecting an assistant admits it as a member sealed to its OAuth grant's key, so it keeps reading after key rotations. Disconnecting removes it from the roster and rotates the key; an administrator device must be online to do that. See the [MCP agent guide](MCP_AGENT_GUIDE.md).

## Trust boundaries (say these plainly)

- **The host is blind to private data, app reducers, and encrypted UI payloads.** On private pages, application data, SQLite-CAS databases, Git `source`, application reducers/schemas (`chronolog.reducers.<group>`), private reducer/path seals (`chronolog.seals.<group>`), and private releases & confidential branches (`chronolog.publications.<group>` and the group content its files name) are encrypted under device-held epoch keys. The host keeps a private release's ciphertext only while public `$publications` retains it: it learns how many opaque objects a release has and their sizes, never paths, branch names or plaintext. The host relays ciphertext, serves the shared generic boot shell and preloaded public dependencies (plus any optional `publicBranding` or explicit `publicAssets` the page opts into), and replays only public `$*` control topics (`$admission`, `$keys`, `$seals`, `$reducers`, `$publications`). It never holds epoch keys or private plaintext at rest. (Legacy or explicit `publication: 'public'` pages still store plaintext HTML/JS in R2 and public `$reducers`, where server-side `scanContent()` applies.)
- **Hosted MCP is host-trusted, never blind.** The host runs the page in RAM with the assistant's keys, and the server seals each grant's wrap key under its own signing key. Tell the person that opting a page into hosted MCP lets the host operator read it while connected. Prefer a local agent for sensitive pages (and note that Paranoid Mode refuses Hosted MCP).
- **A removed member keeps what they already synced.** Removal plus key rotation protects only data written afterwards. Rotate before writing anything the removed person must not see; key disclosure cannot be undone. An honest removed browser does delete its own copy: once the on-log removal of its key is confirmed by two completed host syncs, the page wipes that device's keys, journal, view snapshots, in-memory private SW mounts, and saved releases and shows a removal page. A modified or offline browser need not, so never rely on the wipe for secrecy.
- **Published public shell files are checked once per visit.** A page's immutable public publication files (its shared boot shell and public dependencies, not its data or encrypted UI) are authorized once per visit and version, then served for up to 5 s without a new check. A revoked session may read already-granted immutable files of the same version for up to 5 s; documents, encrypted blobs, data and sync are checked on every request.
- **An expired sign-in keeps the device copy.** When only the host session lapsed (a sign-in redirect or 401), the saved release and local data keep working with a "Sign in to sync" notice; the host still authenticates every request, so nothing new is granted. A page that is unavailable or gone (403, 404, 410) drops its saved release. See [local-first page loading](LOCAL_FIRST.md).
- **Sign-out offers removal.** Page options → **Sign out** ends this browser's page session and keeps the device copy; **Sign out and remove this page's data from this device** also wipes it, for shared computers. Neither signs the account out of the service itself.
- **The host sees public control state and the public shell layer.** Membership, policy, and key-group structure (`$admission`, `$keys`, `$seals`, `$publications`) are public on the log, along with sign-in/account metadata, sync timing, and any public shell assets/branding the page publishes. Member emails are stored only as salted digests, never plaintext. Key groups use opaque 64-hex ids so group labels do not leak, and application topic names/schemas stay inside encrypted `chronolog.reducers.<group>` (never public `$reducers`) on new private pages.
- **First-visit browser trust.** Like every web app, the browser trusts the host on first visit to serve the shared open-source boot shell and Service Worker. Moving bespoke HTML and app code into the encrypted layer means private pages boot from one auditable generic shell instead of per-page server-rewritten HTML, and every decrypted file is checked against its SHA-256 in the signed private release (whose files rebuild its `treeRoot`) before execution. A member removed from a key group keeps the epoch keys it held, so it can still read releases published before its removal; the agent program republishes the current release under the rotated epoch, and that release and later ones stay closed to it.
- **Invite links carry a secret in the URL fragment** (`#invite=...`), which browsers do not send to servers. Treat the link like a password: use `--email` binding, `--max`, and `--expires` for anything sensitive, and `revoke-invite` if it leaks.
- **Signals are ephemeral** presence and live frames, authorized by the signal policy and not part of durable history.
- **Snapshot trust decides who can shortcut history.** With `administrators` (the default for new pages), an administrator could forge state, including content that looks written by someone else, until an audit catches it; administrator devices and the agent audit trusted bundles in the background when idle. With `verify` a forged snapshot is caught by replay and discarded with a notice. With `none` (and in paranoid mode), nothing is trusted and first visits replay everything.
- **A passkey is a key to the page.** The keyring's secret exists only while the passkey is used; nothing stores it. Whoever holds the synced passkey (the passkey provider's account) and a sign-in to the owner's account can let a device in and read every epoch sealed to the keyring. A host that serves malicious page or broker code during a passkey prompt could capture the keyring secret, the same first-visit trust every page already places in the host. With the account-wide passkey, that broker code sees a secret that opens every page; choose `page` scope if that matters. Removing a lost device does not remove the passkey on it: remove **Passkey unlock** too (it rotates), then set up a new passkey. A stolen sign-in still gets an owner device admitted by an online agent, with or without a passkey; paranoid mode is the protection against that.
- **Public pages are public.** With `--authority open` the log is unencrypted; mount `mountGovernanceBanner` so visitors understand that.
- **Org-group branch reads trust the host's group attestation, and lag membership.** A branch with `read.groups` (`tendril source branch-policy <slug> <branch> --read restricted --read-groups github-team:acme/eng`) serves members whose host-signed attestation names the group; the host attests only groups the page's policies name, so other memberships stay off the public log. A departure takes effect when an online administrator submits the refreshed attestation (seconds after a GitHub webhook; up to the 30-minute GitHub org sync otherwise). Use it for UI routing; protect the data itself with a key group when a departure must be immediate.
- **Public Published Branch Views vs. Encrypted Confidential Branches.** Host-routed public branch views (`P~<branch>/` over `$publications`) are a UI/workflow boundary, NOT cryptographic confidentiality: any member with the default epoch key can sync default-group records outside the branch UI. For **cryptographic branch confidentiality** (hiding branch names, UI code, schemas, and records from both the host and non-members), publish the branch as an encrypted two-layer release under a Chronolog Key Group (`chronolog.publications.<groupId>` + `chronolog.reducers.<groupId>` + `g.<groupId>.<topic>`), routed client-side via `#~<branch>` or encrypted `routes`.

## Checklist before delivery

1. Questions answered and the choice stated to the person, with the reason (including snapshot trust when it is not the default).
2. Genesis options and CLI commands recorded in the page source (README or setup notes) so a later agent can reproduce them.
3. Recovery configured when the page holds private data.
4. Test the real flows in the browser: invite accept, device approve and remove, recovery request, and (if used) an assistant connect and disconnect.
