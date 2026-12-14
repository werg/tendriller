# Upstream Templates, Agent-Free Fast-Forward Upgrades, and Cross-Log Awareness

**Status:** Active design & implementation blueprint (Phases 1–3).  
**Scope:** `chronolog` (`@chronolog/peer-session`, `@chronolog/materializer`), `tendriller` (`session/`, `server/`, `docs/tutorial/shared/`, `docs/tutorial/templates/`, `tools/`), and `tendriller-contrib` (cookbooks).

---

## 1. Problem & Core Idea

Today, built-in templates (`home`, `project-hub`, `notes`, `session`, etc.) live primarily in GitHub and are baked into host bundles or CLI tarballs. When the Tendriller team improves the Home Tendril or a starter template, existing users have to either recreate their Home via `/dashboard/recovery` or ask a local CLI agent to run `tendril page sync-template`.

In Tendriller's architecture, **every template should itself be a Tendril**:

1. **Canonical official templates are public `openRead` Tendrils** governed by the Tendriller team's `$admission`, `$builders`, `$publications`, and `chronolog/source`. Development and releases push directly to those template Tendrils (`git push -o publish origin main`), with GitHub kept as a bit-identical SHA mirror (`tendril source mirror --github --all`).
2. **Team/org templates and personal pages fork from upstream Tendrils** (`Official Template → Org/Team Template → Personal/Project Page`), recording their direct upstream in `chronolog/source`.
3. **Unmodified downstream pages upgrade in-place in the browser — agent-free and bundler-free — by reusing files named by an independently replayed upstream publication.** When a user opens their Home (or any unmodified template fork) and upstream has published a newer signed release, the UI prompts with a changelog summary and an **Upgrade now** button.
4. **Diverged forks (local commits exist) hand off cleanly to an agent** (or CLI) for a real 3-way Git merge published to a preview branch (`P~upgrade-upstream/`) so the human can inspect the merged UI over live state before landing on `main`.
5. **Awareness generalizes into a two-layer cross-log follower system** built on Chronolog's verified sharing (`session.observations`), strictly separating **cryptographic truth** (Layer 1) from **untrusted delivery hints vs. Paranoid direct polling** (Layer 2) across public→public, public→private, and private→private logs.

---

## 2. Existing Infrastructure We Build Directly On

Rather than inventing parallel mechanisms, this design connects primitives that already exist in Chronolog and Tendriller:

| Capability | Existing Primitive | Where |
|---|---|---|
| Lossless Git commits, trees, refs, and `upstreamUrl` | `chronolog/source` (`createSourceRepo`, `git-remote-tendril`) | `contract/source.mjs`, `docs/SELF_HOSTED_SOURCE.md` |
| Fork lineage (`parentLogId`, clean/state) | `captureForkSeed`, `seedForkLog` | `session/log-forks.mjs`, `docs/PAGE_FORKS.md` |
| Attested build derivations & reusable outputs | `chronolog-drv/v2`, `$builders`, `chronolog-tree/v1` | `chronolog/docs/DERIVATIONS.md`, `/_tendril/cas/*` |
| Reducer graph inspection & seal checks | `planReducerSync`, `dryRunReducerUpgrade`, `$seals` | `chronolog/docs/TEMPLATES.md` |
| Private encrypted releases (in-browser Worker) | `preparePrivateRelease`, `publishPrivateRelease` | `session/private-publication.mjs` |
| Verified cross-log projections | `session.observations`, `followObservation` | `chronolog/docs/SHARING.md`, `docs/INFORMATION_SHARING.md` |
| Branch preview URLs over live state | `$publications` v2 (`P~<branch>/`, `#~<branch>`) | `docs/SELF_HOSTED_SOURCE.md` |

---

## 3. Architecture: Two Strictly Separated Layers

### Layer 1 — Cryptographic Truth, Lineage & Upgrade Safety (Zero Host Trust)

#### 3.1 On-Log Upstream Tracking (`chronolog/source`)

Every page tracking an upstream records an additive `upstream` object in `chronolog/source` settings (writable by page administrators/publishers via `setUpstream` / `setSettings`):

```json
{
  "name": "upstream",
  "url": "https://template-home.tendriller.site/",
  "logId": "<64-hex-upstream-log-id>",
  "branch": "main",
  "baseCommitSha": "<40-hex-git-commit-sha>",
  "baseReleaseRev": 3,
  "baseTreeRoot": "cas:sha256-...",
  "policy": "prompt",
  "trustedSigners": ["<mldsa-65-public-key-hex>"],
  "updatedAt": 1796310000000
}
```

- `policy`: `'prompt'` (default — show banner, wait for user click), `'manual'` (only check when clicked), or `'auto-ff'` (opt-in automatic fast-forward for trusted official templates).
- **Ancestry & divergence classification (`repo.isAncestor` / `inspectUpstream`):**
  - Walk `parents` in `chronolog/source` between local `refs/heads/<branch>` (`localHead`) and `baseCommitSha` / `upstreamHead`:
  - **`up-to-date`**: `localHead === upstreamHead` (or release revision & `treeRoot` already match when `source` has no commits yet).
  - **`fast-forward`**: no local commits beyond `baseCommitSha` (or `localHead` is an ancestor of `upstreamHead`), `$reducers.runtime` is compatible with local `CHRONOLOG_RUNTIME_INFO`, `planReducerSync` reports `blockedBySeals.length === 0`, and the complete reducer graph is unchanged (bindings, configuration, imports, packages and bundle).
  - **`diverged`**: `localHead` contains commits not in upstream's ancestry (`ahead > 0 && behind > 0`). Requires 3-way merge + rebuild (agent or CLI).
  - **`blocked`**: runtime incompatible (`$reducers.runtime` mismatch) or `$seals` locks a reducer that upstream changed. Surfaced honestly with actionable explanation.

#### 3.2 Agent-Free Fast-Forward Upgrade Flow (Reusing Upstream's Attested Build)

When a page is **`fast-forward`** eligible, the browser upgrades it in-place with **zero bundler and zero agent**:

1. **Fetch & independently replay the source:**
   - Pin `upstream.logId` independently of the fetched descriptor. The public release endpoint supplies original signed operations (including archived originals), canonical genesis, public CAS dependencies, and observation references. An unsigned bootstrap state or standalone publication signature is insufficient.
   - The generic operation-sequence verifier replays the source and derives `$publications`, `$reducers`, and `$builders`. The exact branch, revision, release tree, entry, files, and optional derivation must match this result. A signature is provenance; it does not prove execution or publisher authorization.
   - Before applying, the target retains and reconciles the source observations with its already-known history. A changed or unresolved result blocks application, including an independently valid older release superseded by retained evidence. Public sources can update public or private targets; private-source publication export is not provided by this endpoint.
   - HTTP witness transfers are bounded to 4,096 operations, 8,192 CAS nodes, and 16 MiB decoded bytes; larger histories need ordinary source synchronization. Missing history, unsupported replay dependencies, or excess resource budgets fail closed. These are transport limits; authority observations also use ordinary pinned source replay.
   - The result is provisional relative to unknown remote facts: evidence cannot prove that a disconnected source has no undisclosed later operation. Any participant can relay further evidence.
   - Official `home-bundle` manifests are a separate artifact adapter. Application requires an independently obtained `manifestHash` (SHA-256 of exact manifest bytes), then mandatory hashes for every downloaded file. A URL, self-reported `bundleHash`, or old installed baseline is not that pin. Without it, the UI shows the update but blocks automatic application.
   - Verify runtime compatibility (`$reducers.runtime` matches the local supported QuickJS manifest).
2. **Inspect the Reducer Graph Locally:**
   - Compute `planReducerSync({ current, seals, ...upstreamReducers })` and simulate the resulting registry operation, including topic removals and binding configuration changes.
   - Registry acceptance establishes that the proposed binding update is allowed. It does not execute a schema migration or establish application-state compatibility.
   - Browser fast-forward requires an unchanged reducer graph. Any graph change requires a reviewed migration and application-specific validation before publication. Recheck this condition immediately before publication.
3. **Reuse Verified Build Output (Public *and* Private Releases):**
   - **Public UI (`publication: 'public'`):** Copy upstream's verified `chronolog-tree/v1` + file blobs by exact content hash into the child page's CAS/R2 publication (zero rebundling). Instance-specific values (`title`, `scope`, etc.) stay in runtime-loaded `configuration.json` `params`, keeping the compiled bundle 100% portable across instances!
   - **Private UI (`publication: 'encrypted'`):** Cannot reuse ciphertext hashes (different key group), **but still requires zero bundler or agent**: the browser Worker takes upstream's verified plaintext build files, re-encrypts them under the child's key group via `preparePrivateRelease()`, and preserves upstream's `derivation` reference as provenance.
4. **Commit Ordered Signed Ops & Reload:**
   - Fast-forward `source` ref & update `upstream` (`baseCommitSha`, `baseReleaseRev`, `baseTreeRoot`).
   - Reducer changes follow the separate reviewed migration path; file-only fast-forward never silently changes reducers.
   - Submit `$publications` release op referencing upstream's attested `derivation` & `treeRoot`.
   - Wait for an accepted materialization and successful mirror upload before reporting success or reloading.
   - Restore private releases through the same encrypted publication and retention path. Preview promotion retains its source ref as a recovery point; partial source-ref cleanup is reported explicitly.

#### 3.3 Diverged Forks & Multi-Hop Team Templates

- When `ahead > 0 && behind > 0`, the browser refuses auto-FF (`UPSTREAM_DIVERGED`) and offers:
  - **Agent handoff** (when an agent is connected or inside Project Hub): posts/triggers `tendril source merge-upstream <slug> --preview-branch upgrade-upstream --publish-preview`.
  - **Manual CLI fallback:** 1-click copy command + upstream commit changelog.
- The agent merges `upstream/<branch>` in Git, runs reducer dry-run + build, pushes to branch `upgrade-upstream`, and publishes a **Published Branch View** (`P~upgrade-upstream/` or `#~upgrade-upstream/...`). The human previews the merged UI over their live data before merging `upgrade-upstream` → `main`.
- **Multi-hop propagation** (`Official Template → Org Template → Team Page`): each hop is a clean 1-hop upstream link (matching Chronolog's 1-hop replay observation model). Updating an Org Template automatically surfaces updates on every downstream team page.

---

### Layer 2 — Generalized Cross-Log Awareness & Delivery

Cryptographic verification (Layer 1) is identical for all pages. **How a page learns that another log moved** is strictly untrusted transport, split by privacy posture:

| Mode | How updates are discovered | What the host learns | Trust in host |
|---|---|---|---|
| **Standard (non-Paranoid)** | Admin registers public upstream watch (`POST _tendril/upstream/watch`). Optional upstream polling uses `GET _tendril/upstream/hints`, supplemented by discovery pushes. Genesis/control bootstrap never waits for these lookups. | Only that page P watches public upstream U. Never sees private data or private org templates. | **Zero** — hint only triggers Layer 1 verification. |
| **Paranoid (`paranoid: true`)** | Host watch registration is **rejected (`403`)** and zero host hints are emitted. Browser Worker or local `tendril agent run` polls upstreams directly on open / explicit check via `createCrossLogWatcher({ mode: 'poll' })`. | **Nothing** — host never learns which upstreams or peer logs this page watches. | **Zero** |
| **Private → Private (Org Template / Cross-Log Sharing)** | Shared member browser or local `tendril agent run` / Home Tendril bridges both logs via `createCrossLogWatcher` + `followObservation`, syncing encrypted commits/observations directly. | **Zero** (blind ciphertext only). | **Zero** |

#### Generalized Chronolog Primitive (`@chronolog/peer-session`: `createCrossLogWatcher`)

A small, composable watcher built directly on `session.observations` and `followObservation` (no heavy ZK proving stack required):

- Watches one or more foreign log sources (`{ sourceLogId, kind: 'observation' | 'release-head', fetchHead, exportName?, target? }`).
- Schedules checks and filters numeric revision hints. Actual monotonic source knowledge belongs to verified observation coverage and target reconciliation; counters alone do not prove it.
- Accepts untrusted external hints (`watcher.notifyHint(hint)`) to wake up an immediate verification pass without trusting the hint's payload.
- Supports `mode: 'hint-driven' | 'poll' | 'manual'`, exponential backoff on network faults, clean abort/disposal, and reactive `subscribe(listener)` state (`idle | checking | update-available | up-to-date | error`).

---

## 4. Security Invariants & Threat Model

1. **Untrusted hints:** A malicious or compromised host forging a hint (`latestRev: 999`, spoofed `treeRoot`) cannot trigger an install; Layer 1 independently replays the pinned source history, binds exact publication fields, reconciles known evidence, and checks runtime compatibility before application.
2. **No silent downgrade / origin swap:** A Tendril upstream requires independently pinned `upstream.logId`; `inspectUpstream` rejects any response whose genesis/logId differs or whose `releaseRev < baseReleaseRev`.
3. **Seals always win:** Sealed topics in `$seals` are never bypassed; `planReducerSync` reports `blockedBySeals` and blocks FF upgrade rather than failing half-way.
4. **Paranoid silence:** When `paranoid: true` on a Tendril, `POST _tendril/upstream/watch` returns `403 paranoid_mode_no_host_watches`, and `bootstrap=1` / `_tendril/upstream/hints` never query or emit upstream hints.
5. **Explicit human consent by default:** Default policy is `'prompt'` (shows changelog, signer, and diff summary). Only an explicit administrator action applies the upgrade.
6. **Private key isolation:** All re-encryption for `publication: 'encrypted'` happens inside the owning browser Worker; epoch keys never cross into page JS or the host.

---

## 5. Phased Implementation Plan

### Phase 1 — Official Template Tendrils & Agent-Free Fast-Forward Upgrades
- `contract/source.mjs`: structured `upstream` metadata helpers (`repo.upstream()`, `repo.setUpstream(...)`, `repo.isAncestor(ancestorSha, descendantSha)`).
- `session/upstream.mjs`: `inspectUpstream()`, `applyFastForwardUpgrade()` (supports both Tendril-hosted `openRead` upstreams and host-seeded bundle manifests for bootstrapping Home on fresh/self-hosted hosts, handles both `public` and `encrypted` releases, verifies signatures/derivations/seals/dry-run).
- `docs/tutorial/shared/helpers/upstream-upgrade.mjs` (`@tendriller/kit/helpers/upstream-upgrade`): `mountUpstreamUpdateBanner()` with changelog disclosure, 1-click **Upgrade now**, and agent handoff for diverged forks.
- `server/src/steward.ts` & `server/src/router.ts`: record canonical Home upstream pointer on provisioned Homes; expose `/_tendril/home-bundle/manifest.json` with version/commit/files; automatic application also requires an independently obtained exact manifest hash.
- `docs/tutorial/templates/home/page.mjs` & `docs/tutorial/templates/project-hub/page.mjs`: mount `mountUpstreamUpdateBanner()` cleanly.
- `tools/cli/lib/templates-upstream.mjs`: `tendril template publish-remote` & `tendril source upstream` CLI commands.

### Phase 2 — Generalized Cross-Log Awareness & Untrusted Host Hints
- `chronolog/packages/peer-session/src/cross-log.ts`: `createCrossLogWatcher()` unifying observation-based and release-head cross-log watching with monotonic state, hint wakeup, backoff, and clean lifecycle.
- `server/src/upstream-hints.ts` + `server/src/tendril.ts`: `POST/DELETE _tendril/upstream/watch`, `GET _tendril/upstream/hints`, and discovery push notifications for non-Paranoid pages (strictly `403` / disabled on Paranoid pages). Bootstrap carries authorization facts without optional upstream lookups.
- `session/upstream.mjs`: integrate `createCrossLogWatcher()` + automatic hint-driven (non-Paranoid) vs. direct polling (Paranoid) discovery.

### Phase 3 — Multi-Hop Org Templates & Agent-Assisted Preview Merges
- `tools/cli/lib/upstream-merge.mjs`:
  - `tendril source merge-upstream <slug> [--preview-branch upgrade-upstream] [--publish-preview] [--dry-run]`: fetches upstream via `git-remote-tendril`, performs 3-way merge, runs QuickJS reducer dry-run, publishes a preview branch (`P~upgrade-upstream/`), or outputs structured conflict metadata for coding agents.
  - `tendril source propagate <template-slug>`: audits downstream pages tracking a template (`up-to-date` / `fast-forward-ready` / `diverged`) across workspace & Home.
- `docs/tutorial/templates/project-hub/page.mjs`: pass `ask` to `mountUpstreamUpdateBanner()` so clicking **Ask agent to prepare update** posts a structured `@handle` merge request with preview-branch expectations into `#main`, the update attached as the message's context (other pages default to the page chat).
- `tendriller-contrib`: add cookbook `cookbooks/upstream-templates-and-cross-log-updates/COOKBOOK.md` and keep `catalog.json` + source pins in step.

---

## 6. Protocol and qualification boundaries

This protocol is pre-public: refactor shared mechanisms directly rather than retaining parallel compatibility paths. Protocol signatures use ML-DSA-65; key wrapping uses pure ML-KEM-768. Classical browser and external identity adapters have separate, explicit boundaries.

Routine authorization and messaging use independently replayed operation sequences. Optional STARK proofs retain their own pinned program identities and verification artifacts. A successful replay test or an older guest receipt does not qualify changed guest source. Reducer-registry simulation also does not qualify an application migration. Each claim needs evidence at its own boundary.
