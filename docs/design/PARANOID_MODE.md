# Paranoid mode (design)

> **Decisions (product owner, 2026-11-29):**
> - One per-page switch turns off every optimization that trades security for speed. It replaces strict mode (breaking rename, no compatibility).
> - It is on-log `$admission` state, so every device and the blind host (which replays public `$admission`) see the same value.
> - An account default (`defaults.paranoid`, dashboard) holds for pages agents create, and the host enforces it.
> - A user with the preference on sees every page they take part in that is not paranoid flagged, in the dashboard, in the page and in `tendril status`. The preference itself is never put on any log.

Status: implemented. The portable Chronolog policy and Tendriller use the same signed `paranoid` value and enforce the owner-device downgrade rule.

## 1. On-log representation

The `chronolog/admission` std module validates `admission.mode ∈ {attested, paranoid}`. **Paranoid is `$admission.admission.mode === 'paranoid'`**. The public toggle is `admission.paranoid(on)`; low-level policy and roster data retain the explicit signed mode. Chronolog's `snapshotTrust` query answers `'none'` while paranoid is set.

Turning it on is **one public op** (`admission.paranoid(true)`), whose updates are:
1. `$admission { action: 'setMode', mode: 'paranoid' }`
2. `$admission { action: 'setSnapshotTrust', mode: 'none' }`
3. `$reducers { unmetered: { remove: [...current list] } }` when the list is non-empty. If `$seals` freezes it, the op is sent without this update and the result says `fuel: 'unmetered (sealed)'`.

The op then removes passkey keyrings. Turning it off is one atomic op: `setMode attested` + `setSnapshotTrust verify`, with an owner-device proof when needed (§4). The unmetered list is not restored, and the result says so. While paranoid is on, `admission.snapshotTrust` refuses another value (`PARANOID_SNAPSHOT_TRUST`). The host and every Tendriller check also treat `mode === 'paranoid'` as `none`, whatever `snapshotTrust` says, so a concurrent field-level LWW merge cannot reopen the trust.

The change takes effect from the op onward. Earlier admissions, keyrings already used and bundles already adopted stay as they are. The result and the UI say: "Members admitted before stay; review them with `tendril page members <slug>`."

`createPageGenesis({ paranoid: true })` / `openPageGenesis({ paranoid })` write `mode: 'paranoid'`, `snapshotTrust: 'none'` and `fuel: 'metered'` into genesis.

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
| 8 | Invite redemption without approval | same | held for approval |
| 9 | Org-group automation (host-attested group → admin device admits) | `admission.mjs` `adminDuties` | **skipped while paranoid** |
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
- **Host (blind replay of `$admission`; `paranoid(state) = admissionPolicy(state)?.mode === 'paranoid'`):** rows 3, 5, 11, 12, the snapshot endpoints, and the downgrade rule (§4). The DO mirrors the flag into D1 `tendrils.paranoid` whenever a commit changes it (`commitControlState`), for the dashboard (§6).

## 4. Downgrade rule: an agent alone cannot turn it off

**Rule:** changing away from paranoid requires both administrator authority and a verified owner-account device. Relabelling an agent as a device cannot establish that proof.

**Every replica:** the standard admission reducer records a member's `attested` metadata only from a valid host attestation bound to the log, signing key and wrapping keys. It independently verifies the retained proof when checking the author of a downgrade: the subject must be `device` and the attested account must appear in the signed admission policy. This also protects changing `hostKey` or `accounts` while paranoid. A directly gossiped operation faces the same rule.

**Explicit owner action:** a genesis creator can already be an administrator without having enrolled. If its retained member record lacks a verified owner-device proof, `admission.paranoid(false)` obtains one through the existing signed self-enrollment flow. It places a self `setMember` update before the mode/trust updates in the same atomic operation, preserving roles and binding its current wrapping keys. An agent or a device from another account gets `PARANOID_OWNER_DEVICE_REQUIRED`. If seals or policy reject any update, the proof, mode and trust all remain unchanged.

**Host boundary:** `syncControlState` additionally checks the page's actual owner account (`member_accounts.account_id = owner_account`), excludes agent grants and passkey keyrings, and refuses unauthorized downgrades with `paranoid_downgrade_forbidden` before relaying them.

For a page that must never downgrade, `--seals '{"paths":{"$admission":{"admission":{"mode":"frozen"}}}}'` makes the setting irreversible for everyone, today.

## 5. Account default (`defaults.paranoid`)

- **D1:** `accounts.default_paranoid INTEGER NOT NULL DEFAULT 0` (migration `0012_paranoid.sql`) and `tendrils.paranoid INTEGER` (NULL = not yet known), plus `page_participants(account_id, page_id, role, recorded_at)` (§6).
- **Dashboard:** the settings form (`/dashboard/settings`, `server/src/accounts/keys.ts`) and `PATCH /api/account/settings { defaultParanoid }`, owner-only (same session and origin checks as `autoDeleteArchived`).
- **Agents (read-only):** `GET /api/agent` (`agentSelf`) gains `account_defaults: { paranoid }`. `tendril page new` reads it and passes `paranoid` to `openPageGenesis`; `--no-paranoid` cannot override a required default (the host would refuse anyway). Hosted MCP page creation does the same.
- **Host enforcement:** `initializeGenesis` (create, first publish, and the genesis install that claim triggers) refuses a genesis whose `$admission` is not paranoid when the owner account, or for an unclaimed agent page the claiming account, has the default on: `400 paranoid_required` with hint "This account requires paranoid mode for new pages: create the page with `tendril page new … ` (it applies the account default) or turn the default off in the dashboard settings." Claiming an existing non-paranoid unclaimed page under such an account is refused the same way.

**Threat model: compromised agent, default on.**
- It **cannot** create a non-paranoid page under the account (host refuses), turn paranoid off under the standard policy (§4), connect hosted MCP, auto-admit devices or agents, or get its bundles adopted without replay.
- It **can** (as the page's admin, which it usually is) approve new members explicitly, read and write all page data, remove the owner's devices, rotate keys, and change reducers unless sealed. Paranoid mode does not remove these administrator powers. Keep agents non-admin (`--agent-grant writer`) where that matters, and seal the admission reducer when its policy must remain fixed.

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

Std reducer refusal under paranoid (attested, agent, invite). The paranoid-on op updates all three fields atomically. `snapshotTrust` guard. Owner-device self-attestation preserves roles on explicit downgrade; administrator agents and other accounts are denied, and a sealed downgrade rolls back proof, mode and trust together. Keyring removal and refusal. Org automation skipped. Host: snapshot 403/204, control snapshot refused, compaction off, hosted MCP refused, pinned grant null, downgrade refused for agent and non-owner keys and accepted for an owner device, D1 mirror of `paranoid`. Default: `paranoid_required` at genesis install and at claim, and the agent tooling applies it. Viewer endpoint: answers only to the viewer, flags, trades. CLI `page paranoid`. Devices-view checkbox.

## Open questions

- **Q1:** The spec allows a "per-page passkey". A keyring self-admits without approval, so this design turns keyrings off entirely under paranoid. Keep a page-scope keyring as an exception?
- **Q2:** Should paranoid also require `minSuite: 'xwing'` for new epochs? It is a confidentiality floor, not a speed trade, so it is left out.
