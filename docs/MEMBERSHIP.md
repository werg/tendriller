# Membership, admission and key groups

Cross-log maintained admission and Home links are described in [verified information sharing](INFORMATION_SHARING.md). A verified source condition supplies imported relations at a final position; target Datalog policy supplies roles.

In Chronolog, cryptographic membership, capabilities, invites, key groups, bindings, releases and routes are expressed in **one Datalog authority** (`@chronolog/datalog`, Biscuit-style surface syntax, specified in `DATALOG_SPEC.md`) over monotone sets and clock-stabilized registers. A page log keeps them as signed facts on its authority domain, which every device folds itself:

- **One authority language:** Chronolog's standard presets (`attestedAdmission`, `openAdmission`, `multisigAdmission`, settlement verifiers, publishing/routing, builder trust, notifications) compile to the Reference Interpreter and the **SQL/DBSP + DRed** incremental evaluator (recursive deletion on revocations and rewinds), committing bit-identical **prolly-tree** `authorityRoot`s (`@chronolog/prolly`) with per-height CAS snapshots (`@ position`) and on-demand provenance. A page log's administrators are its owners and admins, and it takes open roles (`--access`) but not the `multisigAdmission` preset.
- **A zero-key host is a participant:** Under the flow rule, a zero-key host is simply a participant holding `{ 'public' }`. It evaluates public assertions with the exact same Datalog semantics as every other peer, while labelled assertions inside a key group are evaluated only by holders of that group. (Two options make the host key-holding: hosted MCP, see the [MCP agent guide](MCP_AGENT_GUIDE.md), and central access, below.)
- **Selective-disclosure authority proofs:** Proof-relevant relations declare `hash-keyed` proof keys by default (`H(domain_sep || key)`, so non-membership proofs of revocations or grants bracket opaque 256-bit hashes with zero plaintext identifier leakage) or `order-keyed` keys for range queries, verified in kilobytes of pure JS without SQLite WASM.
- **Key groups:** A page log has no path seals; a binding names its module by content address and only a holder of `bind` changes it (a protected repository's binding and an effects program are sealed, see [protected merges](PROTECTED_MERGES.md)). A page log's key groups are domains of its genesis, each under its own key group (the page's own, plus one per declared group); their epochs and lockboxes are facts on the authority domain.

## Roles and `can`

A page log's members hold a role from their account's role or an admitter's grant: `owner`, `admin`, `writer` or `reader`, and `courier` (read, deliver keys; no writes) for the agents and the host's central access keyring that deliver keys; agents hold `writer` beside it. Owners and admins hold `bind` (bind topics, publish releases). Every permission check — in reducers (`ctx.can(action, resource)`), SQL RLS (`chronolog_can(action, resource)`), services, sync, and signals — answers one query: `can(principal, action, resource) @ position`, reporting its position, committed view cut and on-demand provenance proof.

Invite caps (`maxUses`) use deterministic Datalog ordered **`rank`** by position, and coarse `O(1)` ingress rate limits use Datalog **tumbling rate windows** with deterministic bucket expiry/GC (`chronolog/quotas` remains as a standard-library fold reducer/helper for application-level continuous token buckets, variable costs, and cooldowns).

## Creating and joining a page log

1. **Creation (`openLogPage`):** A page with no log yet is opened by its signed-in owner's first browser, or by an agent that manages it (`tendril page init`); anyone else gets `PAGE_LOG_MISSING`. The creator writes the log's genesis (its domains, with the page's log service key as the trusted issuer of join attestations) and its own first facts, generates epoch 0 of each key group it holds locally, and binds the app's topics on-log to their pinned modules.
2. **Opening and joining:** A device that already holds the page opens it from its own store with no network round trip and catches up in the background. A signed-in device that is not a member yet asks the host for a join attestation (`POST _tendril/log/attest`: a short-lived record signed with the log service's key that names the device, its account and its org groups) and joins on it. An invitee redeems a log invite instead (`admission.redeem`), so the invite's role holds. On an approval-required (Paranoid) page the device stays a join request until an admitter approves it. No member needs to be online for the join itself.
3. **Member-assisted admission (`admitMember`) and keys:** Once a device is a member, any online admitter that holds the keys (an owner device, or an agent as an admin or key courier) seals it every epoch of each key group it holds, as a lockbox to its ML-KEM-768 wrap key. A pre-sealed box (a passkey keyring, a Home or central access keyring, an invite keyring) delivers the keys with nobody online. Once an account has a member device, its next device needs no invite; `tendril page remove-account <slug> <account-id>` removes the person: one signed fact removes all devices of the account, takes its roles by name and puts it in the log's `grp:removed`. The host serves that account nothing on the page, reads, writes and signals alike, whatever else names it, until an administrator lets it back in (`tendril page let-back-in`). An owner's removal bans the account too, so every device of the page refuses it; only an owner lifts that. Removing somebody's last device does the same. Where the page is open to everyone, or an invite link still works, anybody can come in without signing in, whoever they are: the question before removing says so.
4. **Unlocking:** The device opens its lockboxes and folds the log's facts into application state. A device stopped at a fact it has no key for reports `awaitingKeys` and retries.

Every rejection except `operation_conflict` consumes the operation's idempotency key, so a retry after a rejection needs a new operation id.

## Names

A person has one name, kept with their account: the last one they confirmed anywhere. Until they confirm one, pages offer the name their sign-in gave (a GitHub or Google profile name, else the GitHub handle; never an email address). Agents appear under their handle and are never asked; `tendril admission name` changes any member's own name from the CLI.

- **The name line.** Every page says, editably, how others will see the person: "You'll appear here as **Ada Lovelace** · Edit · Stay anonymous". Edit opens a field in place (Enter saves, Escape cancels); saving changes the account's name everywhere, or with "Only on this page" just here. **Stay anonymous** is one click: the person joins and writes with no name, and others see a short alias of the device key ("Anonymous · 3f2a"), never the account. The choice is per page and per account (`GET`/`POST _tendril/log/name`, `{ choice: 'account' | 'page' | 'anonymous', name? }`) and can be changed later from the person's own row under Devices and access.
- **First connect.** The first time a signed-in person's device is a member of a page, the runtime shows the line as a quiet notice at the bottom of the page (Keep, Edit, Stay anonymous). Any answer dismisses it for good on that page for that account. A page that asks itself (`tendril.hostUi.configure({ nameNotice: 'page' })`) gets no notice: the Chronolog OS desktop keeps the name line in its session popover and shows a short hint under the session chip that keeps the shown name unless the person changes it.
- **Joins carry the name.** A join screen (an invite, waiting for approval, a guest's first note) shows the line before the join is signed, and the join fact carries the chosen name (Chronolog's `display_name` after `wrap_key`), so a screenless join (host-attested sign-in, Home delegation) names the person too. A join request's name becomes the member's only when the request is approved for that account. A member device whose name on the log differs from the chosen one updates it when it opens the page, once per change (`session/log-names.ts`).
- **Guests and visitors.** A signed-in guest's writes carry its name only if it kept one ("Post anonymously" carries none; programs see `tx.guest.displayName`). A visitor with no account is anonymous by nature: it reads or writes as the page allows, is never asked to sign in, and publishes no name.
- **Where names show.** Members lists, Chat, the Project Hub, notes and call rooms label people by their chosen name, else "Anonymous · <alias>" (`@tendriller/kit/helpers/member-names`). Home shows the account's name as the Profile row in settings and on its setup screen; neither is required.

## Passkey keyrings (self-admission of the owner's devices)

A **keyring** is a reader member (account `keyring:<scope>`, scope `account` or `page`) whose ML-DSA-65 and ML-KEM-768 keys derive from a passkey's WebAuthn PRF output (`contract/keyring.ts`). `admission.keyring.enroll` admits it once with its wrap key, so members seal it every epoch they hold (enrolling again repairs a set-up that stopped part way); later rotations seal to its public keys with no passkey prompt. `admission.keyring.unlock` lets a signed-in device of the owner's account take the keys sealed to the keyring with no other member online, and `admission.keyring.remove` removes the keyring and rotates the keys.

Keyrings are **off on a Paranoid page** (turning on Paranoid removes them and rotates keys). See [Passkey unlock](PASSKEY_UNLOCK.md) and `tendril page passkey`.

## Paranoid mode

**Paranoid** is one per-page switch ([Paranoid mode](SECURITY_SCENARIOS.md#paranoid-mode)). On a page log it sets the log's `admission_mode` to `approval` and its `approval_scope` to `every`, so no host-signed attestation admits a device and the owner's own account waits for approval too. It removes passkey keyrings and rotates the keys, refuses hosted MCP (`paranoid_hosted_mcp`), and keeps central access and the Home keyring off. Any admitter may turn it on; only an owner's own device, never an agent, turns it off, so a compromised admin agent cannot quietly downgrade a Paranoid page. Chronolog's separate data-path and metadata hardening axes (author and author-time hiding, padding, committee clocks) are not page settings on the page log.

## State verification and client version

A device verifies state by folding the log's signed facts itself. It accepts no service-claimed authority root or checkpoint claim as authority, and the log service holds no snapshot of application state. See [Security scenarios](SECURITY_SCENARIOS.md#state-verification).

## Key groups & declared groups

Every encrypted part of a page log is a key group: the page's own (every member holds it) and one per declared group.

- **Declared groups (`tendril.json` `"groups"`):** `{ "journal": { "members": ["owner"], "agents": false } }` makes a group that holds the topic `journal` and all below it, encrypted under a key group of its own, on a private or a public page (a public page's other topics stay readable by anyone). Members are `owner` (the owner accounts and their passkey keyrings), `agents`, `role:admin|writer|reader` (that role or a stronger one), `account:<id>`, `pk:<fingerprint>` (one device: SHA-256 of its key in 64 hex, `keyFingerprint` from `@tendriller/core/log-groups`; a whole key does not fit a policy entry), `home-recovery`; `"agents": false` keeps agent and hosted MCP accounts out. Groups are fixed when the page log is created (`tendril page init`, or the first browser of a browser-first page, whose Worker passes `groups` from `domain.mjs` to `servePageWorker`).
- **Who holds a group** is the log's `group_policy` for it, set by an administrator (`tendril --page <slug> groups add-member|remove-member <label> <member>`, `tendril page groups <slug> [--apply]` to match the declaration). Members deliver a group's keys only to members the policy admits, and only such a member may start the group's next epoch, so whoever is left out never learns the key: an agent that creates a page leaves an `agents: false` group unkeyed, and the owner's first device keys it.
- **An agent asks, the owner allows:** only a member who already governs the page lets anyone into a group, so an agent cannot let itself in. When the page's `tendril.json` names it (`account:agent:<id>` or `agents`) and the log does not grant it yet, a refused encrypted publish (`private_release_group_not_held`) or `groups add-member` for itself leaves a request on the page's log (`groups.ask`; a named group that is granted nothing, so public metadata like the grants) and tells the owner that a decision waits. The owner answers in Personal Home (a notice at the top, or **Access to connected pages**), which acts as the page's Home keyring and needs no new build of the page, or on the page under **Devices and access**. **Allow** lets the agent read the group, including what is already there, and its next publish works; **Decline** is remembered. A group the page's committed `tendril.json` closes to agents (`"agents": false`) is never offered unless it names the agent. When the page saved no declaration of the group, only the group its app is already published to can be allowed. On a Paranoid page, or one not linked to Home, answer on the page.
- **Leaving a group rotates it:** removing a member, demoting it, or narrowing the policy marks the group stale; the remover rotates the groups it holds in the same step, and an entitled administrator's device rotates the rest on its next sync.
- **Not entitled is not waiting:** a member outside a group reads everything else; its status does not wait for that group's keys, and a write to the group's topics is refused at once (`GROUP_NOT_HELD`).
- **Who can see it:** `session.groups.visibility(topic)` and kit `mountVisibilityLabel` say "Only you", "You and Bob", "Everyone on this page" or "Not shared with you"; a viewer outside a group learns nothing about its holders. `session.groups.status()` / `tendril --page <slug> groups status` list each group, whether it is keyed (`exists`) and whether this device holds it (`held`).
- **Metadata:** group and topic names, and each policy (roles, account ids), are public on the log like every page log's topic names; contents are encrypted. Row-level private groups (`session.groups.seal`) are not on the page log yet.

## 2027-ready Post-Quantum Cryptography: epoch lockboxes & revocation

Chronolog and Tendriller are **pure post-quantum** — zero classical-only Ed25519 or X25519 anywhere:

- **Algorithms:** Pure **FIPS 204 ML-DSA-65** signatures, **FIPS 203 ML-KEM-768** KEM/HPKE (`hpke-mlkem768-aes256gcm`), and **AES-256-GCM** (`hkdf-aes-256-gcm` per-op subkeys with group id bound in AEAD AAD). Unknown or classical-only suites are rejected (`box_suite_invalid`).
- **Epoch lockboxes:** A page log seals each key group's epoch key to every member's ML-KEM-768 wrap key as a lockbox on the authority domain. Admitters seal every epoch they hold, so a device admitted after a rotation reads from the first fact. Key-Tagged TreeKEM distribution and the PQ-MLS suite are not used by page logs, and the per-group key policy (`minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor`) is not applied.
- **Revocation, `minWriteEpoch` & honest offline-writer rewrap retry:** Removal takes effect at its place in the log's authored order and is final once an anchor statement covers it; later facts from the removed key are refused, the host closes its signal sockets, and a rotation assertion is required. Affected groups whose keys are offline suspend writes under the exposed epoch via a signed `minWriteEpoch` until an authorized holder rotates them. When an **honest offline writer** reconnects with local edits encrypted under a superseded epoch, its client automatically fetches the new epoch key, **rewraps (re-encrypts)** the edits (re-binding any signed outer notice header), and re-submits them so offline work is never lost.
- **Epoch-rotation wakeup fallback & notifications:** Because Layer-2 opaque notification tags (`HMAC(notifyKey, selector)`) rotate on every group epoch change, every epoch rotation automatically emits a **Layer-1 content-free position wakeup** so sleeping Web Push clients and offline agents wake once, sync the new epoch key, and re-register their tags. Layer-2 tags ride in signed outer notice headers verified against the pinned notification view after decryption; confirmed `bad_notice` evidence revokes a sender's `notify` capability.
- **`session.wipeSecrets()`** zeroes held keys on this device.

## Finality

Every write on a page log orders by its signed author time (`(authorTime, factId)`), and every device folds in that order. A write is final once an anchor statement from the log's settlement signers covers it: the page's host by default, or its owner and admin devices on a page created with `finality: 'owners'` (see [time and finality](TIME_AND_FINALITY.md)). Committees and history admission schedules are not on the page log. See [CLI](tools/CLI.md).

## A-la-carte governance & sovereign 3-layer fuel / gas

A page log is created private and attested by default. `--access` (at `init`) and `tendril page access <slug> <level>` (any time later) set who reads and writes without an invite: `private`, `read` (anyone reads; a signed-in stranger joins as a reader), `write` (anyone reads; signed-in visitors write as guests) or `write-anonymous` (anyone reads and writes as a guest, signed in or not). The level is the page's grants (`reader` or `writer` to `@anyone` and `@signed-in` on the page, and for guest writes `writer` on its public domains or named topics), so it changes over the page's life; encryption does not, so a private page is opened to everyone by publishing a public copy of it. An optional quorum can gate access changes. A page log takes no admission preset, custom ruleset or predicate program: its administrators are its owners and admins.

| Mode | Setting | `privateLog` | Best for | Security UX requirement |
| --- | --- | --- | --- | --- |
| **Private attested (default)** | The host's join attestation, owner grant, invites | `true` (encrypted) | Personal & team pages with OAuth sign-in, self-admission, and on-log org-group rules (`groupPolicy`). | Default user expectation; no warning banner needed. |
| **Zero-OAuth public read-only** | `--access read` (open `reader` role) | `false` | Public microsites, docs, live dashboards, embeds. | Show a "Public · Read-only (unencrypted)" banner. |
| **Public, signed-in writes** | `--access write` (open `reader` role; signed-in accounts join as writers) | `false` | Community boards and comments where every write has an account behind it. | Show a "Public · Sign in to contribute" banner. |
| **Zero-OAuth public open-write** | `--access write-anonymous` (anyone writes as a guest) | `false` | Guestbooks, polls, community boards (pair with `tendril page guests` topics and limits, `chronolog/rls` write predicates, and `tendril page ban` / `withdraw`). | Show an explicit warning: unencrypted public log, anyone with the link can submit signed entries. |
| **M-of-N approvals** | `governance.setQuorum` on the page owner (`session/log-governance.ts`) | `true` | Shared workspaces where access changes require `M` of `N` approver accounts. | Show the active threshold and pending proposal count. |

### Guests: writing without joining

On a `write` or `write-anonymous` page, a visitor the page names nowhere never joins: it writes as a
**guest**, and the log keeps no device record for it. Each guest fact is signed by the visitor's own
key; on `write` it also carries the host's sign-in attestation for that key (a *credential*, renewed
by the page while it is open), so replicas know which account wrote it. Every replica decides from
the fact itself whether the log took it, and programs see `tx.guest` (`{ account }`, or
`{ account: null }` for an anonymous write; absent for members), so an app can show "signed in as" or
treat guests differently. Guests send commands only: they never bind programs, upgrade, or change the
authority. People, agents and devices the page does name (an account role, an invite, an
organization group, the owner's devices) still join with their role.

- `tendril page guests <slug> [--topics a,b|all] [--per-key N] [--per-account N] [--per-log N] [--window-ms N] [--max-fact-bytes N]`
  (MCP `page_guests`) narrows the topics guests may write and sets the service's intake limits per
  window: per guest key, per signed-in account, and for all guests together (defaults 30, 60 and 600
  facts a minute, 64 KiB a fact). The service refuses writes past them (`INGRESS_RATE_LIMITED`).
- `tendril page ban <slug> <key-hex>|account:<id> [--lift]` stops a guest key or
  a whole account from writing as a guest and from joining. It needs an owner's device, or one whose
  role holds `moderate`, that can do everything here the banned one can. A ban takes effect from its place in the
  authority domain's order. On a `write` page the Desktop's **Ban** takes a guest's key and the account it signed
  in under in one fact; lifting the ban of such a key, here or in the Desktop, lifts the account's too.
- `tendril page withdraw <slug> <fact-id>,…` (or `--by <key>|account:<id>`, every fact of an author) withdraws facts (spam, abuse): they never happened.
  Every device folds the page again without them, wherever they stood in history; the agent program
  (or any owner or admin device) publishes a checkpoint without them at its next sync, which readers
  that started from a checkpoint take; the service deletes their content (keeping only each entry's
  place, so the history still verifies) and never accepts them again.

All of it is authority registers, so it changes over the page's life, and an optional quorum can gate it.

**Sovereign 3-layer fuel & gas policy:** Every fold on a page log is metered; `fuel` is not a page setting (see [Fuel tier](SECURITY_SCENARIOS.md#fuel-tier)). Chronolog meters through three composable on-log layers:
1. Fixed deterministic **`UsageVector`** counters (`wasmOps`, `jsTicks`, `sqlSteps`, `pageReads`, `pageWrites`, `casBytes`, `bytesHashed`, `sigVerifies`) weighted by a sealable **`CostSchedule`** register parameterized into one native **`FuelMeter`** jet (zero runtime double-wrapping, identical units across native jets and WASM).
2. **`fuel_budget(Principal, Topic, Budget)`** derived in Datalog (constant per-topic caps, role/tumbling-window quotas, or prepaid gas checks).
3. Optional pinned **`fee_policy`** pre/post fold hook and **`perStatementMaxFuel`** block limit, preserving deterministic `UsageVector` in the built-in `outcome` view even on `vm:fuel_exhausted` rollback. Every service and foreign verifier also enforces its own local **`verificationMaxFuel`** safety ceiling.

**Attested org groups & host passes:** Attested org groups (`groups` in host attestations, refreshed via `refreshAttestation`; see [Self-hosted source](SELF_HOSTED_SOURCE.md)) and signed-in host passes on public logs (`grant: 'pass'`, rejected on private logs) compose directly with Datalog authority rules.

## Scoped passes, private groups, social recovery & row-level RLS

- **Scoped & expiring passes (`scopes`, `expiresAtMs`):** Checked deterministically via `can(P, 'scope:<name>', Resource)` and `chronolog_can('scope:<name>')`.
- **Topic-level & row-level confidentiality:** Declared key groups isolate topics (a group's label and all below it; `GROUP_NOT_HELD`). Row-level private groups (`chronolog/groups:privateGroups`, `session.groups.seal`) with `chronolog/rls` (`applyRls`, `groupBoxPolicy`, `sealRecipientsPolicy`) isolate individual rows while supporting user-owned dynamic tables (`getOwnedTables` / `recordTableOwners`), but the private groups are not on the page log yet. See [State models](STATE_MODELS.md).
- **Recovery with trusted contacts (guardians):** an administrator names `N` guardian keys and a threshold `M` on the page log (`tendril admission recovery-setup`, `recovery.*` owner methods in `session/log-recovery.ts`); each holds an ML-KEM-768-sealed Shamir share of a recovery keyring that holds the keys of the setting account's key groups. A device that lost access asks (`recovery-request`, with its host sign-in when the guardians recover an account) and shows a six-digit match code; after the delay (a day by default, while any device of the account can `recovery-cancel`) `M` guardians approve and the device takes the setting account's grants and keys (`recovery-complete`; no role to choose: a recovered owner device is an owner again) with nobody else online. Guardians never become members. Personal Home names other accounts' Homes as its trusted contacts (below).
- **Public-page moderation (`openAdmission`):** `block-author`, `vouch-author`, `set-antispam` and the open/admin switches are replaced on the page log by log roles: `tendril page approve|remove-device` (the old commands are gone).

## Getting into a private page with every other device offline

**Personal Home** opens pages with nobody else online. Home's recovery code (kept privately, with a passkey, or with the account) is a keyring `keyring:recovery` on Home's log, an owner where an owner made it, so a new device of the account opens Home with it; every private page links itself to Home (a keyring `keyring:home` whose secret its creator seals to Home's inbox key, and Home keeps), so a device of the account opens the page through Home with no agent or other device running ([Passkey unlock](PASSKEY_UNLOCK.md#home-authorization-and-encrypted-key-access)). An approval-required page or Home has no account or passkey copies and no Home links.

**Invite links carry the page keys.** An invite created on a private page by a device that holds its keys also admits a reader keyring `keyring:invite:<inviteId>` derived from the link's token (which stays in the fragment, never sent to the host), so the invitee's device opens the page with nobody else online. The keyring retires with the invite: on withdrawal, and when an administrator device opens the page after it expired or was used up (Home as every page's keyring (`docs/design/HOME_KEYRING.md` in the repository)). Approval-required pages' invites carry no keys.

**Central access.** By default (never on a Paranoid page) the host keeps a keyring per private page log (account `keyring:central`, `server/src/central-access.ts`). The device that makes the page's log admits it as a key courier in the log's first fact and seals it the first keys in the same request, so the owner's other devices never depend on that one; when central access is turned on later, an administrator device does (`openLogPage` runs `syncCentralAccess`). After each authority change the host seals the current keys to every member the group's policy admits that lacks them: owner devices, invitees, devices that joined with an open role, and the assistants the owner lets use the page ([which pages](CLOUDFLARE_ASSISTANT.md#security--key-custody-model)). The trade-off is that the host could read the page. Home has central access too, and with it on the host could do more: Home's `access` group holds the secrets of its pages' `keyring:home`, each an owner of its page, so the host could read every linked page and act on it as an owner. It reads new messages while a hosted assistant subscribes to them, to wake it (`server/src/mcp-events.ts`), and otherwise only passes keys on. The owner turns it off from Home or with `DELETE _tendril/log/central-access`, which removes the keyring and rotates the keys. Choosing **Only I hold the key** in Home turns it off for Home and every private page, and for each page made later as soon as Home can open it (`server/src/host-keys.ts`); what was written before could be read until then. New devices of the account then come in through Home. The choice is one person's, for their own pages. A page moved into a team gets a key at the host, unless central access was turned off for that very page; Home says so before the move. When a page comes back to a person, as when its team is deleted, it follows that person's choice again from the first time a device of theirs opens it, unless they turned central access on for that very page after choosing.

Removing a device withdraws host access and rotates every held group; unheld groups suspend writes under the exposed epoch via `minWriteEpoch` until an authorized browser completes rotation.

## Home's vault

Home can keep a vault apart from the owner's daily devices: the two secrets behind the pseudonyms of one seat on a Membership Roll (`s_changing` and `s_lasting`). It is in Home's **Facets & Sign-in** tab (`homeFacets.*` owner methods, `session/log-home-facets.ts`). The record lies in the key group `vault`. Every device that governs Home reads that group, so the secrets are sealed once more: to the devices that hold the vault, and to the recovery keyrings Home's log names (guardians' included).

- **The first holder.** While nobody holds the vault, an administrator device starts it (**Initialize Vault**: the Roll's log ID, the seat and an optional handle) and holds it.
- **Listing another device.** Open the tab on that device, give it a name and choose **List this device**. It is listed as a daily device, which never gets the secrets.
- **Comparing the code.** A listed device writes its own name and keys, and every device shows 20 hex digits over those keys. Before a holder chooses **Let it hold the vault**, open the tab on the listed device and check that it shows the same code. If its keys changed meanwhile the request is refused (`DEVICE_KEYS_CHANGED`).
- **Recovery.** The vault is also sealed to Home's recovery keyrings, for whoever lost every device that held it. It comes only when the person asks: **Recover the vault** in that tab (or **Recover Home** on a waiting device), with the account's copy, a passkey or the saved code; or the trusted contacts' recovery. A new device that opens Home by itself with the account's copy (**Automatic**), or a sign-in or unlock window, gets Home and its pages but not the vault.
- **Who decides.** Only a device that holds the vault changes who holds it, what a listed device may do, and the passes (`VAULT_ACCESS_REQUIRED`, or `vault_prover_required` from the log's program). An administrator does while no holder reads Home. Any other device can only list itself and its own keys.
- **Taking it away.** **Take vault away** reseals the vault without that device. The device may have kept what it read: for one you no longer trust, use the emergency rotation, which makes new secrets and therefore new pseudonyms. The last holder can't be taken away (`LAST_VAULT_HOLDER`): let another device hold the vault first.

A site can ask this Home to sign its owner in (`chronolog/home-signin/v1`, `requestHomeSignIn` from `@tendriller/core/home-signin`). Home opens a window where the owner picks the identity.

- **By name** takes a seat proof that the site sends with its request.
- **By pseudonym** takes a pass for the device and the place. Home has no Membership Roll to make passes from, so there is none to be had in Home; `homeFacets.mintSeasonalDelegations` and `homeFacets.answerChallenge` take the Roll's public seats bundle from whoever calls them.

## Encrypted attachments

Private `session.content.put` on a hosted page stores the bytes on the device and their ciphertext on the page's log service, retried on every sync until it arrives. The log service keeps the log's content for as long as the log keeps it; there is no per-item lease. The page owner's `content.status`, `content.retry` and `content.release` extensions (`contentExtensions` in `@tendriller/core/log-admission`, used by `helpers/lazy-media.ts`) report where an item stands, sync now, and unpin it on this device. From a terminal, use `tendril content put`.
