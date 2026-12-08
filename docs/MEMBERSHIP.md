# Membership, admission, seals, and key groups

Cross-log maintained admission and Home links are described in [verified information sharing](INFORMATION_SHARING.md). A verified source condition supplies imported relations at a settled position; target Datalog policy supplies roles.

In Chronolog, cryptographic membership, capabilities, invites, seals, key groups, publishing rules, `fuel_budget`, and trust axes are expressed in **one Datalog authority** (`@chronolog/datalog`, Biscuit-style surface syntax, specified in `DATALOG_SPEC.md`) over monotone sets and clock-stabilized registers:

- **One authority language:** Standard presets (`attestedAdmission`, `openAdmission`, `multisigAdmission`, settlement verifiers, publishing/routing, builder trust, notifications, and 3-axis Paranoid rules) compile to both the general **SQL/DBSP + DRed** incremental evaluator (recursive deletion on revocations and rewinds) and the statically bundled 75 KB pure-WASM Rust **`authority-jet.wasm`**, committing bit-identical **prolly-tree** `authorityRoot`s (`@chronolog/prolly`) with per-height CAS snapshots (`@ position`) and on-demand provenance.
- **No `blindHostMode`:** Under the flow rule, a zero-key host is simply a participant holding `{ 'public' }`. It evaluates public assertions with the exact same Datalog semantics as every other peer, while labelled assertions inside a key group are evaluated only by holders of that group. (Hosted MCP is the one host-trusted exception; see [MCP agent guide](MCP_AGENT_GUIDE.md).)
- **Selective-disclosure authority proofs:** Proof-relevant relations declare `hash-keyed` proof keys by default (`H(domain_sep || key)`, so non-membership proofs of revocations or grants bracket opaque 256-bit hashes with zero plaintext identifier leakage) or `order-keyed` keys for range queries, verified in kilobytes of pure JS without SQLite WASM.
- **Seals & key groups:** Irreversible `seal` facts pin program/ruleset hashes, cryptographic suite floors, and domain path invariants (private path and reducer seals live under each group's encrypted label). Envelope key groups live in public key-group assertions (`default` plus opaque 64-hex ids); private groups live inside encrypted partitions.

## Roles and `can`

Members carry `reader`, `writer`, `administrator`, `publisher`, optional `scopes` and `expiresAtMs`, and `admittedBy`. Every permission check — in reducers (`ctx.can(action, resource)`), SQL RLS (`chronolog_can(action, resource)`), services, sync, and signals — answers one query: `can(principal, action, resource) @ position`, reporting its position, committed view cut, on-demand provenance proof, and **enforcement kind** (`cryptographic` vs. `service`, with Hardened Data Path / Paranoid refusing every `service`-enforced path).

Invite caps (`maxUses`) use deterministic Datalog ordered **`rank`** by position, and coarse `O(1)` ingress rate limits use Datalog **tumbling rate windows** with deterministic bucket expiry/GC (`chronolog/quotas` remains as a standard-library fold reducer/helper for application-level continuous token buckets, variable costs, and cooldowns).

## Genesis, 1-RTT boot & self-admission lifecycle

1. **Genesis (`createPageGenesis` / `openPageGenesis`):** The creator pins the kernel ruleset, initial Datalog rule sets (creator as administrator/publisher, `hostKey`, `accounts`, optional settlement contract), seals, key-group policy, and releases; generates epoch 0 of the `default` group locally; and submits genesis once.
2. **1-RTT boot & self-admission:** A returning authenticated principal receives genesis, latest authority and readable-domain settlement statements, its prolly-tree authority proof, and the best acceptable checkpoint claim in **1 RTT** (`GET _tendril/application?bootstrap=1`). A brand-new unauthenticated device receives public genesis and public authority state in RTT #1, enrolls its ML-DSA-65 signing key and mandatory ML-KEM-768 `wrapKey` with a fresh single-use proof (`issuedAt` + `nonce`) to receive a short-lived `chronolog/host-attestation/v2` (`signHostAttestationV2`, bound to `logId`, `wrapKey`, `subject`, and `expiresAtMs`), and **self-admits** in RTT #2 by signing a join assertion checked against the authority clock's `statement.time` (no member needs to be online when a pre-sealed passkey keyring, Personal Home recovery box, or invitation capsule exists; under a clockless author clock, attestation self-admission is disabled or strictly bounded so joins cannot be backdated across a revocation).
3. **Member-assisted admission (`session.admitMember`):** When no pre-sealed box exists, any online key-holding member verifies the attestation and atomically asserts membership and seals retained-epoch lockboxes for the newcomer's ML-KEM-768 `wrapKey` (non-admin members may admit only a host-attested newcomer outside Hardened Admission, never a removed key, and only with the exact pre-authorized role or unexpired/uncapped invite). Once an account has a member device, its next device needs no invite; `tendril page remove-account <slug> <account-id>` removes all devices of that account.
4. **Unlocking:** The newcomer opens its lockbox, TreeKEM copath box, or PQ-MLS external commit / welcome, and materializes application state.

Every rejection except `operation_conflict` consumes the operation's idempotency key, so a retry after a rejection needs a new operation id.

## Passkey keyrings (self-admission of the owner's devices)

A **keyring** is a reader-only member (`subject: 'keyring'`, scope `keyring:account` or `keyring:page`) whose ML-DSA-65 and ML-KEM-768 keys derive from a passkey's WebAuthn PRF output (`contract/keyring.mjs`). An administrator admits it once, sealing every retained epoch to it; later rotations seal to its public keys with no passkey prompt. A new device of the owner's account rebuilds the keyring keys, opens the keyring's lockboxes (checked against each epoch's `keyCommitment`), and asserts self-admission and boxes to its own wrap keys in one round trip after bootstrap with no other member online.

Keyrings are enabled under default and Intermediate Admission and **disabled under Hardened Admission (Paranoid)** (turning on Paranoid removes them and rotates keys). See [Passkey unlock](PASSKEY_UNLOCK.md) and `tendril page passkey`.

## 3-axis hardening, Paranoid preset & downgrade guard

Hardening is configured along **three independent on-log trust axes**. **Paranoid** is the preset that sets all three to Hardened (replacing the former separate "strict" mode, which was only the admission axis):

| Axis | Default (speedy) | Intermediate / Hardened (opt-in) |
| --- | --- | --- |
| **Admission** | Service attestation, self-admitted | **Intermediate:** keyring box required. **Hardened (Paranoid):** member co-signature or M-of-N approval (passkey keyrings disabled). |
| **Data path** | Sequencer clock, service-claimed authority/checkpoint roots, `service`-enforced read rules, hosted MCP | **Hardened (Paranoid):** author or committee clock; local replay or member claims only; `service`-enforced paths and hosted MCP refused. |
| **Metadata** | Visible outer author, `authorTime`, labels, sizes, Layer-2 opaque notification tags | **Hardened (Paranoid):** outer encrypted envelopes hide `author` (anonymous `mailboxTag`) and `authorTime` (inner values kept for key holders; blind clocks use `arrival` order), power-of-2 padding, no public branding, Layer-1 position wakeups only (Layer-2 opaque tags off). |

- **Downgrade guard (`subject: 'device'`):** All three axes are governed and sealable on-log. In the default governance rule set, weakening any axis away from Hardened (or changing `hostKey` / owner accounts while hardened) requires an owner-account administrator whose recorded attestation carries **`subject: 'device'`** (`paranoid_downgrade_forbidden` otherwise), preventing a compromised admin agent from silently downgrading a hardened log. See [Paranoid mode](SECURITY_SCENARIOS.md#paranoid-mode).
- **Signal rules:** `can(Principal, signal, Topic)` replaces ad-hoc signal rule tables; unmatched signals are denied, and `agent/*` topics are accepted only from agent members.

## Snapshot verification and client version

Thin clients on the default Data Path may accept service-claimed `authorityRoot`s and checkpoint claims for 1-RTT boot while verifying them asynchronously in the background; Hardened Data Path refuses service-claimed roots altogether and requires local replay or trusted member claims. See [verified checkpoints](VERIFIED_CHECKPOINTS.md).

`$admission.minClientVersion` (or the equivalent `min_client_version` register) remains an optional advisory SemVer 2.0.0 hint surfacing `session.status.clientUpgradeRecommended`; an incompatible pinned kernel ruleset or deterministic runtime fails fast so replicas never diverge.

## Key groups & declared groups

Every encrypted part of a page log is a key group: the page's own (every member holds it) and one per declared group.

- **Declared groups (`tendril.json` `"groups"`):** `{ "journal": { "members": ["owner"], "agents": false, "topics": ["journal"] } }` puts the topics in a domain of their own (`g-journal`) encrypted under a key group of their own. Members are `owner` (the owner accounts and their passkey keyrings), `agents`, `role:admin|writer|reader` (that role or a stronger one), `account:<id>`, `pk:<hex>`, `home-recovery`; `"agents": false` keeps agent and hosted MCP accounts out. Groups are fixed when the page log is created (`tendril page init`, or the first browser of a browser-first page, whose Worker passes `groups` from `domain.mjs` to `servePageWorker`).
- **Who holds a group** is the log's `group_policy` for it, set by an administrator (`tendril --page <slug> groups add-member|remove-member <label> <member>`, `tendril page groups <slug> [--apply]` to match the declaration). Members deliver a group's keys only to members the policy admits, and only such a member may start the group's next epoch, so whoever is left out never learns the key: an agent that creates a page leaves an `agents: false` group unkeyed, and the owner's first device keys it.
- **Leaving a group rotates it:** removing a member, demoting it, or narrowing the policy marks the group stale; the remover rotates the groups it holds in the same step, and an entitled administrator's device rotates the rest on its next sync.
- **Not entitled is not waiting:** a member outside a group reads everything else; its status does not wait for that group's keys, and a write to the group's topics is refused at once (`GROUP_NOT_HELD`).
- **Who can see it:** `session.groups.visibility(topic)` and kit `mountVisibilityLabel` say "Only you", "You and Bob", "Everyone on this page" or "Not shared with you"; a viewer outside a group learns nothing about its holders. `session.groups.status()` / `tendril --page <slug> groups status` list each group, whether it is keyed (`exists`) and whether this device holds it (`held`).
- **Metadata:** group and topic names, and each policy (roles, account ids), are public on the log like every page log's topic names; contents are encrypted. Row-level private groups (`session.groups.seal`) are not on the page log yet.

## 2027-ready Post-Quantum Cryptography: Key-Tagged TreeKEM, PQ-MLS & revocation

Chronolog and Tendriller are **pure post-quantum** — zero classical-only Ed25519 or X25519 anywhere:

- **Algorithms:** Pure **FIPS 204 ML-DSA-65** signatures, **FIPS 203 ML-KEM-768** KEM/HPKE (`hpke-mlkem768-aes256gcm`), and **AES-256-GCM** (`hkdf-aes-256-gcm` per-op subkeys with group id bound in AEAD AAD). Unknown or classical-only suites are rejected (`box_suite_invalid`), and suite floors are sealable on-log so no principal can downgrade a group.
- **Suite 1 — Key-Tagged TreeKEM (default):** Flat (with public-CAS `boxesRef` shards for large rosters) or `distribution: 'tree'` (`chronolog-keytree-dag/v1` with `targetPubKeyHash`-tagged copath boxes), per-group `minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor` + `mailboxVerifyKey`, `rotateOnRemove`, and `maxOpsPerEpoch`.
- **Suite 2 — 2027-ready PQ-MLS (`MLS_256_MLKEM768_AES256GCM_SHA256_MLDSA65`, opt-in):** RFC 9420 TreeKEM, key schedule, handshake commits, and **external commits** instantiated strictly with ML-KEM-768 + ML-DSA-65 + AES-256-GCM + SHA-256 as a pinned deterministic WASM suite. Handshake commits live in an `arrival`-ordered key domain; `verifyMlsCommitDeterministic` validates tree transitions, active-leaf coverage, and post-removal exclusion with **zero RNG and zero wall-clock imports**. A long-offline member whose epochs were pruned rejoins via a policy-authorized **external commit** (using its keyring, recovery box, or invite). The suite runs on the participants (browser Worker or Node), never in the log service, so a PQ-MLS log works on every log service tier.
- **Revocation, `minWriteEpoch` & honest offline-writer rewrap retry:** Removal at settled position `M` is final at `M`; the sequencer rejects later facts from the removed key at ingress, closes its sockets, and requires a rotation assertion (verified by lockbox absence in Datalog for TreeKEM or by the pinned PQ-MLS suite). Affected groups whose keys are offline suspend writes under the exposed epoch via a signed `minWriteEpoch` until an authorized holder rotates them. When an **honest offline writer** reconnects with local edits encrypted under a superseded epoch, its client automatically fetches the new epoch key, **rewraps (re-encrypts)** the edits (re-binding any signed outer notice header), and re-submits them so offline work is never lost.
- **Epoch-rotation wakeup fallback & notifications:** Because Layer-2 opaque notification tags (`HMAC(notifyKey, selector)`) rotate on every group epoch change, every epoch rotation automatically emits a **Layer-1 content-free position wakeup** so sleeping Web Push clients and offline agents wake once, sync the new epoch key, and re-register their tags. Layer-2 tags ride in signed outer notice headers verified against the pinned notification view after decryption; confirmed `bad_notice` evidence revokes a sender's `notify` capability.
- **`session.wipeSecrets()`** zeroes held keys on this device.

## Settlement contracts & history admission

Ordinary apps default to a hosted sequencer contract (or `open` clockless mode for P2P/Paranoid). Optional history-admission kinds (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`, `pinnedFrontier`) and Raft CFT / Tendermint BFT committees are unified as on-log **settlement contracts** with height-stratified verification, exact committed `links`, and takeover clauses (`recoveryFence`, competing-takeover conflict halts, committee finality protection, supersession vs. same-epoch equivocation). See [CLI](tools/CLI.md).

## A-la-carte governance & sovereign 3-layer fuel / gas

Every page chooses its Datalog authority preset at genesis (`attestedAdmission`, `openAdmission` with `openRead`/`openWrite` and optional host passes, `multisigAdmission`, or a custom Datalog ruleset / predicate program):

| Mode | Preset | `privateLog` | Best for | Security UX requirement |
| --- | --- | --- | --- | --- |
| **Private attested (default)** | `attestedAdmission` | `true` (E2EE) | Personal & team pages with OAuth sign-in, self-admission, and on-log org-group rules (`groupPolicy`). | Default user expectation; no warning banner needed. |
| **Zero-OAuth public read-only** | `openAdmission` (`openRead: true, openWrite: false`) | `false` | Public microsites, docs, live dashboards, embeds. | Show a "Public · Read-only (unencrypted)" banner. |
| **Zero-OAuth public open-write** | `openAdmission` (`openRead: true, openWrite: true`) | `false` | Guestbooks, polls, community boards (pair with `chronolog/rls` write predicates and Datalog tumbling rate windows). | Show an explicit warning: unencrypted public log, anyone with the link can submit signed entries. |
| **M-of-N Multisig** | `multisigAdmission` | `true` | Shared workspaces where membership/policy changes require `M` of `N` approvals. | Show the active threshold and pending proposal count. |
| **Custom Datalog / Predicate** | Custom rule set (`bind:rules`) | `true` or `false` | Reputation, WebAuthn P-256, token-gated, invite-tree, or custom domain governance. | Describe the custom policy clearly to visitors (requires Node 22+ fallback service if non-jetted). |

**Sovereign 3-layer fuel & gas policy:** Every page is metered by default via three composable on-log layers:
1. Fixed deterministic **`UsageVector`** counters (`wasmOps`, `jsTicks`, `sqlSteps`, `pageReads`, `pageWrites`, `casBytes`, `bytesHashed`, `sigVerifies`) weighted by a sealable **`CostSchedule`** register parameterized into one native **`FuelMeter`** jet (zero runtime double-wrapping, identical units across native jets and WASM).
2. **`fuel_budget(Principal, Topic, Budget)`** derived in Datalog (constant per-topic caps, optional `unmetered` allowlist cleared under Paranoid, role/tumbling-window quotas, or prepaid gas checks; see [Fuel tier](SECURITY_SCENARIOS.md#fuel-tier)).
3. Optional pinned **`fee_policy`** pre/post fold hook and **`perStatementMaxFuel`** block limit, preserving deterministic `UsageVector` in the built-in `outcome` view even on `vm:fuel_exhausted` rollback. Every service and foreign verifier also enforces its own local **`verificationMaxFuel`** safety ceiling.

**Attested org groups & host passes:** Attested org groups (`groups` in host attestations, refreshed via `refreshAttestation`; see [Self-hosted source](SELF_HOSTED_SOURCE.md)) and signed-in host passes on public logs (`grant: 'pass'`, rejected on private logs) compose directly with Datalog authority rules.

## Scoped passes, private groups, social recovery & row-level RLS

- **Scoped & expiring passes (`scopes`, `expiresAtMs`):** Checked deterministically via `can(P, 'scope:<name>', Resource)` and `chronolog_can('scope:<name>')`.
- **Topic-level & row-level confidentiality:** Envelope groups isolate topics (`group:mismatch`); private groups (`chronolog/groups:privateGroups`) + `chronolog/rls` (`applyRls`, `groupBoxPolicy`, `sealRecipientsPolicy`) isolate individual rows while supporting user-owned dynamic tables (`getOwnedTables` / `recordTableOwners`). See [State models](STATE_MODELS.md).
- **Threshold social recovery (`setupTrustedContacts` / `mountRecoveryPanel`):** `M`-of-`N` guardians hold ML-KEM-768-sealed Shamir shares; `completeSocialRecovery()` restores held group keys once `M` contacts approve.
- **Quiet public-page anti-spam (`openAdmission`):** Enable `requireVouch` and vouch for authors without captchas or forced accounts.

## Getting into a private page with every other device offline

**Personal Home** opens pages with nobody else online. Home's recovery code (kept privately, with a passkey, or with the account) is a keyring `keyring:recovery` on Home's log, so a new device of the account opens Home with it; every private page links itself to Home (a keyring `keyring:home` whose secret its creator seals to Home's inbox key, and Home keeps), so a device of the account opens the page through Home with no agent or other device running ([Passkey unlock](PASSKEY_UNLOCK.md#home-authorization-and-encrypted-key-access)). An approval-required page or Home has no account or passkey copies and no Home links.

**Invite links carry the page keys.** An invite created on a private page by a device that holds its keys also admits a reader keyring `keyring:invite:<inviteId>` derived from the link's token (which stays in the fragment, never sent to the host), so the invitee's device opens the page with nobody else online. The keyring retires with the invite: on withdrawal, and when an administrator device opens the page after it expired or was used up (Home as every page's keyring (`docs/design/HOME_KEYRING.md` in the repository)). Approval-required pages' invites carry no keys.

Removing a device withdraws host access and rotates every held group; unheld groups suspend writes under the exposed epoch via `minWriteEpoch` until an authorized browser completes rotation (rewrapping retained private release keys without changing revisions or mirror URLs).

## Encrypted attachments

Private `session.content.put` on a hosted page stores the bytes on the device and their ciphertext on the page's log service, retried on every sync until it arrives. The log service keeps the log's content for as long as the log keeps it; there is no per-item lease. The page owner's `content.status`, `content.retry` and `content.release` extensions (`contentExtensions` in `@tendriller/core/log-admission`, used by `helpers/lazy-media.mjs`) report where an item stands, sync now, and unpin it on this device. From a terminal, use `tendril content put`.
