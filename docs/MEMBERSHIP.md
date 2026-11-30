# Membership, admission, seals, and key groups

In Chronolog, cryptographic membership, authorization, semantic post-conditions, history admission, immutability locks, and key distribution are ordinary public-control topics governed by audited standard ES Modules pinned in `$reducers`:
- **`$admission`** (`chronolog/admission` — `attestedAdmission`, `openAdmission`, `multisigAdmission`, `createAdmission({ base, authorize, verify, admit, query })`, or `defineAdmission(model)`): one module provides per-operation fail-closed authorization (`authorize`), optional cross-topic semantic post-conditions (`verify(before, after, tx, ctx)`), live signal rules, optional history admission (`admit(state, { logId, ops, evidence, pinnedFrontier }, ctx)`), membership queries (`query`, used by `ctx.can`), org-group auto-admission (`admission.groupPolicy.rules`), and social recovery guardians.
- **`$seals`** (`chronolog/seals` — `monotonicSeals`): plain data, enforced by the kernel. It irreversibly pins resolved reducer CAS hashes (sealing a reducer freezes its whole import map) and marks JSON paths `frozen` or `append-only`.
- **`$keys`** (`chronolog/groups` — `keyGroups`): the public registry of envelope **key groups**. `$keys.groups.default` is the log key; every other group has an opaque 64-hex id.

There is **no separate key-wrap mailbox on the host**. Because `$keys` and `$admission` live in the public-control operation set, every replica and the blind host converge on the same membership, policy, and lockbox state. (Hosted MCP is the exception: it is host-trusted, see [MCP agent guide](MCP_AGENT_GUIDE.md).)

## Roles and `ctx.can`

Members carry `reader`, `writer`, `administrator`, `publisher`, optional `scopes` and `expiresAtMs`, and `admittedBy` (the member that admitted them). History-admission signers are administrators or members holding the schedule's `scope`.

Reducers check membership with `ctx.can(capability[, actor])`: `ctx.can('writer')`, `ctx.can('administrator', pk)`, `ctx.can('scope:drafts:write', tx.author)`. SQL uses `chronolog_can('writer')`. Every reducer ctx also exposes `ctx.logId`. The session mirror is `await session.can(capability, actor?)`.

## Genesis & 1-RTT admission lifecycle

1. **Genesis (`createPageGenesis` / `openPageGenesis`):** The creator (the agent by default via `npm run init -- <slug>`, or the owner's first browser with `--browser-first`) creates the `LogGenesis` pinning `$reducers`, `$admission` (creator as administrator/publisher, `admission.hostKey`, `admission.accounts`, optional `schedule`), `$seals`, `$keys` (optional `keysPolicy`), and `$publications`, generates the epoch 0 key of the `default` group locally, and submits genesis to the host once. `openPageGenesis` requires the page's `applicationId` and passes through `packages`, `bundle`, `privateImports`, `builders`, `enableMounts`, `frozenReducers`, `seals`, `admissionSchedule`, `keysPolicy` and `salt`. Cold browsers bootstrap genesis + control state in **1 RTT** (`GET _tendril/application?bootstrap=1`).
2. **Host attestation v2 (`enroll` or `enroll-agent`):** A signed-in browser signs a fresh `EnrollmentRequest` (single-use `issuedAt` + `nonce`, bound to the page's selection id) carrying its Ed25519 signing key, X25519 `wrapKey`, and hybrid post-quantum X-Wing `pqWrapKey`; a first visit sends it at boot, beside the genesis bootstrap. The host signs a short-lived `chronolog/host-attestation/v2` payload `{ logId, publicKey, expiresAtMs, wrapKey?, pqWrapKey?, accountId, ... }` (`signHostAttestationV2`). It is bound to this log and an expiry; `verifyHostAttestationV2(att, hostKey, { logId, atMs })` rejects another log (`attestation_log_mismatch`), expiry (`attestation_expired`) and an admitted wrap key that differs from the attested one (`attestation_wrap_key_mismatch`). The host never signs `$admission` and never sees epoch keys.
3. **Atomic admission (`session.admitMember`):** Any online key-holding member verifies the attestation against `$admission.admission` and calls `session.admitMember(member, { attestation })`. In **one atomic public-control operation**:
   - `chronolog/admission` verifies the host signature inside QuickJS-NG and adds the member with `admittedBy`, and
   - `chronolog/groups` (`grantGroupBoxes`) seals lockboxes of the `default` group for every retained epoch, using hybrid X-Wing whenever the recipient has a `pqWrapKey`. Once the group's latest epoch has 64 holders the boxes go to a public-CAS grant node (`epochBoxesRef`, `chronolog-lockbox-grant/v1`) and `$keys` keeps `{ ref }` for the member, so `$keys` stays far below the 4 MiB topic-state limit (~620 KB after 1,000 X-Wing members).
   A member that is not an administrator may admit only a host-attested newcomer, only outside paranoid mode, never a removed key, and only with exactly the grant the on-log policy pre-authorizes for it: the owner `grant` for an owner account, `agentGrant` for an agent of one (administrator included when the policy says so), or the invite's role. The member's `subject` must equal the attested one (`attestation_subject_mismatch`), and any other grant is `attestation_policy_mismatch`. Invites carry `maxUses` (email and open invites 1, public ones `--max`); the kernel counts `uses` and refuses a non-administrator admission past the cap (`invite_exhausted`). Invite expiry is on the log too: `createInvite` records `expiresAtMs`, and the kernel rejects a non-administrator admission authored at or after it (`invite_expired`), with no admin online. The host also refuses an expired invite early.
4. **Unlocking:** The newcomer syncs public-control ops (and any `treeRef` CAS DAGs), unseals its lockbox or TreeKEM copath box with its local keys, and decrypts and materializes the application state.

Every rejection except `operation_conflict` consumes the operation's idempotency key, so a retry after a rejection needs a new operation id.

## Passkey keyrings (self-admission of the owner's devices)

A **keyring** is a reader-only member (`subject: 'keyring'`, scope `keyring:account` or `keyring:page`) whose Ed25519, X25519 and X-Wing keys derive from a passkey's WebAuthn PRF output (`session/keyring.mjs`). An administrator device admits it once with `session.admitMember`, which seals every retained epoch to it; later rotations seal to its public keys like to any reader, with no passkey prompt. A new device of the owner's account that can evaluate the passkey rebuilds the keyring keys, opens the keyring's lockboxes (checked against each epoch's `keyCommitment`) and signs **one** public operation as the keyring: `$admission setMember` for itself (its host attestation, exactly the owner grant) plus `$keys grantGroupBoxes` sealing those keys to its own wrap keys. This uses only existing reducer rules: a reader may admit an attested owner device with the pre-authorized grant, and a member's `admittedBy` may write its boxes. So the device is admitted with no other member online, in one round trip after the bootstrap.

The admission controller exposes `admission.keyring.enroll | unlock | remove | status`, and its state carries `keyrings`, `keyringEnroll` and `keyringUnlock`. Keyrings are refused in paranoid mode (turning it on removes them, rotating), on multisig and open pages and with tree distribution; v1 limits keyring-signed admissions to the owner account's own devices in the client. See [Passkey unlock](PASSKEY_UNLOCK.md) and `tendril page passkey`.

## Policy changes and signal rules

The attested policy `$admission.admission` is written whole once, at genesis. Afterwards every field has its own administrator-only action: `setMode {mode}`, `setOwnerGrant {grant}`, `setAgentGrant {grant}`, `pinHostKey {hostKey}`, `addAccount`/`removeAccount {account}`, `createInvite {invite}` (an existing id is `invite_exists`), `revokeInvite {inviteId}`, `removeMember {publicKey}` and `setGroupPolicy`. A grant is `{reader?, writer?, administrator?, publisher?, scopes?}`. Single-valued fields resolve last-writer-wins in canonical order, so concurrent and offline administrators' changes to different fields compose and none can drop a removal or un-revoke an invite. Tendriller's `admission.paranoid` (paranoid mode: `setMode paranoid` plus `setSnapshotTrust none` in one op; [Paranoid mode](SECURITY_SCENARIOS.md#paranoid-mode)), `admission.ownerGrant`, `admission.agentGrant`, `admission.pinHostKey`, `admission.invite` and `admission.revokeInvite` sign these actions. A `setMember` whose host attestation verifies records it on the member as `attested: { accountId, subject, attestation }` (no subject means `device`); the host names the subject: `agent` for agents, `device` for browser devices. While paranoid mode is on, `setMode` away from it, `setSnapshotTrust` to anything but `none`, `pinHostKey` and `addAccount`/`removeAccount` require an administrator whose recorded attestation re-verifies against the current `hostKey` and log, with its `accountId` in `accounts` and subject `device`; anything else is `paranoid_downgrade_forbidden` on every replica.

Signal rules (`$admission.signals.rules`, set at genesis or with `setSignalPolicy`) are `{topicPattern, effect: 'allow'|'deny', authors, maxTtlMs?, allowRelay?}`. `topicPattern` is an exact topic, `'*'` or a trailing-`*` prefix. An `authors` entry is `'*'`, a 64-hex key, a capability (`reader`, `writer`, `administrator`, `publisher`, `member`, `guardian`, `agent`, `scope:<name>`) or an array of capabilities that must all hold; `agent` holds for members whose `subject` is `agent`. Among the rules whose authors match the signer, the first whose topic matches decides, and an unmatched signal is denied. Tendriller's presets are fixed role rules; see [Security scenarios](SECURITY_SCENARIOS.md#signal-policy).

## Snapshot trust (`$admission.snapshotTrust`)

`$admission.snapshotTrust` (`verify` | `administrators` | `none`, `verify` when unset) decides whose snapshot bundles a replica adopts without replaying the ops they cover. Set it at genesis (`createLogGenesis({ snapshotTrust })`, Tendriller `openPageGenesis({ snapshotTrust })` or `npm run init -- <slug> --snapshot-trust`) and change it later with the administrator action `{ action: 'setSnapshotTrust', mode }`, a single register where the last writer in canonical order wins. Read it with `query('$admission', { kind: 'snapshotTrust' })`.

- `verify`: a peer's bundle is adopted provisionally (`session.snapshotProvisional`), reads are served at once, and a background replay verifies it.
- `administrators`: a bundle sealed by a member who was an administrator at its frontier is used without replay (`session.snapshotTrusted` is true). `session.auditSnapshot()` replays the covered ops on a separate kernel and returns `confirmed`, `rejected`, `incomplete` or `none`. An administrator can forge state, including content attributed to others, until an audit catches it.
- `none`: another device's bundle is never adopted.

A bundle a replay or audit disproves is discarded, the state is re-derived from signed ops, and it is never adopted again. The session reports it in `session.snapshotRejections` and `status.snapshotRejections` (latest 8: `{ kind: 'snapshot_rejected', sealer, frontier, reason: 'replay_mismatch', trusted }`).

In Tendriller the page owner's admission extension exposes `admission.snapshotTrust` (no value returns the mode; a value sets it, administrators only) and `tendril page snapshot-trust <slug> [mode]` calls it, then reads the mode back: a page whose pinned `chronolog/admission` module predates the action fails with `snapshot_trust_unsupported` and a re-pin hint instead of reporting success. Audits use the session itself: `session.auditSnapshot()` and `session.status.snapshotTrusted` reach the tab directly. The admission state carries `snapshotTrust`, and each rejection becomes one `snapshot-rejected` notice (`publicKey` = the sealer, `label`, `trusted`, `frontier`, a stable id) that Devices and access shows as "A snapshot from <member> did not match the page's history and was discarded." See [security scenarios](SECURITY_SCENARIOS.md#snapshot-trust).

## Key groups (`chronolog/groups`)

Every distributed key is a key group:

```js
$keys.groups[groupId] = {
  distribution: 'flat' | 'tree',
  policy: { minSuite, paddingBucketBytes, hideEnvelopeAuthor, rotateOnRemove, maxOpsPerEpoch },
  currentEpoch,
  epochs: { [n]: { keyCommitment, mailboxVerifyKey?, boxes /* flat */ | treeRef /* tree */ } },
  admins?, members?,
}
```

- **Envelope groups** live in public `$keys` (`chronolog/groups:keyGroups`). `default` is the log key; every other id is an opaque 64-hex id (readable labels are rejected), so public state never names a group's label or its topics. Administrators create (`createGroup`) and rotate (`rotateGroupEpoch`); `grantGroupBoxes` backfills lockboxes. Grants come from an administrator, the member itself, or its `admittedBy` admitter, and recipients must be `$admission` readers.
- **Topic binding:** a topic joins a group through `$reducers.topics[t].group` (opaque id; unset means `default`). On private logs a binding is immutable (`reducers:group_binding_immutable`), so bind topics when the group is created: `session.groups.create({ members, topics })`. `$keys` never names topics.
- **Kernel scoping:** an encrypted envelope carries its group id bound into the AEAD AAD (`chronolog/envelope-aad/v2`). An op of group `g` may write only `g`'s topics (`group:mismatch`) and sees only `$*` plus `g`'s topics, outcomes and last-op ids; `maxOpsPerEpoch` is enforced per `(group, epoch)` (`epoch_op_budget_exhausted`).
- **Private groups** live in an encrypted application topic bound to `chronolog/groups:privateGroups` (conventionally `groups`). Their existence, `admins`, `members` and rotations stay inside the encrypted partition, invisible to blind hosts. Adds are $O(1)$, removals are forward-secret (new-epoch boxes only to remaining members). They key row-level `chronolog-group-box/v1` payloads. Private groups are flat only.
- **Session API:** `session.groups.create({ registry?, id?, members, admins?, topics?, distribution?, policy? })`, `rotate(group, { members?, excludeMembers?, mode? })`, `addMember(group, pk, { admin?, minEpoch? })`, `removeMember(group, pk)`, `seal(group, payload)`, `unseal(box)`, `unsealRows(result)`, `hasKey(group, epoch?)`, `currentEpoch(group)`, `list()`, `get(group)`, `groupOf(topic)`, `key(group, epoch)`, `installKey(group, epoch, key)`. Pass `{ registry: 'groups' }` to address private groups. `installEpochKey(epoch, key, group?, registry?)`, `rotateEpoch`, `rotateTreeEpoch`, `setKeysPolicy`, `currentEpoch`, `epochKey`, `hasEpochKey` and `keysPolicy` take an optional group.
- **Partitioned digests:** state and history are committed per partition, `public` (`$*` topics) plus one per group (`partition-state/v1`, `partition-history/v1`). `session.partitionRoots()` returns `{ [partition]: { stateRoot, historyDigest } }`; a blind host holds `public` only and matches every full replica there.
- **Private path seals:** on private logs `$seals.paths` may name only `$*` topics (`seal:private_path_public`). Application path seals live in the encrypted `chronolog.seals.<group>` topic (`chronolog/seals:privateSeals`) and are enforced inside that group's partition. Read them with `session.privateSeals(group)`.

## Hybrid PQ X-Wing, anonymous padded envelopes, TreeKEM & revocation

- **Hybrid post-quantum X-Wing (`ML-KEM-768 + X25519`):** Devices and agents hold Ed25519 + X25519 + X-Wing keys; the HPKE key schedule follows RFC 9180. Every lockbox names its suite (`hpke-x25519-aes256gcm` or `hpke-xwing-aes256gcm`); a box below the group's `minSuite` is rejected (`box_suite_invalid`), never relabeled. Set `policy.minSuite = 'hpke-xwing-aes256gcm'` to require post-quantum boxes. Members self-rotate wrap keys via `session.rotateWrapKey(...)`.
- **One AEAD suite:** envelopes use `hkdf-aes-256-gcm` (24-byte nonce as HKDF salt, per-operation AES-256-GCM subkey and IV).
- **Anonymous padded envelopes:** `paddingBucketBytes` pads ciphertext to power-of-2 buckets. With `hideEnvelopeAuthor: true` the outer `envelope.author` is zeroed and authenticated by a `mailboxTag` signed with the epoch's derived mailbox key. Tendriller's host requires a `mailboxTag` for anonymous authors and verifies it against the per-epoch `mailboxVerifyKey` without learning which member wrote an op or its exact length.
- **Large flat groups (CAS lockbox sets):** a rotation whose lockboxes exceed 32 KiB (~13 X-Wing members) stores them as a public-CAS lockbox set (`boxesRef`: a `chronolog-lockbox-set/v1` root with one `chronolog-lockboxes/v1` bucket per first public-key byte) that the rotation op names by hash, and the epoch records `activeMembers`. `chronolog/groups` validates every box exactly as inline ones, so confidentiality and `rotateOnRemove` are unchanged, and a removal from a 1,000-member X-Wing group is one ~640-byte op instead of ~2.5 MB. Read a box with `resolveGrantedBox` / `readLockboxFromSet`. The host retains the sets within its control CAS quota ([operations](OPERATIONS.md)).
- **Control op bound:** every public control op is at most 256 KiB (`MAX_CONTROL_OP_BYTES`); a session refuses to author a larger one (`CONTROL_OP_TOO_LARGE`).
- **Key-Tagged TreeKEM (`distribution: 'tree'`):** per group, rotation writes structural-sharing CAS nodes (`chronolog-keytree-dag/v1`) and `targetPubKeyHash`-tagged copath boxes, with deterministic healing through `session.keysNeedsRotation()` (returns `staleMembers`, `staleGroups` and per-group `groups` status). A rotation is O(log N) only along filled paths: here only administrators commit, so nodes off their paths stay blank and a copath resolves to whole subtrees, which makes a rotation O(N) in practice (a 1,000-member first build also exceeds the 256 KiB root-manifest limit). Large groups use flat CAS lockbox sets instead. Tree epochs accept write-once grant boxes; a grant to a member that already holds the epoch is `box_already_exists` unless an administrator replaces it.
- **Revocation (`session.removeMember`):** removing a member always rotates every group whose latest epoch it holds, in the same operation (`rotation_required` otherwise), and the host closes revoked peer sockets. Still-authorized offline peers rewrap pending ops under the new epoch while preserving `authorTimestampMs`, `author`, `opId` and signature.
- **`session.wipeSecrets()`** zeroes held keys on this device.
- **Security note on `open` history admission:** key disclosure cannot be undone. For strict post-revocation confidentiality, rotate before distributing new ciphertexts or schedule an active history admission policy.

## History admission (`$admission.schedule`)

Ordinary apps use `open` (the default). Optional kinds: `signed-frontier`, `threshold-quorum`, `member-quorum { threshold, scope? }` (by convention `scope: 'admission:attest'`; without a scope, administrators count), `optimistic-challenge`, `merkle-anchor` and `pinned-checkpoint`. History admission never assigns order and never blocks local authoring. The session surface is `session.admission.{status, opStatus, equivocations, schedulePolicy, pinCheckpoint, pinFrontier, createCheckpoint, bootstrapFromCheckpoint, submitEvidence}`; `tendril admission ...` wraps it (see [CLI](tools/CLI.md)).

## A-la-carte governance (`$admission` reducers)

Every page chooses its `$admission` reducer at genesis (`createPageGenesis({ authority })` or `npm run init -- <slug> --authority ...`):

| Mode | Reducer | `privateLog` | Best for | Security UX requirement |
| --- | --- | --- | --- | --- |
| **Private attested (default)** | `chronolog/admission` (`attestedAdmission`) | `true` (E2EE) | Personal & team pages with OAuth sign-in, auto-admission, and on-log org-group rules (`groupPolicy`, Team plan). | Default user expectation; no warning banner needed. |
| **Zero-OAuth public read-only** | `chronolog/admission` (`openAdmission`, `openRead: true, openWrite: false`) | `false` | Public microsites, docs, live dashboards, embeds. Anyone syncs without signing in; only listed writers/admins edit. | Show a "Public · Read-only (unencrypted)" banner (`mountGovernanceBanner` in `shared/helpers/governance.mjs`). |
| **Zero-OAuth public open-write** | `chronolog/admission` (`openAdmission`, `openRead: true, openWrite: true`) | `false` | Guestbooks, polls, community boards (pair with `chronolog/rls` write predicates). | Show an explicit warning: unencrypted public log, anyone with the link can submit signed entries. |
| **M-of-N Multisig** | `chronolog/admission` (`multisigAdmission`) | `true` | Shared workspaces where membership/policy changes need `M` of `N` approvals (`propose` / `approve` / `cancel`). | Show the active threshold and pending proposal count. |
| **Custom ES Module** | `createAdmission({ base, authorize, verify, admit, query })` or `defineAdmission(model)` | `true` or `false` | Reputation, WebAuthn P-256 (`crypto@2` `verifyP256`), token-gated, invite-tree, or cross-topic invariant policies. An overlay `authorize` can only tighten its base. | Describe the custom policy clearly to visitors. |

On `openAdmission` pages (`openRead: true`), anonymous visitors connect with `openPublic` read access. Host management (`_tendril/manage`), Hosted MCP (`_tendril/mcp/*`), outbound OAuth (`_tendril/connections/*`), and org groups (`_tendril/groups/*`) remain `403` for anonymous `openPublic` callers. Org group rules live only on the log (`groupPolicy`).

CLI shortcuts:
- `npm run init -- <slug> --authority open --open-write false` (public read-only)
- `npm run init -- <slug> --authority open` (public read & write)
- `npm run init -- <slug> --authority multisig --signers <pk1,pk2> --threshold 2`
- `tendril --page <slug> admission set-open '{"openRead":true,"openWrite":false}' --operation adm-1`
- `tendril --page <slug> admission multisig-propose '{"kind":"setMember","member":{...}}' --operation ms-1`
- `tendril --page <slug> admission multisig-approve <id> --operation ms-2`
- `tendril --page <slug> admission remove-member <pk> --operation rm-1` (always rotates)
- `tendril --page <slug> simulate '[{"topic":"$admission","input":{...}}]'` (dry run before a destructive change)
- `tendril --page <slug> seals seal '{"reducers":["db"],"paths":[{"topic":"$admission","path":"schedule","mode":"frozen"}]}' --operation seal-1`

## Scoped passes, private groups & social recovery

- **Scoped & expiring passes (`scopes`, `expiresAtMs`):** `session.admitMember` accepts `scopes` (e.g. `['drafts:write']`) and `expiresAtMs`. Expired passes stop working deterministically once `op.authorTimestampMs > expiresAtMs`, with no admin online; `ctx.can('scope:drafts:write', tx.author)` and `chronolog_can('scope:drafts:write')` enforce scopes against `$admission`.
- **Topic-level confidentiality:** create an envelope group with its topics in one op (`session.groups.create({ members, topics: { 'admin-notes': { module: 'chronolog/sql' } } })`). The kernel rejects any op on those topics not encrypted under that group.
- **Row-level confidentiality:** bind `groups: { module: 'chronolog/groups', export: 'privateGroups' }`, create a private group with `session.groups.create({ registry: 'groups', members })`, store `session.groups.seal(groupId, payload, { registry: 'groups' })` in a row, enforce it at write time with `chronolog/rls` `groupBoxPolicy(col, groupIdCol, 'groups')`, and hydrate query results with `session.groups.unsealRows(result)` (unauthorized cells become `null`). `session.sealFor()` / `unseal()` seal to explicit recipients (`sealRecipientsPolicy`).
- **Threshold social recovery (`setupTrustedContacts` / `mountRecoveryPanel`):** configure `M`-of-`N` trusted contacts (`session.setupSocialRecovery`). Guardians hold only HPKE-sealed Shamir shares and **cannot decrypt page content**. A replacement device requests recovery with a 6-digit match code; `completeSocialRecovery()` restores every held group key (`restoredGroups`) once `M` contacts approve.
- **Quiet public-page anti-spam (`openAdmission`):** admins can enable `requireVouch: true` (`setAntiSpam`) and vouch for authors (`vouchAuthor`) without captchas or forced accounts.

## Row-level application permissions (`chronolog/rls`)

Cryptographic membership (`reader`, `writer`, `administrator`, `publisher`, scopes) is independent of fine-grained SQL permissions. Inside any `chronolog:sqlite` reducer, install Postgres-style write RLS triggers with `applyRls(db, policies)` using `actor()`, `op_id()`, `op_time()`, `chronolog_can()`, `chronolog_topic_query()`, `groupBoxPolicy()` and `sealRecipientsPolicy()`, and optionally let non-admin writers create, index, alter, and drop their own tables via `getOwnedTables` / `recordTableOwners`. See [State models](STATE_MODELS.md).
