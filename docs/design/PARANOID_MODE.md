# Paranoid mode (design)

> **Decisions (product owner, 2026-11-29):**
> - One per-page switch turns off every optimization that trades security for speed. It replaces strict mode (breaking rename, no compatibility).
> - It is on-log `$admission` state, so every device and the blind host (which replays public `$admission`) see the same value.
> - An account default (`defaults.paranoid`, dashboard) holds for pages agents create, and the host enforces it.
> - A user with the preference on sees every page they take part in that is not paranoid flagged, in the dashboard, in the page and in `tendril status`. The preference itself is never put on any log.

Status: design; implemented in stages 1, 4 and 5 of the paranoid/checkpoint work.

## 1. On-log representation

The `chronolog/admission` std module validates `admission.mode ∈ {attested, strict}`, and Chronolog is out of scope here. So **paranoid is `$admission.admission.mode === 'strict'`**, and Tendriller exposes it only as *paranoid*. The terms `strict` and `attested` appear in no Tendriller API, CLI or UI. **Chronolog request (P1):** rename the std value to `'paranoid'`, and make the `snapshotTrust` query answer `'none'` while it is set.

Turning it on is **one public op** (`admission.paranoid(true)`), whose updates are:
1. `$admission { action: 'setMode', mode: 'strict' }`
2. `$admission { action: 'setSnapshotTrust', mode: 'none' }`
3. `$reducers { unmetered: { remove: [...current list] } }` when the list is non-empty. If `$seals` freezes it, the op is sent without this update and the result says `fuel: 'unmetered (sealed)'`.

The op then removes passkey keyrings, as strict mode does today. Turning it off is one op: `setMode attested` + `setSnapshotTrust administrators`. The unmetered list is not restored, and the result says so. While paranoid is on, `admission.snapshotTrust` refuses another value (`PARANOID_SNAPSHOT_TRUST`). The host and every Tendriller check also treat `mode === 'strict'` as `none`, whatever `snapshotTrust` says, so a concurrent field-level LWW merge cannot reopen the trust.

The change takes effect from the op onward. Earlier admissions, keyrings already used and bundles already adopted stay as they are. The result and the UI say: "Members admitted before stay; review them with `tendril page members <slug>`."

`createPageGenesis({ paranoid: true })` / `openPageGenesis({ paranoid })` write `mode: 'strict'`, `snapshotTrust: 'none'` and `fuel: 'metered'` into genesis.

## 2. Inventory: optimizations that trade security for speed

| # | Optimization | Where | Paranoid behaviour |
| --- | --- | --- | --- |
| 1 | `snapshotTrust: 'administrators'` (app bundles adopted without replay) | Chronolog `snapshot.ts`; `session/admission.mjs` | `none` (op update 2) |
| 2 | Provisional `verify` bundles that serve reads before replay | same | `none`: no foreign bundle |
| 3 | Control snapshots in `?bootstrap=1` | `server/src/control-snapshot.ts`, `participation.mjs` | host refuses and does not serve them; client never uploads |
| 4 | Admin checkpoint writer | `participation.mjs` ([Admin checkpoints](ADMIN_CHECKPOINTS.md)) | off |
| 5 | Mailbox compaction on snapshot store | `authority.ts` `compactableEnvelopes` | off: full history stays for replay |
| 6 | Attested auto-admission of the owner's signed-in devices | `session/admission.mjs` `classify`; std `preauthorizedGrant` | refused (reducer: `attestation_policy_mismatch`) |
| 7 | Agent auto-admission with `agentGrant` | same | refused (same reducer rule) |
| 8 | Invite redemption without approval | same | held for approval (today's strict rule) |
| 9 | Org-group automation (host-attested group → admin device admits) | `admission.mjs` `adminDuties` | **skipped while paranoid**. Strict mode does not cover it today; this closes the gap |
| 10 | Passkey keyrings, account-wide broker | `session/keyring.mjs`, `server/src/passkey-broker.ts` | all keyrings removed and setup refused, **page scope included**: a keyring self-admits, so it is auto-admission (see Q1) |
| 11 | Hosted MCP (host-trusted) | `server/src/mcp-participant.ts` `mcp/connect`, `mcpRequest` | `connect` refused (`paranoid_hosted_mcp`). Existing connections stop serving; disconnect stays allowed |
| 12 | Pinned-file grant cache (revocation lag ≤ 5 s) | `server/src/pinned-grants.ts`, DO `claim/publication-files` | DO answers `{ grant: null }`, so the router authorizes every file |
| 13 | Unmetered page reducers (`fuel: 'trusted'`, `$reducers.unmetered`) | `admission.mjs` genesis; Chronolog `fuel-policy.ts` | list cleared (op update 3). Std bindings stay unmetered: they are fixed, differential-tested jets with identical outcomes, and metering them would only turn a hypothetical std hang into a deterministic rejection (a liveness change, not an integrity one). Not recommended |
| 14 | Persisted live-view paint before the Worker opens | `persisted-view.mjs` | kept: it is this device's own verified data |
| 15 | Removed-device self-wipe after two syncs | `admission.mjs` | kept (not a speed trade) |

**Not coverable by a page flag (flagged):**
- (a) Host-served code on first visit (sign-in exchange document, service worker, module hints). Every page trusts the host for its first code load.
- (b) One agent key across all its pages (`tendriller.json`): it is per agent, not per page.
- (c) Discovery presence and relay metadata are host-visible on every page.
- (d) History admission `open` (default schedule): it orders nothing, so there is no speed trade to undo. Choosing a quorum schedule stays a separate decision.
- (e) `openAdmission` pages admit anyone by design: `paranoid on` is refused there (`PARANOID_OPEN_PAGE`).

## 3. Enforcement points

- **Every replica** (std reducer): rows 6–8 and the trust from update 2.
- **Tendriller client:** rows 3, 4, 9, 10, plus the `admission.snapshotTrust` guard.
- **Host (blind replay of `$admission`; `paranoid(state) = admissionPolicy(state)?.mode === 'strict'`):** rows 3, 5, 11, 12, the snapshot endpoints, and the downgrade rule (§4). The DO mirrors the flag into D1 `tendrils.paranoid` whenever a commit changes it (`commitControlState`), for the dashboard (§6).

## 4. Downgrade rule: an agent alone cannot turn it off

**Rule:** a public op that ends paranoid (`setMode` to `attested`, or `setSnapshotTrust` to anything but `none` while the mode is `strict`) is accepted only when its author is a member of the page owner's own account (`member_accounts.account_id = owner_account`, recorded from a verified host attestation) and is not an agent (`roster member.subject !== 'agent'` and not in `agent_grants`).

**Reducer route: not expressible today.** Std member records keep `subject`, `admittedBy` and the role flags, but not the attested account. An admin agent can admit a fresh key with any `subject` through an administrator `setMember`. So "non-agent admin" is forgeable at reducer level, and `admittedBy` chains lead back to the agent, which is usually the genesis root. **Chronolog request (P2):** record `attested: { accountId, subject }` on a member only when its admission op carries a host attestation that verifies against `admission.hostKey`, and gate `setMode`/`setSnapshotTrust` away from paranoid (and changes to `hostKey`/`accounts` while paranoid) on `actor.attested.accountId ∈ admission.accounts && actor.attested.subject === 'device'`. Then every replica enforces the rule.

**Interim: host-only.** `syncControlState` refuses such an op (`refusedFacts` reason `policy`, error `paranoid_downgrade_forbidden`) and never relays it. Residual risk: a compromised agent can still push the op directly to peers it is connected to. Their replicas then apply it, and their auto-admission resumes. To blunt that, the Tendriller client computes `effectiveParanoid` from the host-confirmed control state: a downgrade op the host refused stays visible to the device as a refused fact.

For a page that must never downgrade, `--seals '{"paths":{"$admission":{"admission":{"mode":"frozen"}}}}'` makes the setting irreversible for everyone, today.

## 5. Account default (`defaults.paranoid`)

- **D1:** `accounts.default_paranoid INTEGER NOT NULL DEFAULT 0` (migration `0012_paranoid.sql`) and `tendrils.paranoid INTEGER` (NULL = not yet known), plus `page_participants(account_id, page_id, role, recorded_at)` (§6).
- **Dashboard:** the settings form (`/dashboard/settings`, `server/src/accounts/keys.ts`) and `PATCH /api/account/settings { defaultParanoid }`, owner-only (same session and origin checks as `autoDeleteArchived`).
- **Agents (read-only):** `GET /api/agent` (`agentSelf`) gains `account_defaults: { paranoid }`. `tendril page new` reads it and passes `paranoid` to `openPageGenesis`; `--no-paranoid` cannot override a required default (the host would refuse anyway). Hosted MCP page creation does the same.
- **Host enforcement:** `initializeGenesis` (create, first publish, and the genesis install that claim triggers) refuses a genesis whose `$admission` is not paranoid when the owner account, or for an unclaimed agent page the claiming account, has the default on: `400 paranoid_required` with hint "This account requires paranoid mode for new pages: create the page with `tendril page new … ` (it applies the account default) or turn the default off in the dashboard settings." Claiming an existing non-paranoid unclaimed page under such an account is refused the same way.

**Threat model: compromised agent, default on.**
- It **cannot** create a non-paranoid page under the account (host refuses), turn paranoid off through the host (§4), connect hosted MCP, auto-admit devices or agents, or get its bundles adopted without replay.
- It **can** (as the page's admin, which it usually is) approve new members explicitly, read and write all page data, remove the owner's devices, rotate keys, change reducers unless sealed, and gossip a downgrade op to peers it is connected to (§4 residual) until P2 lands. Paranoid mode limits automatic trust. It does not limit an administrator. Keep agents non-admin (`--agent-grant writer`) where that matters.

## 6. Flagging pages a paranoid user takes part in

**Data sources (host).**
- Own pages: `tendrils.owner_account`.
- Pages taken part in: per-page DO `member_accounts` (attested memberships, written in `recordMemberAccount`), `invite_redemptions`, `guest_accounts` (guest links) and `page_sessions` (OAuth page sessions). The DO mirrors each new `(account, page, role)` into D1 `page_participants` (`INSERT OR IGNORE`, via `waitUntil`, like `page_group_rules`).
- The paranoid flag: `tendrils.paranoid`, mirrored from the DO's replica.

**Dashboard.** `listAccountPages` returns `paranoid` per page. A new "Shared with you" section lists `page_participants` rows for the account that are not owned by it. When `default_paranoid` is on, both lists show a "Not paranoid" badge on pages whose `paranoid` is not 1.

**In page.** `GET _tendril/viewer` (page origin, signed-in page session only, `private, no-store`) answers `{ paranoidPreference, owner, paranoid, trades }`. It reads the viewer's account from its own page session; nothing is logged or stored. `trades` names what the page does, from the host replica: `admin-snapshots` (snapshotTrust administrators), `verify-snapshots`, `auto-admits-devices` (mode attested with accounts), `agent-auto-admit`, `keyrings`, `hosted-mcp`, `unmetered-code`. The runtime notice (`runtime/src`, dismissible per page in localStorage) reads, for example: "This page trusts administrators' snapshots and admits your signed-in devices automatically." On the owner's own pages it adds a "Turn on paranoid mode" action (`admission.paranoid(true)`).

**Privacy.** The preference exists only in D1 `accounts` and reaches only that viewer's dashboard, `GET _tendril/viewer` for that viewer's own session, and the account's agents. Nothing goes on any log. Residual: the page's own code runs in the viewer's browser and could read the `_tendril/viewer` answer or the notice DOM and write it to the log. This is the same trust every page's code already has over what it renders. The runtime fetches it only after the page's code has loaded and renders the notice in a closed shadow root, which keeps it from casual reading but cannot hide it from hostile code.

**Agents.** `GET /api/agent/pages` rows gain `paranoid`. `tendril pages` and `tendril status` print `not paranoid` beside such pages when `account_defaults.paranoid` is on.

## 7. CLI and UI

- `tendril page paranoid <slug> [on|off]`. With no value it prints the state. It replaces `tendril page mode`.
- `tendril page members <slug>`: the roster review the paranoid-on result points to.
- `tendril page new … [--paranoid|--no-paranoid]`; the account default applies when neither is given.
- `admission.paranoid(on)` (page owner API) replaces `admission.mode`. The Devices and access status carries `paranoid: boolean` instead of `mode`, and the waiting phase stays `waiting-approval`. Reason code `strict_mode` becomes `paranoid_mode`.
- Devices and access: one checkbox, "Paranoid mode: verify everything yourself; slower page loads", replacing the strict-mode one.

## 8. Tests

Std reducer refusal under paranoid (attested, agent, invite). The paranoid-on op updates all three fields atomically. `snapshotTrust` guard. Keyring removal and refusal. Org automation skipped. Host: snapshot 403/204, control snapshot refused, compaction off, hosted MCP refused, pinned grant null, downgrade refused for agent and non-owner keys and accepted for an owner device, D1 mirror of `paranoid`. Default: `paranoid_required` at genesis install and at claim, and the agent tooling applies it. Viewer endpoint: answers only to the viewer, flags, trades. CLI `page paranoid`. Devices-view checkbox.

## Open questions

- **Q1:** The spec allows a "per-page passkey". A keyring self-admits without approval, so this design turns keyrings off entirely under paranoid. Keep a page-scope keyring as an exception?
- **Q2:** Should paranoid also require `minSuite: 'xwing'` for new epochs? It is a confidentiality floor, not a speed trade, so it is left out.
