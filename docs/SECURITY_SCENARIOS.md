# Decide the security scenario

Every Tendriller security feature is declared once at setup (genesis) and managed with a `tendril` command. The browser shows only simple decisions to people: approve or remove a device, accept an invite, request or approve recovery. Complexity is the agent's job. Before `npm run init`, work out the app's security scenario, choose the settings below, and tell the person what you chose and why, in plain words ("Only you and people you invite can read this; if you lose every device, two of your three trusted contacts can restore access").

See [Membership, admission, seals and key groups](MEMBERSHIP.md) for the mechanics and [Authority and publications](AUTHORITY_AND_PUBLICATIONS.md) for the host's role.

## Decide the scenario

Ask (or infer from the request, then confirm) five things:

1. **Who reads?** Only the owner, invited people, a team with sub-groups, or anyone with the link?
2. **Who writes?** Same as readers, a smaller set, or strangers (guestbook)? Which writes need review?
3. **What must be private to a subset?** Notes for one project, one child's photos, an admin-only topic. These become key groups.
4. **What must become final?** Prices, ledger entries, published results, the reducer code itself. These get `$seals` and a history schedule.
5. **What could an attacker or a removed member do?** Spam a public page, replay or backdate writes, keep reading after removal, lose every device, or impersonate the assistant.

Then pick the admission preset, key policy, groups, seals, history schedule, signal policy and recovery from the table, and report the choice.

## Decision table

| App type | Admission preset | Key policy | Groups | Seals | History schedule | Signal policy | Recovery |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Personal journal | `attested`, `--owner-grant admin`, strict mode if devices are shared | `minSuite: 'xwing'` (post-quantum floor), `hideEnvelopeAuthor: true`, bucket padding | none | optional: seal the reducer once stable | `open` | `writers` | Trusted contacts (M-of-N) |
| Team board | `attested`, `--owner-grant writer`; invite teammates as `writer`, leads as `admin` | defaults; `rotateOnRemove` stays on | one key group per sub-team (topic-bound) | seal reducers after review | `open` | `writers` | Two admins hold recovery |
| Public guestbook | `open` (`--authority open`); read-only pages use `openWrite: false` | none (log is public, not encrypted) | none | seal the moderation reducer and `$admission` paths | `open` | `open` | Not applicable (no private keys) |
| Booking / payments | `attested` or `multisig` for membership changes | `minSuite: 'xwing'` | optional finance group | `--seals` on reducers; `append-only` ledger paths | `member-quorum` (`threshold: 2`, `scope: 'admission:attest'`) | `writers` | Trusted contacts and 2 admins |
| Family photos | `attested`; invite relatives by email as `reader`, parents as `writer` | defaults with padding | one key group per child or album | none needed | `open` | `readers` | Social recovery with relatives |
| Shared house or family list | `attested`; `page invite --email` for each person, `--role writer` | defaults | none | none | `open` | `writers` | Any second admin device |

Pick the narrowest row that fits and adjust. Signal policy controls only ephemeral presence and live frames; it never grants durable read or write.

## Surfaces

### Setup (agent-created page)

```sh
npm run init -- <slug> [--authority attested|multisig|open] [--owner-grant reader|writer|admin] \
  [--admission-schedule JSON] [--seals JSON] [--signal-policy writers|readers|open]
```

In code: `openPageGenesis({ authority, ownerGrant, admissionSchedule, seals, keysPolicy, signalPolicy, ... })` from `@tendriller/core/admission`.

Key policy (`minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor`, `rotateOnRemove`, `distribution`) and initial key groups: configure via genesis options today (`keysPolicy` and `session.groups.create`); dedicated setup flag coming. Existing groups are managed with `tendril groups list|create|rotate|add-member|remove-member`.

### Signal policy

| Preset | Who may publish signals |
| --- | --- |
| `writers` (default) | Members who can write. |
| `readers` | Any reader. |
| `open` | Anyone; use for public pages. |

Each preset is a fixed list of on-log role rules (`writer`, `reader` or `*`), so it applies to new members at once without anyone rewriting it. In every preset, `agent/*` topics (agent streams, presence and RPC replies) are accepted only from agent members, except the two that viewers send to agents: `agent/presence/ping` and `agent/rpc/req`. The protocol enforces this: every peer drops an `agent/*` signal from a human member, so clients do not need to filter. `tendril page signals <slug> [writers|readers|open]` sets the preset; with no argument it prints the current one. See [Application signals](APPLICATION_SIGNALS.md).

### Admission, invites and devices

- `tendril page mode <slug> attested|strict`: attested auto-admits the owner's signed-in devices; strict holds each for an administrator.
- `tendril page owner-grant <slug> reader|writer|admin`: rights the owner's devices receive.
- `tendril page agent-grant <slug> reader|writer|admin`: rights the owner's attested agents receive (default `writer`, which also publishes). Any member admits an attested agent with exactly this grant; `admin` makes attested agents administrators. The agent that created the page is its administrator from genesis.
- Each policy field (mode, owner grant, agent grant, host key, accounts, invites, removals) is its own signed action. Concurrent changes by administrators on different devices, even offline ones, merge field by field; for one field the later change wins.
- `tendril page invite <slug> --email ADDRESS | --open | --public [--max N] [--expires DAYS] [--role reader|writer|admin]` prints a dedicated link `https://<service>/invite/<page-id>/<invite-id>#invite=...`. Email and open invites admit one member, and `--public --max N` admits up to N. The page itself counts uses and refuses a further admission by a non-administrator; the host also refuses early. The invitee signs in, the host checks the binding and expiry, and an online member (reader, writer or admin) admits them automatically with the invite's role. In strict mode they stay pending for an administrator.
- `tendril page revoke-invite <slug> <invite-id>` stops an invite.
- `tendril page devices <slug>`, `tendril page approve <slug> <public-key>`, `tendril page remove-device <slug> <public-key>` (removal always rotates the key).

The person's browser shows only: approve or remove this device, accept this invite.

### Recovery

`tendril --page <slug> admission recovery-setup '{"threshold":2,"guardians":[...]}'`, then `recovery-request`, `recovery-approve <requestId>`, `recovery-status` (and `recovery-complete` on the new device). The browser side uses `docs/tutorial/shared/helpers/social-recovery.mjs` (`setupTrustedContacts`, `mountRecoveryPanel`). A threshold of guardians must approve before the new device becomes an administrator, so choose guardians the person trusts with full access. Set it up before the person depends on the page.

### Seals and history schedule

- `--seals '{"reducers":["notes"],"paths":[...]}'` at init, or `tendril --page <slug> seals seal <json> --operation ID`. Irreversible: sealing a reducer ends live evolution for that topic. Dry-run first with `tendril simulate`. `tendril seals` inspects.
- `--admission-schedule '{"kind":"member-quorum","threshold":2,"scope":"admission:attest"}'` (or `signed-frontier`, `threshold-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`). Closing checkpoints need real signers online: exercise `tendril --page <slug> admission notarize` before promising finality. History schedules never order operations and never block local saving.

### Hosted MCP

Connecting an assistant admits it as a member sealed to its OAuth grant's key, so it keeps reading after key rotations. Disconnecting removes it from the roster and rotates the key; an administrator device must be online to do that. See the [MCP agent guide](MCP_AGENT_GUIDE.md).

## Trust boundaries (say these plainly)

- **The host is blind for private data.** It relays ciphertext and replays only public control topics (`$admission`, `$keys`, `$seals`, `$reducers`, `$publications`). It never holds epoch keys or plaintext at rest.
- **Hosted MCP is host-trusted, never blind.** The host runs the page in RAM with the assistant's keys, and the server seals each grant's wrap key under its own signing key. Tell the person that opting a page into hosted MCP lets the host operator read it while connected. Prefer a local agent for sensitive pages.
- **A removed member keeps what they already synced.** Removal plus key rotation protects only data written afterwards. Rotate before writing anything the removed person must not see; key disclosure cannot be undone. An honest removed browser does delete its own copy: once the on-log removal of its key is confirmed by two completed host syncs, the page wipes that device's keys, journal, view snapshots and saved releases and shows a removal page. A modified or offline browser need not, so never rely on the wipe for secrecy.
- **An expired sign-in keeps the device copy.** When only the host session lapsed (a sign-in redirect or 401), the saved release and local data keep working with a "Sign in to sync" notice; the host still authenticates every request, so nothing new is granted. A page that is unavailable or gone (403, 404, 410) drops its saved release. See [local-first page loading](LOCAL_FIRST.md).
- **Sign-out offers removal.** Page options → **Sign out** ends this browser's page session and keeps the device copy; **Sign out and remove this page's data from this device** also wipes it, for shared computers. Neither signs the account out of the service itself.
- **The host sees public control state.** Membership, policy and key-group structure are public on the log. Member emails are stored only as salted digests, never plaintext. Key groups use opaque ids, so labels and topic names do not leak.
- **Invite links carry a secret in the URL fragment** (`#invite=...`), which browsers do not send to servers. Treat the link like a password: use `--email` binding, `--max`, and `--expires` for anything sensitive, and `revoke-invite` if it leaks.
- **Signals are ephemeral** presence and live frames, authorized by the signal policy and not part of durable history.
- **Public pages are public.** With `--authority open` the log is unencrypted; mount `mountGovernanceBanner` so visitors understand that.

## Checklist before delivery

1. Questions answered and the choice stated to the person, with the reason.
2. Genesis options and CLI commands recorded in the page source (README or setup notes) so a later agent can reproduce them.
3. Recovery configured when the page holds private data.
4. Test the real flows in the browser: invite accept, device approve and remove, recovery request, and (if used) an assistant connect and disconnect.
