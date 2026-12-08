# Agent workspace

One maintenance agent, one account credential, one shared signer and shared ML-KEM-768 wrapping key; any number of explicitly granted pages. One install and optional `tendril agent run` program serve them through one control-only hub and local attach endpoint. Application writes are signed facts on participating browsers/native page stores; the page's own log service on the host stores them as ciphertext, and the hub carries none.

## Layout

```
tendriller.json                 service + agent identity + pages/<slug> registrations
setup.mjs                      workspace page scaffolding helper (delegates init/build/deploy to tendril CLI)
templates/<name>/              template.json + page source (home, notes, project-hub, session)
templates/session-*/           manifest-only session variants (chat, monitor, review, brief)
pages/<slug>/                  instance.json (thin template instance) or copied page source → dist/
.tendriller/agent/             private shared signer, wrap keys, account credential and attach state
.tendriller/pages/<page-id>/    private page record (page.json), the page log's store (log.sqlite), descriptor and setup records, initialized.json
```

Run either the standalone **Node SEA binary** (`tendril-<os>-<arch>` — zero Node, `npm`, or `node_modules` required; includes `tendril`, `git-remote-tendril`, `@tendriller/kit`, `esbuild-wasm`, `quickjs-ng`, `sqlite-cas.wasm`, and pure-JS WebRTC) or Node 22.15+ (`npm ci --ignore-scripts`). Read the chosen origin's `/api/service`, discovery and `/api/readiness` before acquisition; require open creation readiness. Install the immutable universal `firstApp.release` kit's exact SDK/kit/tools/authority/session archives once. The Notes template uses a custom ES module reducer over `chronolog:sqlite`, running on `@chronolog/peer-session` (`quickjs-ng` + `sqlite-cas.wasm`), bound to its topic on the page's log.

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
online until the owner's first browser has received the page's keys. After that,
a browser with a retained copy can read and save without the agent.

To follow coding work, choose a [Project Hub](../PROJECT_HUB.md) for a shared repo
or a [standalone session page](../SESSION_PAGES.md) for one task.

Alternatively use the account-linked route: `tendril workspace key --service ORIGIN --handle HANDLE`, call `register_agent` with its public arguments, retain the result privately, then `tendril workspace adopt --service ORIGIN --credential FILE`. The account and explicit per-page grants are independent of data membership and keys. Join an existing owner-approved agent with `workspace join`; existing pages need the dashboard's explicit agent grant and `tendril page grant <slug> <id>`. Keep the same service origin, credential and shared key across uncertain replies; never create another agent merely to retry.

`page:new` refuses nonempty source folders. `init` states the application definition to the host and opens the page's log as the agent (`shared/helpers/page-data.mjs`, `shared/native-page.mjs`): the agent creates the log with the app's topics bound to their pinned modules, encrypted under a key group unless the page is public, holds the page's keys, and records `initialized.json`. The owner account's signed-in devices get the owner role unless `--owner-grant writer|reader` says otherwise. `--browser-first` skips agent creation and leaves it to the owner's first browser. `deploy` / `tendril page publish` uploads the release files (`log/assets`) and publishes the release on the page's log through the running agent (`session.publishRelease`); before the page has a log, the host serves the deploy as its bootstrap release. With `publication: 'encrypted'` (or `--publication encrypted`), a generic public shell is the public release, while the bespoke app files are sealed under a key group's key and published as ciphertext, with each branch's release record in an encrypted releases topic (`@tendriller/core/private-publication`).

The owner signs in on the published page. The browser Worker (`shared/helpers/page-worker.mjs`) creates its persistent ML-DSA-65 device key and ML-KEM-768 wrap key, opens the page's log (`openLogPage`), and joins with the host's join attestation for its account (`_tendril/log/attest`); the running agent (or any online administrator) seals it the page's keys. Cached browsers open local state before they sync.

## Templates and session pages

The bundled templates are `home`, `notes`, `project-hub`, and `session`.
Run `npx tendril template list` (or `tendril template list` with the standalone
binary) before workspace initialization to list the built-ins. Once in a
workspace, the same command also lists workspace and repository templates.
See the [template catalog](https://cookbooks.tendriller.dev/) for optional
templates; install one before using it with `--template`.

`npm run page:new` copies a template into `pages/<slug>/` for an app you will edit. For pages you produce repeatedly, `npx tendril page new [slug] --handle <distinct-handle> --template NAME --param key=value` makes a thin instance and creates, initializes, builds and publishes it in one call; `npx tendril page sync-template` follows template changes. For agentic sessions, design bespoke repo templates in `.tendriller/templates/` (`npx tendril template new <name> --from session --repo .`) and run `npx tendril session start --handle <distinct-handle> --template <name> --title "…"` (status, structured verdicts/checks, tasks, burn-down, key points, timeline, charts, machine metrics, decisions, chat and voice); see `/docs/SESSION_PAGES.md`.

## Genesis choices

Choose these options **before creating** an agent-created page. Add them to the
initial `page new` command, which already creates the page's log (or to the first
`npm run init -- <slug>` of source you prepared without initializing a page).
`--owner-grant admin|writer|reader` and `--paranoid` are applied when the agent
creates the log; a browser-first page sets them after its first open with
`tendril page owner-grant` and `tendril page paranoid`. Declared key groups
(below) are fixed when the log is created.

History admission schedules and path seals are not on the page log yet: `init`
refuses `--admission-schedule`, `--seals` and the other genesis settings the log
does not take with `page_setting_unported`. `npx tendril --page <slug> seals inspect`
lists sealed actions and program hashes.

Use `session.simulate({ updates })` (or `npx tendril --page <slug> simulate <topic> <json>`) to inspect the outcome before signing an irreversible command.

### Topics only some people read

A page that holds something private to a subset declares a key group beside its domain, in `tendril.json` (or a template's `template.json`), by label and by person or role:

```json
"groups": {
  "journal": { "members": ["owner"], "agents": false, "topics": ["journal"] },
  "stats":   { "members": ["owner", "role:reader"], "topics": ["stats"] }
}
```

`init` binds those topics inside their groups instead of the shared partition; the page code keeps calling them `journal` and `stats`. `mountVisibilityLabel(el, session, 'journal')` from `@tendriller/kit/helpers/visibility` shows who can read one ("Only you", "You and Bob"). With `"agents": false` the agent never holds that key, so the group's keys start on the owner's first visit. Groups are fixed when the page's log is created (`page_groups_fixed`); see [Key groups & declared groups](../MEMBERSHIP.md#key-groups--declared-groups).

## Adapt the starter

History admission schedules are not on the page log yet, so the starters mount no history
panel. Device admission and publication have their own controls. To tell people when a page is
not end-to-end encrypted or the owner's Hosted MCP is active, mount
`mountGovernanceBanner({ root, session })` (`@tendriller/kit/helpers/governance`), which reads the
page's `admission.state`.

Use the shared Worker (`servePageWorker`) when creating another template.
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

Optional hosted MCP access is opted in per page and OAuth grant on `/connections` (`_tendril/mcp/connect`), using OAuth-token-wrapped ML-KEM-768 keys with zero plaintext keys stored at rest. Hosted MCP is host-trusted: the server generates the grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap the page keys sealed to that grant. Use the local agent program on a Paranoid page when the host must stay blind: pages that are not Paranoid also give the host central access to their keys (see [Security scenarios](../SECURITY_SCENARIOS.md)). Local media preview never shares or stores an image without explicit consent and a configured authorized provider.

## Verify facts and lifecycle

Stored, coherent/revisable local materialization and settlement by the page's log service (`finalized()`) are different observations. Inspect/retry the retained original—never silently change its timestamp, signer, bytes or operation ID.

Verify desktop and 320px fresh profiles, owner sign-in admitted by the agent, offline graph save/CRUD/reload, second-device admission and Remove device, convergence, actual settlement by the log service (`finalized()`), late earlier DDL/state, denied SQL rights, keyboard/focus/Back/deep links, long content, unavailable optional features and cancellation. Keep before/after screenshots. A static preview or installed adapter is not qualification. Stop all browsers/native processes and live synchronization and new-device admission stop; saved local work does not require them. Report actual process lifetimes and exact untested boundaries. Production rollout is separate.

## Connect a request worker or conversation

The optional workspace program, an actual request worker and the surrounding conversation have separate lifetimes. A connected program or `tendril watch --events` output does not start another conversation turn. Before promising that behavior, read the selected service's `/docs/CONVERSATION_DELIVERY.md` and qualify its exact host route in the same existing thread. The supplied `consumers/codex-queue.mjs` receiver steers a running Codex turn and uses queue/resume while idle or unloaded (plain `codex queue` waits for a running turn to finish). For Google Antigravity, use `consumers/antigravity-bridge.mjs` (`--mode agentapi` for continuous `agentapi send-message` delivery with workspace verification and live `ConversationService` presence, `--mode wait` for reactive one-shot background-task wake, or `--mode new-conversation` for isolated unattended runs; see `/docs/ANTIGRAVITY_INTEGRATION.md`). Verify an incoming request is injected into the active turn before completion, then verify two idle wake requests across turn completion. Neither host admission nor a queue receipt proves the request was handled.

Use `shared/helpers/agent-requests.mjs` for durable requests, receipts and answers, and worker-owned ephemeral presence. Only a worker handling the advertised topics may announce them. Match the intended peer, `consumerId` and request topic in the browser, and verify that stopping the worker removes its availability while the workspace program stays connected. Keep per-page handled cursors with durable work (`consumers/request-worker.mjs`, `shared/helpers/agent-consumer.mjs`); stdout/read cursors alone do not acknowledge handling. A late earlier operation can invalidate an event cursor (`EVENT_CURSOR_STALE`); the worker stops for review rather than rewriting it.
