# Teams, Directory-Tree URLs, & Cross-Log Authority Delegation

> Status: Implemented (S19-live foundation + S20 `$authority` wire integration)  
> Scope: `chronolog`, `tendriller`, `tendriller-contrib`

## 1. Why Refactor Teams Now

Previously, Tendriller had no first-class Team primitive:
- Every page was owned by a single personal `accounts.id` (`tendrils.owner_account`) bound to one person's OAuth/email identity (bus factor = 1 for billing, subdomains, custom domains, and recovery).
- "Orgs" existed only as external OAuth group claims (`identity_groups` for `github-org:*`, `github-team:*`, `google-domain:*`) mirrored by the host into D1. Groups without a GitHub Org or Google Workspace domain could not form a team at all.
- Official and team templates had to claim flat global subdomains (`template-home.tendriller.site`), creating namespace sprawl instead of clean hierarchical paths.

Because we are pre-public, we can establish the right architecture cleanly from first principles:

1. **A Team is a first-class entity whose cryptographic root of trust is its canonical Team Home Tendril.**
2. **Directory-tree URLs (`/templates/<name>`, `/@<team>/<path>`) provide human-friendly hierarchy without ever breaking per-Tendril browser origin isolation.**
3. **Subsidiary Tendrils delegate membership and role decisions to a Team Home's signed Chronolog via 2-hop Personal Home ↔ Team Home authority chains, time-boxed grants, blanket/qualified scopes, and team-custom reducer policies.**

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
  - Optional `expires_at` supports time-boxed contractors and guests.
  - `home_log_id` records the member's Personal Home `logId` for 2-hop delegation.
- `team_routes(team_id, path, tendril_id, kind, created_at, updated_at)`:
  - Maps hierarchical paths (`roadmap`, `eng/oncall`, `templates/hub`) under `/@<team>/<path>` to their isolated Tendril IDs.
- `tendrils.owner_team_id`:
  - Nullable FK to `teams(id)` so team pages, quotas, subdomains, and recovery belong to the **Team** (manageable by any team `owner`/`admin`), not to one employee's email.

### 2.2 Team Home Tendril UX
A Team Home is a normal encrypted Tendril provisioned with `scope: "team:<slug>"` using the same Home design system:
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

## 4. Cross-Log Team Authority Delegation (`chronolog` + `tendriller`)

### 4.1 Three Access Modes for Subsidiary Tendrils
A subsidiary Tendril trusts a Team Home by pinning its immutable 64-hex `teamLogId`:

1. **Blanket Team Access (`audiences: 'any'`):**
   - Team Home grants `{ capabilities: ['team:member'], audiences: 'any' }`.
   - Any subsidiary Tendril configured with `trust({ source: teamLogId, capability: 'team:member', role: 'writer' })` automatically accepts every active team member.
2. **Qualified Access (`audiences: [logId1, ...]` + capability matching):**
   - Team Home grants `{ capabilities: ['team:eng', 'template:publisher'], audiences: [hubLogId, tplLogId] }`.
   - Subsidiary Tendrils map specific capabilities to local roles (`team:eng` → `writer`, `team:admin` → `administrator`, `template:publisher` → `publisher`).
3. **Team-Custom Logic (`policy: { kind: 'query', topic, input, exportName }`):**
   - Composes with Chronolog's `STD_OBSERVATIONS_SOURCE` (`ctx.observe` with explicit target disclosure `target === ctx.logId`).
   - Allows arbitrary SQL/JS team rules stored inside Team Home (on-call schedules, project assignments, contractor NDA checks) to gate subsidiary Tendril roles deterministically.

### 4.2 2-Hop Personal Home ↔ Team Home Delegation (`delegateLogId`)
Binding team membership directly to individual device keys forces M-of-N team admins to re-endorse every teammate's new phone. Instead, **2-hop delegation** cleanly separates *team membership* from *personal device management*:

```
[Team Home ($authority, M-of-N controllers)]
   │  Hop 1: signed grant -> delegateLogId = Alice's Personal Home logId
   │         capabilities: ['team:eng'], audiences: 'any', expiresAtMs?: T
   ▼
[Alice's Personal Home ($authority)]
   │  Hop 2: signed device grant -> publicKey = Alice's Phone ML-DSA-65 pk
   │         capabilities: ['device:self'], expiresAtMs?: T2
   ▼
[Subsidiary Tendril ($admission)]
   Verifies BOTH hops (signatures, threshold >= k, non-revoked on BOTH logs,
   nowMs < min(T, T2), audience & capability match) -> admits Alice's Phone!
```

- **Adding a new phone:** Alice enrolls her phone on her own Personal Home — zero team admin approval needed.
- **Offboarding Alice:** Team admins endorse a single `revoke` on Team Home's `$authority` for Alice's `delegateLogId` generation — instantly invalidating **every** device Alice owns across **every** subsidiary Tendril!
- **Time-boxed access (`expiresAtMs`):** Grants expire deterministically at `expiresAtMs` with zero extra revocation op required.

### 4.3 Real-Time Revocation Hints (Non-Paranoid vs. Paranoid)
- **Non-Paranoid subsidiary Tendrils:** Reuse our existing Phase 2/6 same-host DO-to-DO push channel (`_tendril/upstream/watch` + `/upstream/notify` + discovery WebSocket `upstream_hint` frames) to wake up within seconds when a trusted Team Home commits a control/authority change, then run full cryptographic verification of the updated chain.
- **Paranoid subsidiary Tendrils:** Reject host watches and push frames (`403 paranoid_mode_no_host_watches`) and verify Team Home authority directly via client polling (`createCrossLogWatcher({ mode: 'poll' })`).

### 4.4 S19 Live Foundation → S20 `$authority` Wire Alignment
- **Today (S19-live):** `@chronolog/peer-session` exports `createTeamAuthorityGrant`, `endorseTeamAuthorityGrant`, `revokeTeamAuthorityGrant`, `verifyTeamAuthorityChain`, and `evaluateTeamAccessPolicy` (`packages/peer-session/src/team-authority.ts`), compatible with current S19 keys (`crypto@3`) and forward-compatible with S20 pure ML-KEM-768 (`crypto@4`, 2368-hex wrap keys) native `$authority` (`chronolog-authority/v1`) packets!
- **S20 cutover:** Swap the underlying wrap-key length assertion (`2432` → `2368`) and attach `SessionAuthority.endorse` directly to the native `$authority` lane — zero application or Team Home UX changes needed.
