# Paranoid mode (design)

> **Decisions (product owner, 2026-11-29):**
> - One per-page switch turns off every optimization that trades security for speed. It replaces strict mode (breaking rename, no compatibility).
> - It is on-log `$admission` state, so every device and the blind host (which replays public `$admission`) see the same value.
> - An account default (`defaults.paranoid`, dashboard) holds for pages agents create, and the host enforces it.
> - A user with the preference on sees every page they take part in that is not paranoid flagged, in the dashboard, in the page and in `tendril status`. The preference itself is never put on any log.

Status: implemented (stages 1–6 of the paranoid/checkpoint work). Chronolog P1 and P2 landed in 909c603a.

## 1. On-log representation

**Paranoid is `$admission.admission.mode === 'paranoid'`** (the std `chronolog/admission` value; **P1, done**). `setMode` accepts only `attested` and `paranoid`; a stored `'strict'` from before the rename reads as paranoid, a fail-safe the host and Tendriller checks share. While it is set, the std `snapshotTrust` query answers `'none'`. Tendriller exposes the mode only as *paranoid*; `attested` appears in no Tendriller API, CLI or UI.

Turning it on is **one public op** (`admission.paranoid(true)`), whose updates are:
1. `$admission { action: 'setMode', mode: 'paranoid' }`
2. `$admission { action: 'setSnapshotTrust', mode: 'none' }`
3. `$reducers { unmetered: { remove: [...current list] } }` when the list is non-empty. If `$seals` freezes it, the op is sent without this update and the result says `fuel: 'unmetered (sealed)'`.

The op then removes passkey keyrings. Turning it off is one op: `setMode attested` + `setSnapshotTrust administrators`. The unmetered list is not restored, and the result says so. While paranoid is on, `admission.snapshotTrust` refuses another value (`PARANOID_SNAPSHOT_TRUST`). The std reducer, the host and every Tendriller check also treat paranoid as `none`, whatever `snapshotTrust` says, so a concurrent field-level LWW merge cannot reopen the trust.

Both ops start with the device's own attestation when the reducer would not yet count it as an owner device (§4): a fresh host attestation in a self `setMember`, plus `addAccount` of its account id when entering paranoid mode on a page that names the owner only by email digest (an unclaimed agent page).

The change takes effect from the op onward. Earlier admissions, keyrings already used and bundles already adopted stay as they are. The result and the UI say: "Members admitted before stay; review them with `tendril page devices <slug>`."

`createPageGenesis({ paranoid: true })` / `openPageGenesis({ paranoid })` write `mode: 'paranoid'`, `snapshotTrust: 'none'` and `fuel: 'metered'` into genesis.

## 2. Inventory: optimizations that trade security for speed

| # | Optimization | Where | Paranoid behaviour |
| --- | --- | --- | --- |
| 1 | `snapshotTrust: 'administrators'` (app bundles adopted without replay) | Chronolog `snapshot.ts`; `session/admission.mjs` | `none` (op update 2) |
| 2 | Provisional `verify` bundles that serve reads before replay | same | `none`: no foreign bundle |
| 3 | Control snapshots in `?bootstrap=1` | `server/src/control-snapshot.ts`, `participation.mjs` | host refuses and does not serve them; client never uploads |
| 4 | Admin checkpoint writer | `participation.mjs` ([Admin checkpoints](ADMIN_CHECKPOINTS.md)) | off |
| 5 | Mailbox compaction on snapshot store | `app-snapshot.ts` `compactableEnvelopes` | off: full history stays for replay |
| 6 | Attested auto-admission of the owner's signed-in devices | `session/admission.mjs` `classify`; std `preauthorizedGrant` | refused (reducer: `attestation_policy_mismatch`) |
| 7 | Agent auto-admission with `agentGrant` | same | refused (same reducer rule) |
| 8 | Invite redemption without approval | same | held for approval (std rule) |
| 9 | Org-group automation (host-attested group → admin device admits) | `admission.mjs` `adminDuties` | **skipped while paranoid** |
| 10 | Passkey keyrings, account-wide broker | `session/keyring.mjs`, `server/src/passkey-broker.ts` | all keyrings removed and setup refused, **page scope included**: a keyring self-admits, so it is auto-admission (Q1, decided) |
| 11 | Hosted MCP (host-trusted) | `server/src/mcp-participant.ts` `mcp/connect`, `mcpRequest` | `connect` refused (`paranoid_hosted_mcp`). Existing connections stop serving; disconnect stays allowed |
| 12 | Pinned-file grant cache (revocation lag ≤ 5 s) | `server/src/pinned-grants.ts`, DO `claim/publication-files` | DO answers `{ grant: null }`, so the router authorizes every file |
| 13 | Unmetered page reducers (`fuel: 'trusted'`, `$reducers.unmetered`) | `admission.mjs` genesis; Chronolog `fuel-policy.ts` | list cleared (op update 3). Std bindings stay unmetered: they are fixed, differential-tested jets with identical outcomes, and metering them would only turn a hypothetical std hang into a deterministic rejection (a liveness change, not an integrity one). Not recommended |
| 14 | Persisted live-view paint before the Worker opens | `persisted-view.mjs` | kept: it is this device's own verified data |
| 15 | Removed-device self-wipe after two syncs | `admission.mjs` | kept (not a speed trade) |
| 16 | Public branding & third-party public deps in two-layer private builds | `page-derivation.mjs` (`buildTwoLayerPrivatePage`) | forced off (`publicBranding: false`, `publicDependencies: false`): only the generic Tendriller shell, Worker/WASM, and `@tendriller/kit` stay in the public layer |

**Not coverable by a page flag (flagged):**
- (a) Host-served shared boot shell on first visit (sign-in exchange document, generic shell, service worker, module hints). Every web page trusts the host for its first code load, though two-layer encrypted publications reduce that to one generic, auditable open-source shell rather than per-page server-rewritten HTML.
- (b) One agent key across all its pages (`tendriller.json`): it is per agent, not per page.
- (c) Discovery presence and relay metadata are host-visible on every page.
- (d) History admission `open` (default schedule): it orders nothing, so there is no speed trade to undo. Choosing a quorum schedule stays a separate decision.
- (e) `openAdmission` pages admit anyone by design: `paranoid on` is refused there (`PARANOID_OPEN_PAGE`).

## 3. Enforcement points

- **Every replica** (std reducer): rows 6–8, the trust from update 2 and the downgrade rule (§4).
- **Tendriller client:** rows 3, 4, 9, 10, plus the `admission.snapshotTrust` guard.
- **Host (blind replay of `$admission`; `paranoid(state) = admissionPolicy(state)?.mode === 'paranoid'`):** rows 3, 5, 11, 12, the snapshot endpoints, and its own copy of the downgrade rule (§4) as defence in depth. The DO mirrors the flag into D1 `tendrils.paranoid` whenever a commit changes it (`commitControlState`), for the dashboard (§6).

## 4. Downgrade rule: an agent alone cannot turn it off

**Rule (every replica, P2 done):** a `setMember` whose host attestation verifies records `attested: { accountId, subject, attestation }` on the member (a missing subject means `device`). The host names the subject in every attestation it signs: `agent` for agents (`issueAgentAttestation`), `device` for browser devices (`attestDevice`, owner and invitee alike). Passkey keyrings are admitted by an administrator without one, so they record none. While paranoid, the std reducer accepts `setMode` away from paranoid, `setSnapshotTrust` other than `none`, `pinHostKey` and `addAccount`/`removeAccount` only from an administrator whose recorded attestation re-verifies against the current `hostKey` and the log, with `accountId ∈ admission.accounts` and subject `device`. Anything else is `paranoid_downgrade_forbidden`. An admin agent cannot forge this: it can admit a key with any `subject`, but not a host signature over it.

A device that never recorded an attestation (the creator of a browser-first page, a genesis member) records its own in the paranoid op itself (§1), so the owner can always turn it off from a signed-in device. Residual: a page created paranoid that names the owner only by email digest (an unclaimed agent page) cannot add the owner's account id afterwards, since `addAccount` is gated too. Its owner cannot turn paranoid off. Create such pages after claim, or turn paranoid on from an owner device, which adds the account id first.

**Host (defence in depth).** `syncControlState` also refuses such an op (`refusedFacts` reason `policy`, error `paranoid_downgrade_forbidden`) and never relays it, with a narrower test: an administrator whose `member_accounts` row is the owner account itself, and no agent, keyring or hosted MCP key. The earlier residual risk is gone: a compromised agent that pushes the op directly to peers gets it rejected by their replicas too.

For a page that must never downgrade, `--seals '{"paths":{"$admission":{"admission":{"mode":"frozen"}}}}'` makes the setting irreversible for everyone.

## 5. Account default (`defaults.paranoid`)

- **D1:** `accounts.default_paranoid INTEGER NOT NULL DEFAULT 0` (migration `0012_paranoid.sql`) and `tendrils.paranoid INTEGER` (NULL = not yet known), plus `page_participants(account_id, page_id, role, recorded_at)` (§6).
- **Dashboard:** the settings form (`/dashboard/settings`, `server/src/accounts/keys.ts`) and `PATCH /api/account/settings { defaultParanoid }`, owner-only (same session and origin checks as `autoDeleteArchived`).
- **Agents (read-only):** `GET /api/agent` (`agentSelf`) gains `account_defaults: { paranoid }`. `tendril page new` reads it and passes `paranoid` to `openPageGenesis`; `--no-paranoid` cannot override a required default (the host would refuse anyway). Hosted MCP page creation does the same.
- **Host enforcement:** `initializeGenesis` (create, first publish, and the genesis install that claim triggers) refuses a genesis whose `$admission` is not paranoid when the owner account, or for an unclaimed agent page the claiming account, has the default on: `400 paranoid_required` with hint "This account requires paranoid mode for new pages: create the page with `tendril page new … ` (it applies the account default) or turn the default off in the dashboard settings." Claiming an existing non-paranoid unclaimed page under such an account is refused the same way.

**Threat model: compromised agent, default on.**
- It **cannot** create a non-paranoid page under the account (host refuses), turn paranoid off (§4; every replica refuses it), connect hosted MCP, auto-admit devices or agents, or get its bundles adopted without replay.
- It **can** (as the page's admin, which it usually is) approve new members explicitly, read and write all page data, remove the owner's devices, rotate keys and change reducers unless sealed. The standard reducer rejects its downgrade even when gossiped directly (§4), but an administrator can replace an unsealed reducer. Keep agents non-admin (`--agent-grant writer`) where that matters, and seal the admission reducer when its policy must remain fixed.

## 6. Flagging pages a paranoid user takes part in

**Data sources (host).**
- Own pages: `tendrils.owner_account`.
- Pages taken part in: per-page DO `member_accounts` (attested memberships, written in `recordMemberAccount`), `invite_redemptions`, `guest_accounts` (guest links) and `page_sessions` (OAuth page sessions). The DO mirrors each new `(account, page, role)` into D1 `page_participants` (`INSERT OR IGNORE`, via `waitUntil`, like `page_group_rules`).
- The paranoid flag: `tendrils.paranoid`, mirrored from the DO's replica.

**Dashboard.** `listAccountPages` returns `paranoid` per page. A new "Shared with you" section lists `page_participants` rows for the account that are not owned by it. When `default_paranoid` is on, both lists show a "Not paranoid" badge on pages whose `paranoid` is not 1.

**In page.** No extra request: when the host serves a page document to a navigation (`Sec-Fetch-Mode: navigate`) of a signed-in viewer whose account prefers paranoid pages, and the page is not paranoid, it adds `paranoia: { notice: [...trades] }` to that document's `__TENDRIL__` config (`server/src/paranoid.ts` `viewerParanoiaNotice`, `server/src/files.ts`). Otherwise the field is absent. Such a document is served `private, no-store` with `Vary: Cookie`, no ETag, and is never memoized, so no cache holds one viewer's notice; the copy the service worker saves for offline use is a non-navigation fetch and never carries it. The sign-in exchange document is per-request and `no-store` too. The host reads the preference from D1 (held per isolate for up to 60 s; the dashboard setter forgets it at once in its own isolate) and the trades from its control replica. `trades` names what the page does: `admin-snapshots` (snapshotTrust administrators), `verify-snapshots`, `auto-admits-devices` (mode attested with accounts), `agent-auto-admit`, `keyrings`, `hosted-mcp`, `unmetered-code`. The runtime notice (`runtime/src/paranoia-notice.ts`, dismissible per page in localStorage) reads, for example: "This page trusts administrators' snapshots without checking them and admits signed-in devices automatically." On the owner's own pages (`viewerRole: "owner"`) it names how to turn paranoid mode on. A launch the service worker answers from its saved copy shows no notice; the next network-served navigation does.

**Privacy.** The preference exists only in D1 `accounts` and reaches only that viewer's dashboard, that viewer's own navigated documents (as the notice, only when it applies), and the account's agents. Nothing goes on any log. The runtime takes `paranoia` out of the configuration at start, so `tendril.config` never carries it. Residual: the page's own code runs in the viewer's browser and could read the document's config (an inline classic script runs before the runtime) or the notice DOM and write it to the log. This is the same trust every page's code already has over what it renders. The notice renders in a closed shadow root, which keeps it from casual reading but cannot hide it from hostile code.

**Agents.** `GET /api/agent/pages` rows gain `paranoid`. `tendril pages` and `tendril status` print `not paranoid` beside such pages when `account_defaults.paranoid` is on.

## 7. CLI and UI

- `tendril page paranoid <slug> [on|off]`. With no value it prints the state. It replaces `tendril page mode`.
- `tendril page devices <slug>`: the roster review the paranoid-on result points to.
- `tendril page new … [--paranoid|--no-paranoid]`; the account default applies when neither is given.
- `admission.paranoid(on)` (page owner API) replaces `admission.mode`. The Devices and access status carries `paranoid: boolean` instead of `mode`, and the waiting phase stays `waiting-approval`. Reason code `strict_mode` becomes `paranoid_mode`.
- Devices and access: one checkbox, "Paranoid mode: verify everything yourself; slower page loads", replacing the strict-mode one.

## 8. Tests

Std reducer refusal under paranoid (attested, agent, invite). The paranoid-on op updates all three fields atomically. `snapshotTrust` guard. Keyring removal and refusal. Org automation skipped. Host: snapshot 403/204, control snapshot refused, compaction off, hosted MCP refused, pinned grant null, downgrade refused for agent and non-owner keys and accepted for an owner device, on the host and, reducer-level, on every replica (`scripts/test/admission-policy.test.mjs`: agent and other-account administrator refused, owner device and browser-first creator accepted, email-only owner adds its account id; a sealed downgrade rolls back self-attestation, mode and trust atomically), D1 mirror of `paranoid`. Default: `paranoid_required` at genesis install and at claim, and the agent tooling applies it. Document notice: only in the preferring viewer's own navigated document, `no-store`, absent otherwise (`server/test/paranoia-notice.public.test.ts`). CLI `page paranoid`. Devices-view checkbox.

## Open questions

- **Q1 (decided):** No. A keyring self-admits without approval, so paranoid mode allows no passkey keyrings, page scope included.
- **Q2:** Should paranoid also require `minSuite: 'xwing'` for new epochs? It is a confidentiality floor, not a speed trade, so it is left out.
