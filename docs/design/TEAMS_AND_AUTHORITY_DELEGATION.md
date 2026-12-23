# Teams, directory-tree URLs, and delegation

> Status: Implemented (Team directory, consent-based invites, Team Home UX, roster and Home delegation to page logs)
> Scope: `chronolog`, `tendriller`, `tendriller-contrib`

## 1. Why Refactor Teams Now

Previously, Tendriller had no first-class Team primitive:
- Every page was owned by a single personal `accounts.id` (`tendrils.owner_account`) bound to one person's OAuth/email identity (bus factor = 1 for billing, subdomains, custom domains, and recovery).
- "Orgs" existed only as external OAuth group claims (`identity_groups` for `github-org:*`, `github-team:*`, `google-domain:*`) mirrored by the host into D1. Groups without a GitHub Org or Google Workspace domain could not form a team at all.
- Official and team templates had to claim flat global subdomains (`template-home.tendriller.site`), creating namespace sprawl instead of clean hierarchical paths.

Because we are pre-public, we can establish the right architecture cleanly from first principles:

1. **A Team is a first-class entity whose canonical Team Home Tendril and roster log decide who holds access to its pages.**
2. **Directory-tree URLs (`/templates/<name>`, `/@<team>/<path>`) provide human-friendly hierarchy without ever breaking per-Tendril browser origin isolation.**
3. **Pages a team owns follow the team's Home and roster.** Each page log imports their delegation views and verifies every cut itself (section 4).

---

## 2. First-Class Teams & Team Home Tendril

### 2.1 Host Metadata (`server/migrations/0001_accounts.sql`)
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
A Team Home is a normal Home page reserved with `scope: "team:<slug>"` and the same design system as a Personal Home. Its page log is governed like any page log: roles, admission mode and approval scope are set on the log after the first owner device opens it, with no controller or threshold choice at setup. When the page opens, the host records its log id on the team (`teams.home_log_id`). Team account roles on the host (`owner`, `admin`, `member`, `billing`) decide who may manage the directory; they are not log authority.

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

Public (`openRead`) Tendrils also serve `Access-Control-Allow-Origin: *` on anonymous read-only `GET`/`HEAD`/`OPTIONS` requests to `_tendril/upstream/release`, `_publications/<v>/*`, and `_tendril/cas/*` — enabling real cross-origin Tendril-to-Tendril fast-forward upgrades directly in the browser. Private Tendrils **never** receive wildcard CORS headers.

---

## 4. Delegation: who holds access to a team's pages

A page log never takes a person's access from the host's directory. It takes it from a Chronolog delegation view that it imports and verifies itself:

- **A team's roster.** The team's Home object keeps one Chronolog log per team (`server/src/team-roster.ts`). Whenever the roster changes (a member joins, leaves or changes role, the team is deleted, an account is deleted), the host publishes that log's delegation view `roster` (entries `account:<id>`, each with the page role the member's roster role maps to, and the membership's expiry). The team's Home and every page the team owns import the view under the alias `roster` and delegate to it (`session/log-home-delegation.mjs`, `delegateToRoster`, capped at `admin` unless set lower). A departure takes effect with the next cut, with no device online.
- **A Home's people.** A Personal or Team Home publishes its own delegation view (`delegation`) of the people its log names. Each linked page imports it under `home` and delegates to it, so a device of a listed account joins the page with the role Home gives it, and loses it once a later cut leaves the account out. The page's own removals still win.
- **Durability.** A roster change is durable before it is announced: it bumps `roster_revision` in D1 in the same batch, and Home's object records the revision each cut carries. A change Home's object did not take is retried with backoff by the next request that touches the team, when a team page or the team's Home opens, and by the scheduled sweep. Deleting a team keeps a tombstone until the last, empty cut is published.
- **Who moves a page to the latest cut.** The host, as the page's central-access keyring, right after a cut is published (`server/src/home-delegation.ts`), and any member device of the page as it opens (`followHomeDelegation`). On a Paranoid page or with central access off, only member devices do.

Chronolog verifies every cut against the source creator's signed cut, so the page's own log decides what a delegation grants. The host's roster already drove page roles, so trust is unchanged. The roster log is not public: the team's members, the pages that follow it and managing agents read it, and the generic log routes refuse it.

Discovery is not authority. The `roster` and `home` routes (`_tendril/log/roster/*`, `_tendril/log/home/*`) only move cuts; a cut is accepted only when the page verifies it. The public `/_tendril/upstream/release` endpoint describes publications, not membership, and is unavailable for private Team Homes. Neither a Paranoid page nor a host hint guarantees instantaneous revocation: a verified cut changes effective rights, while withholding a cut or disconnecting delays knowledge. A key already shared with a removed person cannot be taken back; removing a member rotates the key to the people who remain.

Not built: a team that approves one Personal Home root which then manages its own devices, so that a team revocation invalidates every dependent grant. Today a team and a person each delegate to a page separately, and the page takes the union of what its imports grant. Native grants have no clock-based expiry on the page log; the expiry on a team membership is the host directory's and the roster view's.
