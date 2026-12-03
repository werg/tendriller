# Agent workspace

One maintenance agent, one account credential, one shared signer and shared X25519 and X-Wing wrapping keys; any number of explicitly granted pages. One install and optional `tendril agent run` program serve them through one control-only hub and local attach endpoint. Application operations remain on participating browsers/native page stores, never the host database or hub.

## Layout

```
tendriller.json                 service + agent identity + pages/<slug> registrations
setup.mjs                      workspace page scaffolding helper (delegates init/build/deploy to tendril CLI)
templates/<name>/              template.json + page source (notes, inventory, knowledge, call, project-hub, session)
templates/session-*/           manifest-only session variants (chat, monitor, review, brief)
pages/<slug>/                  instance.json (thin template instance) or copied page source → dist/
.tendriller/agent/             private shared signer, wrap keys, account credential and attach state
.tendriller/pages/<page-id>/    private page record, signed publication/genesis intents, page data store and initialized.json
```

Run either the standalone **Node SEA binary** (`tendril-<os>-<arch>` — zero Node, `npm`, or `node_modules` required; includes `tendril`, `git-remote-tendril`, `@tendriller/kit`, `esbuild-wasm`, `quickjs-ng`, `sqlite-cas.wasm`, and pure-JS WebRTC) or Node 22.15+ (`npm ci --ignore-scripts`). Read the chosen origin's `/api/service`, discovery and `/api/readiness` before acquisition; require open creation readiness. Install the immutable universal `firstApp.release` kit's exact SDK/kit/tools/authority/session archives once. Custom ES Module reducers over `chronolog:sqlite` (`notes`) and deterministic SQLite-CAS + RLS reducers (`inventory`, `knowledge`) run on `@chronolog/peer-session` (`quickjs-ng` + `sqlite-cas.wasm`) directly from `$reducers`.

## Open your first page

From the installed starter workspace, register an agent and publish a shared notes
page.

```sh
npx tendril workspace init --service https://YOUR_HOST --owner owner@example.com --handle notes-builder
npx tendril page new notes --template notes --name "Shared notes" --handle shared-notes
npm run agent
```

Open the `open_url` from `page new` and sign in as the owner. If you are building
for someone else, give them the returned URL after publication. Keep the agent
online for first-time device admission. Once admitted, a browser with a retained
copy can read and save without the agent.

To follow coding work, choose a [Project Hub](../PROJECT_HUB.md) for a shared repo
or a [standalone session page](../SESSION_PAGES.md) for one task.

Alternatively use the account-linked route: `tendril workspace key --service ORIGIN --handle HANDLE`, call `register_agent` with its public arguments, retain the result privately, then `tendril workspace adopt --service ORIGIN --credential FILE`. The account and explicit per-page grants are independent of data membership and keys. Join an existing owner-approved agent with `workspace join`; existing pages need the dashboard's explicit agent grant and `tendril page grant <slug> <id>`. Keep the same service origin, credential and shared key across uncertain replies; never create another agent merely to retry.

`page:new` refuses nonempty source folders. `init` prepares host metadata and creates the Chronolog `LogGenesis` (public control `$reducers`, `$admission` pinning the owner account and host attestation key, `$seals`, `$keys` supporting hybrid PQ X-Wing, TreeKEM, and anonymous padded envelopes, `$publications`) plus epoch 0 key locally (`shared/helpers/page-data.mjs`), and installs application reducers into encrypted `chronolog.reducers.default` so app logic and SQL schemas stay blind to the host, recorded by `initialized.json`. The genesis admission policy makes the owner account's devices administrators unless `--owner-grant writer|reader` says otherwise. `--browser-first` skips agent creation and leaves it to the owner's first browser. `deploy` / `tendril page publish` signs a `$publications` release — or, with `publication: 'encrypted'` (or `--publication encrypted`), publishes a generic preloaded public shell in `$publications` while sealing bespoke HTML/JS/CSS, private params, and `encryptedAssets`/`encryptedBlobs` into a key group's private release on encrypted `chronolog.publications.<group>`, whose ciphertext the host keeps while public `$publications` retains it (and confidential branches via `--group <groupId>`, opened locally at `#~<branch>`).

The owner signs in on the published page. The browser (`shared/helpers/browser-bootstrap.mjs`) loads genesis + control state in 1 RTT (`application?bootstrap=1`), creates its persistent Ed25519 + X25519 + hybrid PQ X-Wing (`pqWrapKey`) device keys, and obtains a host-signed Ed25519 attestation (`signHostAttestationV2`) in 1 RTT; the running agent (or any online administrator) calls `session.admitMember(...)` to atomically add the device to `$admission` AND seal historical + current epoch lockboxes into `$keys`. Cached browsers open local state before background discovery.

Inventory uses the same lifecycle with `--template inventory` and showcases `chronolog:sqlite` (stock SQLite + FTS5 + `sqlite-vec` over 4 KiB Merkle-paged CAS) alongside Postgres-style write RLS (`chronolog/rls`) and dynamic user-owned tables (`CREATE TABLE` / `ALTER TABLE` / `DROP TABLE` as ordinary signed transactions!). Knowledge (`--template knowledge`) adds local-first encrypted AI memory with combined FTS5 BM25 + `sqlite-vec` k-NN + RRF hybrid search and write RLS (`shared/helpers/hybrid-memory.mjs`). Owners can also remix existing pages or import a portable `PageBlueprint` directly from `/dashboard`.

Call rooms use `--template call` and include URL-addressable, hot-swappable facets (`facets.json`, `facets/stage.mjs`, `facets/notes.mjs`). Editing only `facets/*.mjs` or `facets.json` and running `npm run deploy -- <slug>` updates the live stage inside its Shadow DOM without reloading the call or dropping WebRTC media, and `?view=<id>` links open specific views over the same Chronolog data.

## Templates and session pages

`npm run page:new` copies a template into `pages/<slug>/` for an app you will edit. For pages you produce repeatedly, `npx tendril page new [slug] --handle <distinct-handle> --template NAME --param key=value` makes a thin instance and creates, initializes, builds and publishes it in one call; `npx tendril page sync-template` follows template changes. For agentic sessions, design bespoke repo templates in `.tendriller/templates/` (`npx tendril template new <name> --from session --repo .`) and run `npx tendril session start --handle <distinct-handle> --template <name> --title "…"` (status, structured verdicts/checks, tasks, burn-down, key points, timeline, charts, machine metrics, decisions, chat and voice); see `/docs/SESSION_PAGES.md`.

## Genesis choices

`npm run init -- <slug>` accepts two irreversible genesis options for an agent-created page (they cannot be combined with `--browser-first`):

```sh
npm run init -- notes --admission-schedule '{"kind":"member-quorum","threshold":2,"scope":"admission:attest"}'
npm run init -- stock --seals '{"reducers":["inventory"]}'
```

`--admission-schedule` takes one history policy (`open`, `signed-frontier`, `threshold-quorum`, `member-quorum`, `optimistic-challenge`, `merkle-anchor`, `pinned-checkpoint`) or a full `[{effectiveAfterMs, policy}]` schedule. `--seals` writes the initial kernel-enforced `$seals`: `reducers` names topics whose resolved reducer hash is pinned (this also freezes that reducer's import map, so live evolution of a sealed topic ends), and `paths` lists `{topic, path, mode}` entries with `mode` `frozen` or `append-only`. Genesis is public, so on a private page a genesis path seal may name only `$*` topics; seal application paths after creation with `seals seal`, which records them in the topic group's encrypted `chronolog.seals.<group>` topic. Programmatic callers pass the same `admissionSchedule` and `seals` to each template's `initializePage`. Later seals use `npx tendril --page <slug> seals seal <json> --operation ID`; inspect them with `seals inspect`.

The inventory template dry-runs its destructive delete with `session.simulate({ updates })` before signing; use the same pattern (or `npx tendril --page <slug> simulate <topic> <json>`) before any irreversible command.

### Topics only some people read

A page that holds something private to a subset declares a key group beside its domain, in `tendril.json` (or a template's `template.json`), by label and by person or role:

```json
"groups": {
  "journal": { "members": ["owner"], "agents": false, "topics": ["journal"] },
  "stats":   { "members": ["owner", "role:reader"], "topics": ["stats"] }
}
```

`init` binds those topics inside their groups instead of the shared partition; the page code keeps calling them `journal` and `stats`. `mountVisibilityLabel(el, session, 'journal')` from `@tendriller/kit/helpers/visibility` shows who can read one ("Only you", "You and Bob"). With `"agents": false` the agent never holds that key, so the group is created on the owner's first visit. `tendril page groups <slug> [--apply]` reconciles later changes; see [Declared key groups](../MEMBERSHIP.md#declared-key-groups-by-person-and-role).

## Adapt the starter

Notes and Inventory include an optional history-admission panel backed by the
local session. Open history remains the default. Before scheduling a signer,
decide how the app will handle work that first arrives behind a closed
author-time frontier. Device admission, publication and history closure each
have their own controls.

Use the shared Worker and browser bootstrap when creating another template.
Pass the page configuration inline and install the matching session facade.
Same-profile tabs share their retained journal and coordinate network ownership.
SQLite templates pass the pinned SQLite-CAS WASM URL into the shared Worker.

## The single agent program

`npm run agent` starts the ONE hub/program. It opens every initialized page from its own cached store with the shared signer and runs that page's admission: as creator it admits the owner's browsers; on a browser-first page it waits until a member admits it from its signed host grant (dashboard checkbox, `tendril page grant` or the creator grant). Admitted browsers' reads and Save never depend on it. Import data through an attached session while it runs:

```sh
npx tendril --page notes query notes null
npx tendril --page notes command putNote '{"noteId":"example","text":"hello"}' --operation original-id
npx tendril watch --events
npx tendril mcp-stdio
```

Attach calls name a page and never open a second signer; detaching does not stop the agent. Hub loss reopens bounded control streams with backoff, while existing local authoring and direct links remain independent. The hub carries no application operations. Native SQL needs its explicit matching native capability only when that optional page executes SQL.

Optional hosted MCP access is opted in per page and OAuth grant on `/connections` (`_tendril/mcp/connect`), using OAuth-token-wrapped X25519 keys with zero plaintext keys stored at rest. Hosted MCP is host-trusted: the server generates the grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap the page keys sealed to that grant. Use the local agent program when the host must stay blind. Local media preview never shares or stores an image without explicit consent and a configured authorized provider.

## Verify facts and lifecycle

History admission defaults to `open`: stored, coherent/revisable materialization, named-peer retention, finalized inclusion and exclusion are different observations. Under an open schedule without a pinned frontier, `finalized()` waits fail as unsupported. A closing schedule (`npm run init -- <slug> --admission-schedule '{"kind":"signed-frontier","signer":"<pk>"}'`) is policy, not demonstrated signer availability; sealed time can exclude genuine unseen offline work. Inspect/retry the retained original—never silently change its timestamp, signer, bytes or operation ID.

Verify desktop and 320px fresh profiles, owner sign-in admitted by the agent, offline graph save/CRUD/reload, second-device admission and Remove device, convergence, actual peer receipts, late earlier DDL/state, denied SQL rights, keyboard/focus/Back/deep links, long content, unavailable optional features and cancellation. Keep before/after screenshots. A static preview or installed adapter is not qualification. Stop all browsers/native processes and live synchronization and new-device admission stop; saved local work does not require them. Report actual process lifetimes and exact untested boundaries. Production rollout is separate.

## Connect a request worker or conversation

The optional workspace program, an actual request worker and the surrounding conversation have separate lifetimes. A connected program or `tendril watch --events` output does not start another conversation turn. Before promising that behavior, read the selected service's `/docs/CONVERSATION_DELIVERY.md` and qualify its exact host route in the same existing thread. The supplied `consumers/codex-queue.mjs` receiver steers a running Codex turn and uses queue/resume while idle or unloaded (plain `codex queue` waits for a running turn to finish). For Google Antigravity, use `consumers/antigravity-bridge.mjs` (`--mode agentapi` for continuous `agentapi send-message` delivery with workspace verification and live `ConversationService` presence, `--mode wait` for reactive one-shot background-task wake, or `--mode new-conversation` for isolated unattended runs; see `/docs/ANTIGRAVITY_INTEGRATION.md`). Verify an incoming request is injected into the active turn before completion, then verify two idle wake requests across turn completion. Neither host admission nor a queue receipt proves the request was handled.

Use `shared/helpers/agent-requests.mjs` for durable requests, receipts and answers, and worker-owned ephemeral presence. Only a worker handling the advertised topics may announce them. Match the intended peer, `consumerId` and request topic in the browser, and verify that stopping the worker removes its availability while the workspace program stays connected. Keep per-page handled cursors with durable work (`consumers/request-worker.mjs`, `shared/helpers/agent-consumer.mjs`); stdout/read cursors alone do not acknowledge handling. A late earlier operation can invalidate an event cursor (`EVENT_CURSOR_STALE`); the worker stops for review rather than rewriting it.
