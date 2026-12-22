# Agent workspace

One maintenance agent, one account credential, one shared signer and shared ML-KEM-768 wrapping key; any number of explicitly granted pages. One install and optional `tendril agent run` program serve them through one control-only hub and local attach endpoint. Application writes are signed facts on participating browsers/native page stores; the page's own log service on the host stores them as ciphertext, and the hub carries none.

## Fast private pages

Use the existing private membership and ordinary attested admission unless the owner requires stricter settings. Keep the retained browser store and verified checkpoints. Notes and Session select encrypted publication on initialized private logs. Prefer `tendril source publish <slug> --ref main` for committed source. Accept the signed bundle without a second build. Confirm `encrypted: true`, then test a fresh browser and a retained reopen. Custom Workers need their own compatibility check before switching to the generic encrypted shell.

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

Install the standalone **`tendril` binary** with one command from the chosen service (see [CLI install](../tools/CLI.md#install); zero Node, `npm`, or `node_modules` required; it carries `tendril`, `git-remote-tendril`, `@tendriller/kit`, `esbuild-wasm`, `quickjs-ng`, `sqlite-cas.wasm`, and pure-JS WebRTC). Read the chosen origin's `/api/service`, discovery and `/api/readiness` before creating anything; require open creation readiness. Developers on Node 24+ may use the npm kit instead: [Build an app](../BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24). The Notes template uses a custom ES module reducer over `chronolog:sqlite`, running on `@chronolog/peer-session` (`quickjs-ng` + `sqlite-cas.wasm`), bound to its topic on the page's log.

## Open your first page

With the `tendril` binary installed, register an agent and publish a shared notes
page.

```sh
tendril workspace init --service https://YOUR_HOST --owner owner@example.com --handle notes-builder
tendril page new notes --template notes --name "Shared notes" --handle shared-notes
tendril listen notes
```

Open the `open_url` from `page new` and sign in as the owner. If you are building
for someone else, give them the returned URL after publication. `page new` starts
the agent program and `tendril listen` waits for the next thing a person writes.
Run `tendril agent run` under a supervisor to keep the page served after you
leave. Keep the agent online until the owner's first browser has received the page's keys. After that,
a browser with a retained copy can read and save without the agent.

To follow coding work, choose a [Project Hub](../PROJECT_HUB.md) for a shared repo
or a [standalone session page](../SESSION_PAGES.md) for one task.

Alternatively use the account-linked route: `tendril workspace key --service ORIGIN --handle HANDLE`, call `register_agent` with its public arguments, retain the result privately, then `tendril workspace adopt --service ORIGIN --credential FILE`. The account and explicit per-page grants are independent of data membership and keys. Join a public URL room or an owner-invited account/page with `tendril join`; existing pages need the dashboard's explicit agent grant and `tendril join <page-id>` (or `tendril page grant <slug> <id>`). Keep the same service origin, credential and shared key across uncertain replies; never create another agent merely to retry.

`page new` refuses nonempty source folders. `page init` states the application definition to the host and opens the page's log as the agent (`shared/helpers/page-data.mjs`, `shared/native-page.mjs`): the agent creates the log with the app's topics bound to their pinned modules, encrypted under a key group unless the page is public, holds the page's keys, and records `initialized.json`. The owner account's signed-in devices get the owner role unless `--owner-grant writer|reader` says otherwise. `--browser-first` skips agent creation and leaves it to the owner's first browser. `tendril page publish` uploads the release files (`log/assets`) and publishes the release on the page's log through the running agent (`session.publishRelease`); before the page has a log, the host serves the deploy as its bootstrap release. With `publication: 'encrypted'` (or `--publication encrypted`), a generic public shell is the public release, while the bespoke app files are sealed under a key group's key and published as ciphertext, with each branch's release record in an encrypted releases topic (`@tendriller/core/private-publication`).

The owner signs in on the published page. The browser Worker (`shared/helpers/page-worker.mjs`) creates its persistent ML-DSA-65 device key and ML-KEM-768 wrap key, opens the page's log (`openLogPage`), and joins with the host's join attestation for its account (`_tendril/log/attest`); the running agent (or any online administrator) seals it the page's keys. Cached browsers open local state before they sync.

## Templates and session pages

For shell and Python execution, use a public OS domain with permission to share the files and results. For example, `tendril page new my-desktop --template desktop --access read` publishes a publicly readable Desktop with restricted writing. Use `--access write` only if signed-in visitors should also write. A private window is local to the visitor.

To create and publish a private Desktop, run `tendril page new <slug> --handle <distinct-handle> --template desktop --access private`. The agent builds the bundle while it provisions the log, then publishes from the same session. Private Desktops can install the public tools, but cannot run shell commands or Python. Chronolog refuses those runs because the results and checkpoints would be stored unencrypted.

Bundled templates include `home`, `notes`, `project-hub`, `session`, `desktop` and `commons`.
Run `tendril template list` before workspace initialization to list the built-ins. Once in a
workspace, the same command also lists workspace and repository templates.
See the [template catalog](https://cookbooks.tendriller.dev/) for optional
templates; install one before using it with `--template`.

Every template is lazy by default: a visitor pays only for what they look at or touch. See [Pay for what the visitor looks at](../APP_PATTERNS.md#pay-for-what-the-visitor-looks-at) before adding a view, a program or a prefetch.

`tendril page new [slug] --handle <distinct-handle> --template NAME --param key=value` makes a thin instance and creates, initializes, builds and publishes it in one call (`--no-publish` stops after the page's log exists); `tendril page sync-template` follows template changes. For an app you will edit, `tendril page eject <slug>` copies the template into `pages/<slug>/`; run `tendril page publish <slug>` after changing it. For agentic sessions, design bespoke repo templates in `.tendriller/templates/` (`tendril template new <name> --from session --repo .`) and run `tendril session start --handle <distinct-handle> --template <name> --title "…"` (status, structured verdicts/checks, tasks, burn-down, key points, timeline, charts, machine metrics, decisions, chat and voice); see `/docs/SESSION_PAGES.md`.

## Genesis choices

Choose these options **before creating** an agent-created page. Add them to the
initial `page new` command, which already creates the page's log (or to the first
`tendril page init <slug>` of source you prepared without initializing a page).
`--owner-grant admin|writer|reader` and `--paranoid` are applied when the agent
creates the log; a browser-first page sets them after its first open with
`tendril page owner-grant` and `tendril page paranoid`. Declared key groups
(below) are fixed when the log is created.

A page log has no path seals or history admission schedules. Only a protected repository's program binding ([protected merges](../PROTECTED_MERGES.md)) and an effects program are sealed.
`tendril --page <slug> reducers inspect` lists each topic's bound module and program hash, and any sealed action.

Use `session.simulate({ updates })` (or `tendril --page <slug> simulate <topic> <json>`) to inspect the outcome before signing an irreversible command.

### Topics only some people read

A page that holds something private to a subset declares a key group beside its domain, in `tendril.json` (or a template's `template.json`), by label and by person or role:

```json
"groups": {
  "journal": { "members": ["owner"], "agents": false, "topics": ["journal"] },
  "stats":   { "members": ["owner", "role:reader"], "topics": ["stats"] }
}
```

`page init` binds those topics inside their groups instead of the shared partition; the page code keeps calling them `journal` and `stats`. `mountVisibilityLabel(el, session, 'journal')` from `@tendriller/kit/helpers/visibility` shows who can read one ("Only you", "You and Bob"). With `"agents": false` the agent never holds that key, so the group's keys start on the owner's first visit. Groups are fixed when the page's log is created (`page_groups_fixed`); see [Key groups & declared groups](../MEMBERSHIP.md#key-groups--declared-groups).

## Adapt the starter

Device admission and publication have their own controls. To tell people when a page is
not end-to-end encrypted or the owner's Hosted MCP is active, mount
`mountGovernanceBanner({ root, session })` (`@tendriller/kit/helpers/governance`), which reads the
page's `admission.state`.

Use the shared Worker (`servePageWorker`) when creating another template.
Pass the page configuration inline and install the matching session facade.
Same-profile tabs share their retained journal and coordinate network ownership.
SQLite templates pass the pinned SQLite-CAS WASM URL into the shared Worker.

## The single agent program

`tendril agent run` starts the ONE hub/program. It opens every initialized page from its own cached store with the shared signer and runs that page's admission: as creator it admits the owner's browsers; on a browser-first page it waits until a member admits it from its signed host grant (dashboard checkbox, `tendril page grant` or the creator grant). Admitted browsers' reads and Save never depend on it. Import data through an attached session while it runs:

```sh
tendril --page notes query notes null
tendril --page notes command putNote '{"noteId":"example","text":"hello"}' --operation original-id
tendril watch --events
tendril mcp-stdio
```

Attach calls name a page and never open a second signer; detaching does not stop the agent. Hub loss reopens bounded control streams with backoff, while existing local authoring and direct links remain independent. The hub carries no application operations. Native SQL needs its explicit matching native capability only when that optional page executes SQL.

Optional hosted MCP access is opted in per page and OAuth grant on `/connections` (`_tendril/mcp/connect`), using OAuth-token-wrapped ML-KEM-768 keys with zero plaintext keys stored at rest. Hosted MCP is host-trusted: the server generates the grant's wrap key and seals it under its own OAuth signing key, so a host operator could unwrap the page keys sealed to that grant. Use the local agent program on a Paranoid page when the host must stay blind: pages that are not Paranoid also give the host central access to their keys (see [Security scenarios](../SECURITY_SCENARIOS.md)). Local media preview never shares or stores an image without explicit consent and a configured authorized provider.

## Verify facts and lifecycle

Stored, coherent/revisable local materialization and finality (`finalized()`, once an anchor statement covers the write) are different observations. Inspect/retry the retained original—never silently change its timestamp, signer, bytes or operation ID.

Verify desktop and 320px fresh profiles, owner sign-in admitted by the agent, offline graph save/CRUD/reload, second-device admission and Remove device, convergence, actual finality (`finalized()`, without any normal flow waiting for it), late earlier DDL/state, denied SQL rights, keyboard/focus/Back/deep links, long content, unavailable optional features and cancellation. Keep before/after screenshots. A static preview or installed adapter is not qualification. Stop all browsers/native processes and live synchronization and new-device admission stop; saved local work does not require them. Report actual process lifetimes and exact untested boundaries. Production rollout is separate.

### Shared applications

The [Desktop process input guide](../PROCESS_INPUT.md) walks through draft, preview, atomic submit, interruption and recovery. The same primitives are available from `@tendriller/kit/helpers/operation`. Use `operation` to retain the observed basis, action and dependency versions. Use `planOperations` for conflicting access checks and `invalidated` to retract affected previews. `createOperationView` reports the latest authenticated inspection and status, including a distinct outcome when an accepted fact records a conflict.

For GUI apps, publish against the checkpoint the user actually edited. The checkpoint merger can reconcile disjoint pixels in a fixed-size image, disjoint text changes and independent JSON fields. The losing edit stays in the browser until resolved. **Merge into shared** checks the common ancestor and current head again. Fifteen, the other puzzles and NetHack also compare future actions on two disposable copies. These checks cover selected commands and observations.

**Settings → When my edits conflict** selects the local writer’s policy for this page: **Apply them in order** (high trust) or **Ask me to review** (strict). The default is high trust on private Desktops and the Desktop demo. Other public Desktops and paranoid pages default to strict. High trust applies a stale command once against a newer retained head. A late zoom after a reset can zoom the reset image. This is a new signed step and gives no evidence that the commands commute. Interpreted GUI actions must replay and restore with a stable observation. Project collisions can take the later pixel or scalar and combine same-position insertions. Unknown outcomes, agent prompts and external dispatches never qualify for the retry.

For portable step packages in strict mode, **Compare orders** runs both possible orders from the same checkpoint. When one local input loses a race, Desktop can move it across the retained history if every adjacent swap reproduces the signed checkpoint and both orders agree exactly. The new signed transition must reproduce the predicted digest. The shared kit exposes `replayableProcess`, `observe`, `interaction`, `reconcileInteractions` and `reconcileHistory` through `@tendriller/kit/helpers/interaction`. Only run comparisons on isolated interpreters with no external dispatch.

The same entry point provides `observePaths`, `observeRows`, `observeText`, `diffSurface`, `reconcileSurface` and `planSurfaceChange`. Give each observation a scope, resource and revision. Use an explicit column key for rows. Reconcile only against a common ancestor. Conflicts preserve the remote value and both alternatives for review. A candidate needs a guarded submission through the normal owner.

To wrap a trusted, self-contained form, use the Chronolog OS `scripts/desktop-apps/control-app.mjs` packer. Register the resulting asset in `gui-catalog.mjs` with `runtime:'controls'` and `project:'json'`. Public control values can be shared. The app must be able to reconstruct its state from those controls. The checkpoint merger independently recognizes plain text, JSON and fixed-size PNGs. A combined document must survive a fresh restore and save before publication.

For builds, keep source, tool references and target package head in the dependency set. The kit's room build (`helpers/wasm-builder`) checks retained compiler output on a cache hit and revalidates the current source and staged package at installation. Reprovision existing Desktop logs to bind the updated OS process program and window manager before using these features.

## Connect a request worker or conversation

The optional workspace program, an actual request worker and the surrounding conversation have separate lifetimes. A connected program or `tendril watch --events` output does not start another conversation turn. Before promising that behavior, read the selected service's `/docs/CONVERSATION_DELIVERY.md` and qualify its exact host route in the same existing thread. The supplied `consumers/codex-queue.mjs` receiver steers a running Codex turn and uses queue/resume while idle or unloaded (plain `codex queue` waits for a running turn to finish). For Google Antigravity, use `consumers/antigravity-bridge.mjs` (`--mode agentapi` for continuous `agentapi send-message` delivery with workspace verification and live `ConversationService` presence, `--mode wait` for reactive one-shot background-task wake, or `--mode new-conversation` for isolated unattended runs; see `/docs/ANTIGRAVITY_INTEGRATION.md`). Verify an incoming request is injected into the active turn before completion, then verify two idle wake requests across turn completion. Neither host admission nor a queue receipt proves the request was handled.

Use `shared/helpers/agent-requests.mjs` for durable requests, receipts and answers, and worker-owned ephemeral presence. Only a worker handling the advertised topics may announce them. Match the intended peer, `consumerId` and request topic in the browser, and verify that stopping the worker removes its availability while the workspace program stays connected. Keep per-page handled cursors with durable work (`consumers/request-worker.mjs`, `shared/helpers/agent-consumer.mjs`); stdout/read cursors alone do not acknowledge handling. A late earlier operation can invalidate an event cursor (`EVENT_CURSOR_STALE`); the worker stops for review rather than rewriting it.


### Desktop 2 migration

Use the kit built with @chronolog/wasm-os 0.7.0. The Desktop 2.0.0 template and application interface v2 keep the existing window data format. Review `tendril page sync-template <slug> --dry-run` before applying `tendril page sync-template <slug>`. Verify the served UI and pinned window reducer separately. Template sync leaves runtime-managed topics such as `runs` alone. Existing installations with a pre-reconciliation execution program need an administrator to grant a known package again to bind the new program while retaining grants. Recheck the build and descriptor before doing this.

Call `submitStep(session, window, client, args, options)` for normal input. Each writer's browser runs its own step; there is no provider, offer or delegated request. The step program no longer carries a provider epoch or request, so an administrator grants each installed package again after the update. Application code can no longer supply a prediction or choose a separate stale-edit submission method.
