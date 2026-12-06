# Teams, Directory-Tree URLs, & Cross-Log Authority Delegation

> Status: Implemented (Team directory, consent-based invites, Team Home UX, pinned-program 1-hop & 2-hop Personal Home delegation, and multi-capability role mapping)
> Scope: `chronolog`, `tendriller`, `tendriller-contrib`

## 1. Why Refactor Teams Now

Previously, Tendriller had no first-class Team primitive:
- Every page was owned by a single personal `accounts.id` (`tendrils.owner_account`) bound to one person's OAuth/email identity (bus factor = 1 for billing, subdomains, custom domains, and recovery).
- "Orgs" existed only as external OAuth group claims (`identity_groups` for `github-org:*`, `github-team:*`, `google-domain:*`) mirrored by the host into D1. Groups without a GitHub Org or Google Workspace domain could not form a team at all.
- Official and team templates had to claim flat global subdomains (`template-home.tendriller.site`), creating namespace sprawl instead of clean hierarchical paths.

Because we are pre-public, we can establish the right architecture cleanly from first principles:

1. **A Team is a first-class entity whose cryptographic root of trust is its canonical Team Home Tendril.**
2. **Directory-tree URLs (`/templates/<name>`, `/@<team>/<path>`) provide human-friendly hierarchy without ever breaking per-Tendril browser origin isolation.**
3. **Subsidiary Tendrils pin a Team Home root and independently replay its pinned authority program and grants — supporting both 1-hop direct device grants (`action: 'issue'`) and 2-hop Personal Home ↔ Team Home delegation (`action: 'delegate'` + `query: { kind: 'delegated' }`) with per-capability target-local role mapping (`capabilities: { ... }`).**

---

## 2. First-Class Teams & Team Home Tendril

### 2.1 Host Metadata (`server/migrations/0018_teams.sql`)
The blind host stores only lightweight directory, routing, quota, and billing pointers — never plaintext team state or keys:
- `teams(id, slug, name, description, home_tendril_id, home_log_id, created_by_account, plan, external_org_scope, created_at, updated_at)`:
  - `slug` (`^[a-z0-9][a-z0-9-]{1,39}$`) powers `/@<slug>`.
  - `home_tendril_id` & `home_log_id` pin the canonical **Team Home Tendril**.
  - `external_org_scope` (`github-org:*` / `google-domain:*`) is **optional** — an identity-sync connector, never a prerequisite.
- `team_members(team_id, account_id, role, home_log_id, joined_at, invited_by, expires_at)`:
  - Roles: `owner`, `admin`, `member`, `billing`.
  - Last-admin protection prevents accidentally stranding a team.
  - Optional `expires_at` limits host directory membership; it does not expire cryptographic grants or erase held keys.
  - `home_log_id` records the member's Personal Home `logId` as directory metadata, not an active delegation proof.
- `team_routes(team_id, path, tendril_id, kind, created_at, updated_at)`:
  - Maps hierarchical paths (`roadmap`, `eng/oncall`, `templates/hub`) under `/@<team>/<path>` to their isolated Tendril IDs.
- `tendrils.owner_team_id`:
  - Nullable FK to `teams(id)` so team pages, quotas, subdomains, and recovery belong to the **Team** (manageable by any team `owner`/`admin`), not to one employee's email.

### 2.2 Team Home Tendril UX
A Team Home is a normal encrypted Tendril reserved with `scope: "team:<slug>"` using the same Home design system. Reservation creates a setup shell and leaves `home_log_id` null. The owner browser explicitly chooses controller keys and a quorum, then signs genesis and the page-bound initialization envelope. The host independently verifies that initialization before publishing its exact root to the Team directory; an exact retry repairs interrupted directory publication. Team account roles never manufacture controller authority. The Home access group selects ordinary administrators and excludes agents; a controller key alone does not grant custody keys.

The Team Home presents:
- **Pages & Directory tab:** Lists all team-owned Tendrils with their clean `/@<slug>/<path>` URLs, isolated origins, and live upstream update badges.
- **Templates tab:** Hosts a multi-template directory tree (`templates/<name>/template.json`) inside the Team Home's own `chronolog/source` repository — zero extra subdomains needed for team templates.
- **Members & Access tab:** Manage team members, roles (`owner` / `admin` / `member` / `billing`), optional `expires_at`, blanket vs. qualified delegation policies, and linked Personal Home `logId`s.
- **Personal Home integration:** Personal Home surfaces a **Teams** section (with **+ Create team** requiring zero GitHub/Google org) and a **Move to team** action inside page management (`⋯`).

---

## 3. URLs: Directory Trees + Strict Origin Isolation

### 3.1 The Browser Security Invariant
Running E2EE Tendrils **must** execute on isolated origins (`<id>.tendriller.site` or a dedicated subdomain/custom domain). IndexedDB, Service Workers, OPFS, and WebCrypto keys are scoped per origin; mounting two active apps on the same origin would allow scripts in one app to exfiltrate decrypted keys and data from another.

### 3.2 Hierarchical Directory Routes (`server/src/router.ts`, `server/src/teams.ts`)
To get clean, guessable directory URLs *without* breaking origin isolation:

| Route | Interactive Browser Request | Programmatic / Upstream / Git Read (`openRead` only) |
| :--- | :--- | :--- |
| `GET /templates` | Lists canonical official templates & their pinned `logId`s | JSON catalog (`Accept: application/json`) |
| `GET /templates/<name>` | 302 redirect → template's isolated Tendril origin | CORS-enabled metadata / redirect |
| `GET /templates/<name>/_tendril/upstream/release` | — | Proxies signed release descriptor + `Access-Control-Allow-Origin: *` |
| `GET /templates/<name>/_publications/<v>/*` | — | Proxies immutable content-addressed assets + `Access-Control-Allow-Origin: *` |
| `GET /@<team>` | 302 redirect → Team Home Tendril's isolated origin | — |
| `GET /@<team>/<path...>` | 302 redirect → mapped subsidiary Tendril's isolated origin | Proxies public `openRead` release/CAS/Git reads if public |

Public (`openRead`) Tendrils also serve `Access-Control-Allow-Origin: *` on anonymous read-only `GET`/`HEAD`/`OPTIONS` requests to `_tendril/upstream/release`, `_publications/<v>/*`, `_tendril/cas/*`, and `_tendril/application?bootstrap=1` — enabling real cross-origin Tendril-to-Tendril fast-forward upgrades directly in the browser. Private Tendrils **never** receive wildcard CORS headers.

---

## 4. Native authority and maintained access

### 4.1 Implemented: Team Home → device → subsidiary

Team Homes use the same sealed `chronolog/authority` program and `chronolog-authority/v1` policy as personal Homes. Genesis binds its code and policy together with the `authorityChronological` interpretation and admission composition. Controllers endorse an exact `issue`, `revoke`, or `rotate` command through `session.authority.endorse({operationId, command})`. Controller keys and threshold come from the pinned genesis and replayed governance history, never from a caller-supplied policy. The facade emits `{command: "endorse", arguments: {command}}`; the pinned program runs through the common request ledger and atomic execution path. Its history obeys the declared admission and frontier rules. Use an independent source log when authority must evolve independently of another application’s closed history.

A device grant binds its signing key, ML-KEM wrap key, capabilities, audience, and generation. Use `audiences: 'any'` for intentionally broad grants, or an explicit sorted target-root list for scoped access. Each target independently installs a role ceiling with `session.authority.trust({source: teamRoot, capability: 'team:member', writer: true})`. This does not grant controllers ordinary target membership or custody keys.

The device receives a source observation packet for `{kind:'authorized', generation, publicKey, wrapKey, target, capability}`, then self-enrolls with `session.authority.join({operationId, source, generation, packet})`. Admission maintains that verified source predicate. Signed original authority history, controller rotations, and known revocations are checked locally; a relay cannot choose a different controller set or omit already-known revocations. Routine use requires no ZK prover.

Private access additionally uses the Home receive bridge: the target administrator approves the source root/group, source holders open the exact-recipient capsule, and authenticated exposure notices precede key delivery. Source epoch changes or device revocation retract current rights and create rotation obligations. Already disclosed plaintext cannot be revoked. Independently granted target roles remain independent permissions.

### 4.2 Planned: Team Home → Personal Home → device

The desired workflow remains: Team controllers approve one Personal Home root, that Home manages its own devices, and a Team revocation invalidates every dependent target grant once delivered. This is not implemented by a detached signature chain.

A coherent extension needs a native log-delegation grant with an immutable generation, capability/audience bounds, and a dependency-aware authorization projection. Its verifier must bind both source genesi, replay both controller histories, combine both known-coverage sets, check the exact device signing/wrap keys and target, and retract the result when either grant is revoked. Target admission and key delivery must use that maintained conjunction. Missing dependencies remain pending, and stale evidence cannot resurrect access. This can use public replay proofs; private proof profiles are optional and separate.

Team-custom query predicates are also a planned integration. General replay-backed observations exist, but a caller callback is not deterministic authorization. Composition must bind the exact query and its complete verified dependencies. Native grants currently have no clock-based expiry: `Date.now()` cannot provide convergent replay semantics. An expiry feature needs an explicit verified time/evidence policy; host directory expiry alone does not revoke a native grant.

### 4.3 Discovery is not authority

The generic `createCrossLogWatcher` schedules checks from untrusted hints or polling. Its callback is responsible for verification; revision counters and HTTP metadata are never authority evidence. The public `/_tendril/upstream/release` endpoint describes publications, not Team membership, and is unavailable for private Team Homes. Authority packets travel through the existing observation and Home transport paths.

Non-Paranoid host hints may accelerate discovery. Paranoid mode avoids registering those host watches. Neither mode guarantees instantaneous revocation: accepted source evidence changes effective rights, while withholding or disconnecting delays knowledge. Any participant can relay valid evidence.

The detached `chronolog-team-authority/v1` grant/chain helpers and `@tendriller/core/team-authority` bridge were removed before public release. Their supplied controller policies and revocation arrays were not rooted in the named Chronolog, and their HTTP watcher did not verify authority state. No compatibility path remains.
