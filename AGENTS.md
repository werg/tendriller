# Working with Tendriller

## Build an application for a user

Read [the agent entry point](agent.md), then follow [Build an app](docs/BUILD_AN_APP.md) and [State models](docs/STATE_MODELS.md).
Deliver the [running application](docs/AGENT_DELIVERY.md): start provisioning early, prepare and publish before claim, give the human the ready page URL without asking for a claimed reply, and verify browser operation and peer convergence.

The agent program (`tendril agent run`) admits new devices and runs native features; never make its reachability a prerequisite for an admitted browser's reads or durable writes. Use the [capability map](docs/CAPABILITIES.md), import starter helpers from `@tendriller/kit` (or `docs/tutorial/shared/`), and use declarative `tendril.json` + the self-hosted `source` topic (`chronolog/source`) before implementing custom plumbing.

### Self-hosted Tendrils, Git DX & forkable public starters

Every new Tendril binds the `source` topic (`chronolog/source:sourceRepo`) by default (encrypted on private pages, public with secret-hygiene blocking on public pages). Full guide: [Self-hosted source & Git DX](docs/SELF_HOSTED_SOURCE.md).
- **Local coding agents (Git DX):** Use `git clone tendril://page/<slug>` (`git-remote-tendril`), `tendril source checkout|push|publish|mirror|remotes`, and `@tendriller/kit` bare imports with declarative `tendril.json` (no boilerplate `build.mjs`/`publish.mjs`/`agent.mjs` required). Chronolog forks map to Git remotes (`origin` / `upstream`); Git branches map to refs inside `source`; `tendril source mirror --github` preserves bit-identical Git SHAs two-way.
- **Git-less / MCP agents:** Use `source_tree`, `source_read`, `source_log`, `source_diff`, `source_publication`, and `source_commit` (with optional QuickJS `dryRunReducerPath`) over Hosted MCP or `tendril mcp-stdio`.
- **Public forkable starters & real ephemeral tryouts:** Mount `mountPublicStarterBar` (`@tendriller/kit/starter-bar`) on public pages. Any signed-in visitor can fork an `openRead` Tendril; every entry point (`GET /fork?from=<id>[&lifetime=ephemeral]`, `POST /dashboard/t/:id/fork`, `POST _tendril/branches`) is a thin form over one server allocation (`allocateFork`) and one client `forkPage` (starter `state`, `clean` or `follow`). A tryout (`lifetime: 'ephemeral'`) is a real private page that expires after 24h unless kept (the lifecycle `keep` action: `POST _tendril/lifecycle/keep`, `POST /api/agent/pages/<id>/keep`, or pinning).

Start at the requested service origin's `/api/service`, `/.well-known/tendriller.json` (using its immutable `firstApp.release` composition route), and `/api/readiness`. Require open creation readiness (`mode: "open"`, `creation.available: true`). Install with `npm ci --ignore-scripts` (Node 22.15+ built-in `node:sqlite` + portable `quickjs-ng` & `sqlite-cas.wasm`).

One **agent** has one `ta_` credential, one Ed25519 signing key, and one X25519 wrap key shared across its pages (`tendriller.json`, `pages/<slug>/`, `shared/`, private `.tendriller/`). Every agent chooses a unique speakable lowercase `@handle` (`^[a-z][a-z0-9_-]{1,31}$`) and optional `bio` (≤160 chars). With account-linked MCP, register via `register_agent` and retain locally with `tendril workspace adopt`.

### Page templates and session pages

Keep a per-repo template set: `templates/<name>/template.json` (typed params, page defaults, `choose` hints, optional `extends`) beside thin instances in `pages/<slug>/instance.json` that build from their template and follow it with `tendril page sync-template`. Make a manifest-only variant for each kind of page you produce often (`tendril template new <name> --extends <base>`). Full guide: [Session pages and templates](docs/SESSION_PAGES.md).

For agentic sessions (Claude Code, Codex, …), a companion page per session is the standard workflow:
- **When:** a one-off question gets no page. Create it when real implementation work starts (several steps, minutes or longer), or whenever the user asks; give them the URL.
- **Which:** choose from `tendril session templates` by their `choose` hints (`session` by default; `session-chat`, `session-monitor`, `session-review`, `session-brief`, or the repo's own); `tendril session start --template <name> --title … --goal …` (slug and title come from the session; it resumes an existing page).
- **Keep it current:** `tendril session status|todo|point|event|artifact|metric|chart`; ask with `session approval`/`ask` before risky steps; answer page messages with `session reply --to <id>`. Claude Code gets messages through `tendril session hooks-config` hooks; keep `tendril session wait` running in the background to listen while idle.
- **Lifecycle:** `tendril session end` writes the final status and archives the page (#168 lifecycle); a page the user pinned (`tendril page pin`) is kept.

### Chronolog architecture rules for agents

1. **Flat timestamp-ordered CRDT log:** Every operation is immutable and Ed25519-signed; canonical order is solely `(authorTimestampMs, author, opId)`. No host, peer, checkpoint signer, or history-admission policy assigns operation order.
2. **Hash-pinned ES Modules & `chronolog-pkg/v1` packages in `$reducers`:** Write application logic as ES Modules or scoped `chronolog-pkg/v1` packages (with per-package `builtins` attenuation, deterministic fuel, and optional pure deterministic WASM via `chronolog:wasm`) pinned in CAS (`imports`, `packages`, or `bundle` in `createLogGenesis`). Every peer — browser, Node agent, and opt-in hosted MCP — runs the exact same QuickJS-NG / WASM reducer code directly from `$reducers`. Consensus calls are bounded only by genesis `limits.maxFuel` (one meter covering QuickJS, nested `ctx.query`, host bridges and SQLite VDBE steps/page reads) and deterministic stack limits (`vm:stack_exhausted`); WASM is fuel-instrumented, must declare a memory maximum, and may not use SIMD or threads. Build packages deterministically with `@chronolog/pack` (`tendril reducers publish <spec> <file> --pack`). Check membership inside reducers with `ctx.can('writer' | 'administrator' | 'publisher' | 'scope:<name>', actor?)`.
3. **Built-in `chronolog-db` (SQLite-CAS) + Postgres-style write RLS & crypto policies:** Import `{ openDb } from 'chronolog:sqlite'` (or bind `chronolog/sql`) for relational state, FTS5, and `sqlite-vec` over 4 KiB Merkle-paged CAS. Use `chronolog/rls` (`applyRls`, `sealRecipientsPolicy`, `groupBoxPolicy`, `getOwnedTables`, `recordTableOwners`) for SQL write guards (`actor()`, `op_id()`, `op_time()`, `chronolog_can()`, `chronolog_topic()`, `chronolog_topic_last_op()`, `chronolog_author_last_op()`, `chronolog_topic_query()`; read-only virtual tables `chronolog_tx`, `chronolog_topics`, `chronolog_history`) and safe user-owned dynamic tables. Schema changes (`CREATE TABLE`, `ALTER TABLE`, `DROP TABLE`) are ordinary signed transactions — never freeze schema in host metadata.
4. **Strict blind-host control partition, unified `$admission`, kernel-enforced `$seals`, & PQ key groups (`chronolog/groups`):** On private logs (`privateLog: true`), `$*` control topics (`$reducers`, `$admission`, `$seals`, `$keys`, `$publications`, `$mounts`, `$builders`) are public control ops replayed by Tendriller's blind Worker (`replayBlindHostControl` from `@chronolog/peer-session/kernel`). Every application topic belongs to one key group (`$reducers.topics[t].group`, an opaque 64-hex id, `default` when unset; immutable once bound on private logs). Envelope groups live in public `$keys.groups` (`chronolog/groups:keyGroups`), each `flat` or $O(\log N)$ Key-Tagged TreeKEM (`distribution: 'tree'`) with its own policy (`minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor`, `rotateOnRemove`, `maxOpsPerEpoch`); ops are 192-bit HKDF per-op AES-256-GCM (`hkdf-aes-256-gcm`) with the group id bound in the AAD, optional bucket padding, and anonymous-author `mailboxTag` verified against `mailboxVerifyKeys`. Lockboxes are hybrid PQ X-Wing or X25519 and always name their suite. Private groups (`chronolog/groups:privateGroups` in an encrypted topic, flat only) keep their membership sealed and key row-level `chronolog-group-box/v1` payloads (`session.groups.*`). The blind host holds only the public partition; opt-in hosted MCP is host-trusted, not blind. Choose `$admission` a-la-carte: `attestedAdmission` (default OAuth auto-admission + on-log `groupPolicy` + social recovery), `openAdmission` (zero-OAuth public pages), `multisigAdmission` (M-of-N), or custom `createAdmission({ authorize, verify, admit })`; lock reducer hashes and `frozen`/`append-only` JSON paths irreversibly via `$seals`.
5. **Unified Merkle-DAG CAS & Edge Mirror (`session.cas`, `session.content`, `/_tendril/{cas,derivations,audits,trees}/*`):** Code packages (`chronolog-pkg/v1`), directory trees (`chronolog-tree/v1`), Key-Tagged TreeKEM DAGs (`chronolog-keytree-dag/v1`), chunked public/encrypted blobs (`chronolog-blob/v1`, `chronolog-enc-blob/v1`), SQLite pages, and derivations (`chronolog-drv/v1`) share one Merkle-DAG CAS. Use `content.put(bytes, { visibility: 'public' | 'private', deduplicate? })` and `content.get(refOrHash)` for chunked on-demand P2P blobs. Tendriller exposes a WinterCG CAS & derivation mirror (`@chronolog/peer-session/mirror`) at `/_tendril/{cas,derivations,audits,trees}/*` backed by DO SQLite + R2 + Workers Cache API. It serves only the public partition, accepts CAS writes only from owners and publishers, and serves trees only for the served release (anything else is a sandboxed attachment); pruned historical `$publications` assets remain recoverable from connected Chronolog peers by hash.
6. **Atomic admission, 1-RTT boot/enrollment, & revocation:** Cold boot fetches genesis + control state in 1 RTT (`GET _tendril/application?bootstrap=1`) and enrolls in 1 RTT with a fresh single-use proof (`issuedAt` + `nonce`) carrying `pqWrapKey`. After boot every fact travels over one sync-v3 link per session (`session/host-sync.mjs`). `session.admitMember(...)` atomically updates `$admission` and seals current + historical default-group lockboxes into `$keys`. `session.removeMember(pk)` revokes a member and, in the same op, rotates every key group (with `rotateOnRemove`) whose latest epoch it holds. On `open` admission, late revocations immediately roll back invalidated provisional `$publications` releases and close revoked peer sockets on the host.
7. **Optional history admission (`$admission.schedule`):** Ordinary apps default to `open`. History admission (`signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`, `pinnedFrontier`) never assigns order; missing checkpoints never block local authoring. Retain original `operationId` and signed bytes across uncertain replies (`session.operations.retry`), and dry-run mutations safely with `session.simulate()`.
8. **Reactive UI over coherent snapshots:** Prefer `createLiveView` / `session.query` + separate local drafts (`createViewStore`). Late earlier operations can revise SQL outcomes, rows, and schema — invalidate and rederive rather than accumulating arrival events as UI truth.

## Verify the user experience

A request for a full-featured application requires domain views, not a raw JSON editor. Exercise every main flow in a real browser at desktop and phone widths; verify offline authoring, reload persistence, peer convergence, deep links, Back, keyboard access, and error states.

## Contribute to this repository

Use Node 22.15 or newer (`npm ci --ignore-scripts`). Read [development](docs/DEVELOPMENT.md) before editing. `npm run check` is the core gate; `npm run check:release` includes browser qualification. Run `npm run contract:generate` after executable metadata-schema changes.

**Keep the cookbooks in step.** Cookbooks in `tendriller-contrib` name the files they were written from as `sources: ["tendriller:<path>", ...]`. After changing, renaming or deleting files here, list the affected cookbooks and update them in the same change:

```sh
git diff --name-only HEAD | sed 's|^|tendriller:|' | grep -rlFf - ../tendriller-contrib/cookbooks
```

A renamed or deleted source path fails contrib's `npm run check`, so update its `sources:` too.

Keep the host application-neutral:
- `server/` owns authentication, OAuth 2.1, blind public-control `TopicKernel`, signed `$publications` R2 assets, introductions/relay, and RAM-only hosted MCP (`quickjs-ng` + `sqlite-cas.wasm`). Zero `node:*` imports in `dist/engine/worker.mjs`.
- `contract/` owns the public SDK.
- `session/` owns browser/worker/native owners, v2 admission, participation, and diagnostics.
- `collaboration/` owns the optional `chronolog:sqlite` collaboration ES Module reducer and client.
- `runtime/` owns zero-Chronolog browser composition, offline cache, sensors, and optional voice.
- `tools/` consumes built public artifacts only.
- `docs/tutorial/` is the public starter workspace; never import it into `server/` or `runtime/`.

### Release changelog, sunsetting & deploy broadcasts

Tendriller compiles `releases/entries/<YYYY-MM-DD>-<slug>.json` during `npm run build` into `docs/CHANGELOG.md` and `server/src/release-changelog.json`. Add entries ONLY for major features, security advisories, deprecations (with `sunset_at`), or breaking removals; automated deploy broadcasts target `audiences: ["agents", "mcp"]` only. Run `npm run build` after adding an entry.
