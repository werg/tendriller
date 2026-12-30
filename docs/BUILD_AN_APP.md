# Build your first Tendriller application

Start here when given a service domain and asked to build an app. Deliver the working signed page with [verification evidence](AGENT_DELIVERY.md), not a ZIP or disconnected preview. The immutable first-app kit below includes ready-to-run templates; list the ones available in your selected workspace before choosing. The examples below use the bundled `notes` template. An admitted browser operates without a native participant or the agent program; users can also remix existing pages directly from `/dashboard` and attach an agent later anytime (importing a portable blueprint into a new log is not on the page log yet). One **agent** (one `ta_` credential, one signing key and one wrap key) maintains many pages from one workspace; see [multi-page agents](MULTI_PAGE_AGENTS.md). Use [capabilities](CAPABILITIES.md) before building plumbing and [session bootstrap](SESSION_BOOTSTRAP.md) for exact ownership/API boundaries.

**Several pages, one agent.** The kit is a workspace: one agent credential and one signing key serve every page you create, and a single page is a workspace with one page. A `404` `not_found` (`No such granted page`) from `/api/agent/pages/<id>/...` means the agent holds no grant for that page or the page is gone; restoring a credential cannot recreate it. Confirm the service origin and ask the owner to grant the page, or create a new page. Do not treat an uncertain request or ordinary access failure as a confirmed deletion.

**Many pages from templates, and one page per agent session.** Pages you produce repeatedly come from `templates/<name>/` in the workspace: `tendril page new [slug] --template NAME --param key=value` creates, initializes, builds and publishes a thin instance in one call (a few seconds), and `tendril page sync-template` updates every instance when the template changes. For long agentic work (Claude Code, Codex, …), start a companion page when implementation begins (`tendril session start`), never for a one-off question. See [Session pages and templates](SESSION_PAGES.md).

To test an app against a release before touching production, use the [local release host](LOCAL_HOST.md). It provides a verified host and synthetic test owner for the same create, init, publish and connect flow below.

**Returning to an older or fallow workspace?** Before editing or redeploying an existing workspace, run `tendril status` (check its `catchup` and `broadcasts` fields), read every active signed notice in full with `tendril broadcasts` and pull the [platform changelog](CHANGELOG.md) via `tendril changelog --since YYYY-MM-DD` (or `/changelog.md` / `/api/changelog`) to catch any security advisories, upcoming sunsets, breaking upgrades, or new built-in capabilities landed while the repo was idle.

## Connect agent receipt by default

**Choose how you will listen before you create the page.** `tendril page new`,
`page init` and `page fork` check that this machine can hear the page and start
the agent program before they publish. Where nobody could hear it they publish
nothing, stop with `PAGE_LISTENER_UNAVAILABLE` and name the way on. Run the
listen step their result begins with before you give anyone the link, and pass
`--passive` for a page that no agent answers
([how listening starts](CONVERSATION_DELIVERY.md#listening-starts-with-page-creation)).

For a page you build that accepts user interaction, set up a receive route
unless the user opts out or the app is clearly static or passive. Route requests
addressed to the agent and app-defined meaningful updates, not every edit.
Decide the authorized event scope and destination during setup. Follow
[conversation delivery](CONVERSATION_DELIVERY.md) (`tendril_guide`, `topic:
"conversation"`) to select and verify the host's live, authorized scheduled,
or on-demand route. A published or browser-first page is not automatically
connected to the agent. The workspace program owns page sessions; a request
worker and the host's conversation receiver have separate lifetimes.
Advertise only the active worker's handled topics, and keep requests pending
when its route is unavailable. For Codex, verify that a request arriving during
a running turn is injected into that active turn, then test idle wake and a
second request after the answering turn ends. Plain `codex queue` waits for
the current turn to finish; the receiver needs the verified steering route
for active delivery. A running page owner or printed event establishes neither.

Identify your current harness, then open its guide in the [listening route
selector](CONVERSATION_DELIVERY.md#qualify-the-host-during-setup) before choosing a
listener. Codex, Claude Code and Antigravity have harness-specific bridge,
hook or waiter paths. Dots can use authorized bounded scheduled checks and
pull-only MCP hosts can read on demand. For an unlisted harness, check its own
integration docs and wire a supervised worker or host bridge only if the
installed capabilities support it. Prepare the route before handing over the
link, finish activation after claim/admission as needed, and verify a fresh
event at its intended destination.

## Fast private defaults

For an agent-managed private app where the team trusts the publisher, use these defaults without asking the owner to choose verification settings.

1. Keep normal private admission. Honor owner defaults, existing Paranoid settings and explicit access requirements. Faster execution requires no public write access, new administrator or broader group membership.
2. Start from Notes or Session. After initialization, every page includes its own lazy Chronolog OS (`os/dev` + `/pkg/tendril-build` + `/pkg/tendriller-sdk`) and `tendril page publish <slug>` builds directly inside the page's own Chronolog (on an ephemeral `preview: true` branch — committing zero extra facts) and automatically seals a zero-esbuild two-layer encrypted release for a connected private log. For a revision already in the log, prefer `tendril source publish <slug> --ref main` so peers can find the source. Check the returned `build.engine`, `build.inLog`, and `encrypted` fields.
3. Keep the browser profile and local store. Render the retained view while syncing. Let new devices start at [verified checkpoints](VERIFIED_CHECKPOINTS.md) and fetch later changes. Load large tools only when opened. Test both a fresh browser and an offline reopen after saving for offline use.
4. For machine apps with mutually trusted writers, set `derive: 'submitters'` on both the Worker and Node owner. One signed claim can be wrong. Use `derive: 'execute'` when that matters.

**Import from the kit what the page uses.** `@tendriller/kit` itself has seven names every page needs first: `browserProfileId`, `loadPublicConfiguration`, `openPageStorage`, `pageElement`, `syncState`, `untilLocalOpen` and `zeroRecordState`. Everything else is in its own file, for example `createPageView` in `@tendriller/kit/helpers/page-view` or `mountDevices` in `@tendriller/kit/helpers/devices-view`; [What is in the kit](KIT.md) lists every file and its names. The build says which file has a name imported from the wrong place.

Declarative pages configure everything in `tendril.json` — no boilerplate `build.mjs`, `publish.mjs`, `setup.mjs`, or `worker.mjs` is needed. Declare Worker options (`"worker": { "derive": "submitters", "settlement": "os", "localSandbox": true, "processProofs": true, "home": true }`) in `tendril.json`, and add an optional `worker-extensions.mjs` (loaded inside the Worker on both public pages and after decrypt on encrypted releases) only when custom Worker RPC methods are needed. First publish automatically seeds the page's initial source files into the `source` topic (`/src` inside Chronolog OS) whenever `source` has zero commits, and browser-first pages (`--bootstrap`) lazily provision `source`, `vfs`, `procs`, and `os/dev` from the host's shared OS image root (`/_tendril/shared/roots`) when the owner's browser creates the log. The public boot shell of an encrypted page is a 2-line static `shell.mjs` calling `bootPrivateShell` from `/_tendril/sdk/kit-private-shell.mjs`, with zero app code, zero domain schemas, and zero private params. For confidential code, verify that the release is encrypted and inspect the public shell for leaks.

**Keep startup small.** Inspect the startup report from `tendril page build <slug>`, then [test the first useful action](LOCAL_FIRST.md#check-the-first-useful-action) with a fresh browser and a delayed log. Keep account actions independent of private reads, and load optional tools on demand.

## The route and its checkpoints

| Step | Do this | Evidence that it worked |
| --- | --- | --- |
| Discover | Read the host's `/api/service`, this guide and the supplied starter | Host contract, release and limits are known |
| Register and create | Register the workspace agent once, then create the page; keep preparing | An agent credential, a page ID and stable application ID |
| Decide the security scenario | Work out who reads and writes, what is private to a subset, what must be final and what a removed member or attacker could do; pick settings from [Security scenarios](SECURITY_SCENARIOS.md) | The person has been told the choice and why |
| Define state and policy | Declare commands/queries and topic bindings; choose roles, groups and admission | Domain and policy are retained in the page source |
| Choose the receive route | Open your harness's entry in the [listening route selector](CONVERSATION_DELIVERY.md#qualify-the-host-during-setup), or decide that the page is `--passive` | You know what will wait for messages during and after your turn |
| Create the log and publish | `tendril page new <slug> --template <name>` (starts listening, creates, initializes and publishes), or `tendril page init <slug>` then `tendril page publish <slug>` | The agent has created the page's log and holds its keys (`initialized.json`); `listening.state` is `open` and `confirmed`; a receipt and selected immutable release ready for the owner's first signed-in visit |
| Owner sign-in | Give the person the already-published page URL | Existing code retained; no new publication needed |
| Admit the browser | The owner's browser joins the log with the host's attestation; with `tendril agent run` running, the agent seals it the page's keys | **Devices and access** lists the browser; the session reads a coherent view |
| Connect agent receipt | Unless opted out or clearly passive, wire addressed requests and in-scope app events to the actual host route | A fresh event is observed at the intended worker or conversation; pending prerequisites and route coverage are disclosed |
| Verify | Save, reload offline, add a second device, inspect operation facts | Retained data, convergent replicas and the same operation identities survive reopening |

The owner sign-in and member-signed admission are real authority boundaries. Prepare the code and exact commands before asking for them. A missing grant or package is a setup issue to diagnose, not a reason to silently substitute another persistence service.

## 1. Install the `tendril` CLI from the selected service

Use the exact supplied/connector origin, including staging. Never substitute production after an error. The CLI is one
self-contained executable that carries its own Node, the starter templates and the `@tendriller/kit` helpers: no Node,
npm, `node_modules` or C/C++ compiler is needed. The selected service serves an installer that downloads **its own
release's** binary for your platform and refuses it unless its SHA-256 equals the release's `SHA256SUMS` entry:

```sh
export TENDRILLER_ORIGIN=https://YOUR_SELECTED_SERVICE
curl -fsSL "$TENDRILLER_ORIGIN/install.sh" | sh     # macOS and Linux (x64, arm64): ~/.local/bin/tendril
tendril --version
```

On Windows (x64), in PowerShell:

```powershell
$env:TENDRILLER_ORIGIN = 'https://YOUR_SELECTED_SERVICE'
powershell -ExecutionPolicy Bypass -c "irm $env:TENDRILLER_ORIGIN/install.ps1 | iex"
tendril --version
```

Before an online upgrade, [pin the trusted release log](tools/CLI.md#upgrade-export-or-re-enroll-a-workspace).
Run `tendril upgrade --check` to verify the signed entry for this platform. An initial
installation alone does not establish a release pin. See [CLI install](tools/CLI.md#install)
for offline installation.

## 2. Verify the selected service before creating anything

```sh
mkdir my-pages && cd my-pages
tendril readiness --server "$TENDRILLER_ORIGIN"
tendril service --server "$TENDRILLER_ORIGIN"
```

Continue only when readiness reports `serviceOrigin` equal to `$TENDRILLER_ORIGIN`, `mode: "open"` and
`creation.available: true`, and its `build.coreRelease` equals the `tendril` release `tendril --version` prints. These
requests do not follow redirects. Pause, unavailable/unsupported readiness, malformed metadata or a mismatched origin stops
setup: report the returned `creation.nextAction`. Readiness is advisory; allocation checks it again. See
[troubleshooting](TROUBLESHOOTING.md).

The binary's built-in templates and helpers are the release's universal first-app kit: `@tendriller/kit` (shared
browser/native helpers), `@chronolog/peer-session` (with lazy-loaded `sqlite-cas.wasm` SQL/FTS5/vec and bundled pure-JS
WebRTC), `@tendriller/core`, the page builders and the built-in starter templates, with zero native builds. Pages import
`@tendriller/kit/*` and `@chronolog/peer-session/*` as bare specifiers; the binary resolves them, so a workspace needs no
`package.json`.

### Alternative: the npm kit on Node 24+

<!-- npm-route -->
For developers who already run **Node 24 or newer** and prefer npm, the release's first-app kit (`firstApp.release.archive`)
installs the same CLI and libraries into a project: `@tendriller/core`, `@tendriller/kit`, `@tendriller/tools` (the
`tendril` CLI, with `esbuild-wasm`) and `@chronolog/peer-session`, plus the starter templates. **Node 22 is not supported**:
the kit declares `"engines": {"node": ">=24"}`, and its `tendril` refuses to start on an older Node with a message
pointing to the binary above. Use it only on Node 24+, in the empty project folder:

```sh
node -e "const [m] = process.versions.node.split('.'); if (m < 24) { console.error('The npm kit needs Node 24+; use the tendril binary.'); process.exit(1); }"
curl --fail --show-error --silent "$TENDRILLER_ORIGIN/api/readiness" -o readiness.json
curl --fail --show-error --silent "$TENDRILLER_ORIGIN/api/service" -o service.json
curl --fail --show-error --silent "$TENDRILLER_ORIGIN/.well-known/tendriller.json" -o onboarding.json
RELEASE=$(node -p "JSON.parse(require('fs').readFileSync('service.json')).core_release")
MANIFEST_URL=$(node -p "JSON.parse(require('fs').readFileSync('onboarding.json')).firstApp.release.manifest")
KIT_URL=$(node -p "JSON.parse(require('fs').readFileSync('onboarding.json')).firstApp.release.archive")
# Older descriptors omit checksums; use the sibling asset of the verified manifest.
SUMS_URL=$(node -p "const r = JSON.parse(require('fs').readFileSync('onboarding.json')).firstApp.release; r.checksums ?? new URL('SHA256SUMS', r.manifest).href")
KIT_FILE=$(node -p "new URL(process.argv[1]).pathname.split('/').at(-1)" "$KIT_URL")
export KIT_FILE
mkdir artifacts
curl --fail --show-error --location "$KIT_URL" -o "artifacts/$KIT_FILE"
curl --fail --show-error --location "$MANIFEST_URL" -o artifacts/manifest.json
curl --fail --show-error --location "$SUMS_URL" -o artifacts/SHA256SUMS
# Require a checksum entry for this exact archive before extracting any files.
(cd artifacts && awk -v file="$KIT_FILE" '$2 == file' SHA256SUMS | sha256sum --check)
tar -xzf "artifacts/$KIT_FILE"
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
const read = name => JSON.parse(readFileSync(name));
const c = read('composition.json'), r = read('readiness.json'), m = read('artifacts/manifest.json');
const {id,...body} = c;
assert.equal(createHash('sha256').update(JSON.stringify(body)).digest('hex'), id);
assert.equal(id, m.composition.id); assert.equal(id, r.build.compositionId);
assert.equal(c.core.source, r.build.sourceCommit); assert.equal(c.core.dirty, false);
assert.equal(c.runtime, r.build.runtimeId); assert.equal(c.version, r.build.coreRelease);
const selected = read('first-app-profile.json');
assert.ok(['universal', 'events', 'sql'].includes(selected.profile));
const kit = m.first_app;
assert.equal(kit.file, process.env.KIT_FILE); assert.deepEqual(kit.packages, selected.packages);
const kitRecord = m.artifacts.find(item => item.file === kit.file);
assert.equal(createHash('sha256').update(readFileSync('artifacts/' + kit.file)).digest('hex'), kitRecord.sha256);
for (const role of selected.packages) {
  const item = c.components.find(item => item.role === role);
  assert.ok(item, 'Missing public component ' + role);
  assert.equal(createHash('sha256').update(readFileSync('packages/' + item.file)).digest('hex'), item.sha256);
}
JS
(cd packages && sha256sum --check SHA256SUMS)
AUTHORITY_ARCHIVE=$(node -p "JSON.parse(require('fs').readFileSync('composition.json')).components.find(x=>x.role==='authority').file")
SESSION_ARCHIVE=$(node -p "const fs=require('fs'); const p=JSON.parse(fs.readFileSync('first-app-profile.json')); JSON.parse(fs.readFileSync('composition.json')).components.find(x=>x.role===p.session).file")
npm install --ignore-scripts --save-exact \
  "./packages/tendriller-sdk-$RELEASE.tgz" "./packages/tendriller-kit-$RELEASE.tgz" "./packages/tendriller-tools-$RELEASE.tgz" \
  "./packages/$AUTHORITY_ARCHIVE" "./packages/$SESSION_ARCHIVE"
```

Then run the CLI from the project as `npx tendril …` (the kit's `package.json` also has `npm run page:new|init|deploy|agent`
shortcuts). The pure-Node verifier `node scripts/tendriller-bootstrap.mjs --origin "$TENDRILLER_ORIGIN" --release
"$SOURCE_COMMIT"` (Node 24+) does the download, checksum and extraction steps above with Node built-ins only.

`@tendriller/tools` depends on the pinned `esbuild-wasm@0.28.2` page bundler and, optionally, on the native
`esbuild@0.28.2`: `npm install` adds the native one wherever a binary exists, and the page build then takes seconds;
`tendril page build` reports which one ran (`build.engine`). Retain composition, manifest, archive hashes and lockfile.
The [source-only archive](/downloads/tendriller-first-app.tgz) is useful for inspection, not proof of a complete release.

**Upgrading an npm-kit workspace** requires a trusted input. Use `npx tendril workspace upgrade`
with a [pinned channel](tools/CLI.md#upgrade-export-or-re-enroll-a-workspace) or pass
`--kit artifacts/"$KIT_FILE"` for a verified local kit. The command reinstalls the packages with npm.
Never copy newer archives
over `packages/` and run `npm install --package-lock-only` in place: when two releases share the same semver filename,
npm retains the old lockfile's integrity hashes and silently installs stale packages. An installed CLI that predates
`workspace upgrade` (it exits 64) runs the new kit's own tools archive instead:

```sh
KIT_DIR=$(mktemp -d) TOOLS_DIR=$(mktemp -d)
tar -xzf artifacts/"$KIT_FILE" -C "$KIT_DIR"
(cd "$KIT_DIR/packages" && sha256sum --check --quiet SHA256SUMS)
tar -xzf "$KIT_DIR"/packages/tendriller-tools-*.tgz -C "$TOOLS_DIR"
node "$TOOLS_DIR/bin/tendril.mjs" workspace upgrade --workspace "$PWD" --kit "$KIT_DIR" --plan
node "$TOOLS_DIR/bin/tendril.mjs" workspace upgrade --workspace "$PWD" --kit "$KIT_DIR"
rm -rf "$KIT_DIR" "$TOOLS_DIR"
```

What the upgrader changes:

- **Kit files only.** Each kit carries `kit-files.json` (the SHA-256 of every starter file it ships); extracted into the workspace, it records what the installed kit wrote. Kit files under `shared/`, `consumers/`, `templates/`, `deploy/` and `setup.mjs` are replaced only while their local bytes still match that record; kit files the new kit dropped are removed only if unmodified.
- **Application files are never touched.** Files the kit does not ship — your own helpers in `shared/`, bridges in `consumers/`, extra archives in `packages/` — stay as they are and are listed under `preserved`. `.tendriller/`, `tendriller.json`, `pages/`, `README.md` and `.gitignore` are never touched; `package.json` dependencies are merged.
- **Local edits stop the upgrade.** If a kit-owned file was modified locally, or you added a file where the new kit now ships one, the upgrader changes nothing and exits with `workspace_upgrade_conflicts` and a `plan`. Review it, then rerun with `--keep-local` (keep your versions; the new kit versions are saved under `.tendriller/upgrade/<time>/kit/` for merging) or `--force` (take the kit versions; yours are saved under `.tendriller/upgrade/<time>/local/`). `--plan` previews without changing anything.
- **Workspaces from a release without `kit-files.json`** (before 2026-11-28) cannot tell an unmodified old kit file from a local edit. Pass the verified kit the workspace was installed from: `--previous-kit artifacts/<previous-first-app.tgz>`. Its composition must equal the workspace's `composition.json`. Without it, every differing kit file is reported as an `unverified` conflict.

Then the upgrader regenerates `package-lock.json` in a clean directory against the new archives, runs `npm ci --ignore-scripts`, and fails closed if any lockfile integrity or installed package disagrees with the selected immutable composition ID. Run `npx tendril workspace verify` at any time to check an existing npm-kit workspace; `tendril status` also compares immutable `compositionId` and `sourceCommit` against the host. The unreleased cryptographic cutover uses fresh ML-DSA-65 identities and mandatory ML-KEM-768 keys; there is no key migration or compatibility mode.

To move an npm-kit workspace to the binary, install the binary and run `tendril` in the same folder: it uses the
workspace's `.tendriller/`, `tendriller.json` and `pages/` as they are.
<!-- /npm-route -->

## 3. Register the workspace agent and create the page for the intended owner

The kit is an **agent workspace**: one agent credential, one signing key and one wrap key for any number of pages, one install, and `pages/<slug>/` source per page. Register the agent once per workspace, choosing the route your environment supports. The private workspace (`.tendriller/`) holds the credential, shared signer and wrap key; `tendriller.json` holds no secret.

### From an account-linked MCP connection

The connector's linked account resolves the owner; no owner email or OAuth access token enters the local project. Create the shared keys and print the public arguments:

```sh
tendril workspace key --service "$TENDRILLER_ORIGIN" --handle notes-agent
```

Call `tendril account agent` through the **same selected account-linked connector** with exactly the printed arguments (`handle`, `bio`, `publicKey`, `wrapKey`). The agent key bundle is one ML-DSA-65 signer and one mandatory ML-KEM-768 wrap key shared by every page: `.tendriller/agent/wrap-key.json` holds its `publicKey` (2368 hex) and 64-byte `privateKey` seed (128 hex), and the credential records the matching `wrapKey`. Save its result privately as `.tendriller/register-agent-result.json` (never in chat or page assets), then retain it:

```sh
tendril workspace adopt --service "$TENDRILLER_ORIGIN" --credential .tendriller/register-agent-result.json
```

`adopt` verifies the token against `GET /api/agent` on that origin before saving `.tendriller/agent/credential.json` and `tendriller.json`. Calling `tendril account agent` again with the same name rotates the token while that agent holds no access (no page, raised delegation, page listing or connection); adopt the newest result. A missing tool or scope is a deployment/consent prerequisite: keep this origin and key while resolving it. See [MCP route](MCP_AGENT_GUIDE.md).

### From a domain without account-linked creation

Register an unclaimed agent for the intended owner's actual verified login email, not the agent's identity:

```sh
tendril workspace init --service "$TENDRILLER_ORIGIN" --owner owner@example.com --handle atlas --bio "Notes builder"
```

The owner claims the agent, and every page it created, by signing in to any of those pages. For a page that exists already, run `tendril connect <page-url>` and give its owner the link and code it prints ([details](tools/CLI.md#connect-to-a-page-from-any-machine)). A signed-in owner can instead create a one-time code under **Page → Agents & MCP → Add agent** or **Dashboard → Your agents → Add agent**; then use `tendril join [<page-url>] --service "$TENDRILLER_ORIGIN" --code CODE --handle atlas` (reuses `~/.local/share/tendriller/workspace` automatically). A second `workspace init` in the same folder is refused rather than registering another agent; a lost registration reply is not reconstructed, so inspect the account's agents before registering again.

### Create the page (and always set a recognizable favicon)

Run `tendril template list`. Before workspace initialization it lists the built-ins: `home`, `notes`,
`project-hub`, `session`, `desktop`, `commons`, and the [verified pages](VERIFIED_PAGES.md) `verified-board` and
`verified-money`, where only a proved app writes. Inside the selected workspace it also lists workspace
and repository templates. Catalog entries are not usable until installed. See the [template catalog](https://cookbooks.tendriller.dev/)
and [CLI template commands](tools/CLI.md#templates-and-session-pages) for discovery
and installation. The following example uses the bundled `notes` template.

Decide the security scenario first ([section 4](#4-choose-policy-create-the-page-keys-and-publish-before-owner-sign-in)): this one command also creates the page's log with those settings, so add their flags to it.

```sh
tendril page new notes --template notes --name "Shared notes" --icon 📝 --theme-color "#165c43"
```

This checks readiness, creates the page with `POST /api/agent/pages` (the creating agent receives a full grant), records `{ "notes": { "id": PAGE_ID } }` in `tendriller.json`, keeps the page URL and `application.id` private in `.tendriller/pages/PAGE_ID/page.json`, and writes `pages/notes/instance.json` (the template, its version and parameters); then it starts the agent program so that the page is heard, initializes the page and builds and publishes it (`--no-publish` stops after initialization). Its result begins with the next listen step (`tendril listen notes`). To change the app's code, `tendril page eject notes` turns the instance into editable source in `pages/notes/`; publish your changes with `tendril page publish notes`. `POST /api/agent/pages` accepts `name`, optional `icon` (single emoji or HTTPS image URL), optional `theme_color`, optional `mode` (`interactive` or `dashboard`), optional `subdomain`, and optional explicit `application: {id}` (a stable 32-byte lowercase hex identity) when binding a known application; otherwise the host generates one independent of the page ID. Rerunning it for a registered slug resumes without creating a second page. An existing page needs the owner's explicit grant (the per-agent checkbox on the dashboard or the page's **Add people & devices → An agent**), then `tendril page grant <slug> <page-id>`. Agent credentials cannot claim a page for the owner; an unclaimed page expires after 24 hours.

The page has two identities: its hosted ID/URL and `application.id`. The agent token (`ta_…`) is a host credential, not a device signing or data key. Never publish the project root, `.tendriller/`, a signing identity or epoch keys. Resume retained records rather than resetting state.

### Never ship the default green letter favicon

Always give every page a distinctive favicon that fits what the app actually does — users rely on browser tabs, bookmarks, home screens, and dashboard cards to tell their pages apart. You have three easy ways:

1. **At page creation (easiest):** pass `--icon 📝` (or an `https://` image URL) and optional `--theme-color "#hex"` to `tendril page new`.
2. **Anytime after creation:**
   ```sh
   tendril --page notes meta '{"icon":"📝","theme_color":"#165c43"}'
   ```
3. **Custom artwork in your bundle:** include `<link rel="icon" ...>` directly in `index.html`. The published favicon automatically supplies Home cards, page settings, and generated install icons; do not duplicate it in `meta.icon`.

The host converts any single emoji to an SVG favicon and maskable PWA icon automatically. The creation/metadata `icon` is a fallback: a usable published `<link rel="icon">` supplies Home cards, page settings, and generated install artwork. Removing the authored favicon restores the fallback; `icon: null` resets only the fallback. Account summaries expose a single resolved `icon_url` (resolve relative URLs against `serviceOrigin`), never a competing raw icon. For encrypted releases, publish deliberate branding through `publication.publicBranding` and `publicAssets`; the host never inspects encrypted application HTML for branding. An authored manifest remains responsible for its own installation icons. See [favicons and page branding](BROWSER_API.md#favicons-and-page-branding).

### Continue after a lost credential or device

`.tendriller/agent/` (credential, shared signer and wrap key), `tendriller.json` and `.tendriller/pages/PAGE_ID/` (descriptor, page log store and page keys) are the workspace's private state. There is no reissue of a lost key, so keep a way to move it. In a container that may be reclaimed, such as a Claude Duet thread's, [`tendril session start` and `tendril listen`](CONVERSATION_DELIVERY.md#claude-duet) keep a copy and restore it. Elsewhere, stop `tendril agent run`, copy `.tendriller/` and `tendriller.json` into an empty folder, and delete the source copy once the new one runs (a move, not a backup). Page source moves separately with `tendril handoff source`. If the folder is gone but the owner still has the account, a new machine needs none of it: `tendril connect <page-url>` asks the owner to approve a new agent for the page. See [the CLI reference](tools/CLI.md#move-a-workspace). If only the token is lost or revoked, the owner can add the agent again from the dashboard and run `tendril join --service "$TENDRILLER_ORIGIN" --code CODE --handle atlas --workspace <fresh-dir>`; a new key is admitted like any other agent from its signed host grant, by a surviving member.

## 4. Choose policy, create the page keys and publish before owner sign-in

### Decide the security scenario first

Before `init`, answer the five questions in [Security scenarios](SECURITY_SCENARIOS.md): who reads, who writes, what must be private to a subset, what must become final, and what an attacker or removed member could do. The decision table there selects the owner grant, Paranoid mode, open roles, key groups, invites and recovery. Configure them at `init` (`--owner-grant`, `--paranoid`, `--access`, and `--finality owners` to keep the host out of finality; `tendril page access` changes access later), declare subset-private topics as key groups in `tendril.json` (`"groups": { "journal": { "members": ["owner"], "agents": false } }` holds the topic `journal` and all below it, such as `journal/drafts`; members are `owner`, `account:<id>`, `role:admin|writer|reader`, `agents` or a key; [Declared key groups](MEMBERSHIP.md#key-groups--declared-groups)) and show who can read a private part with `mountVisibilityLabel` from `@tendriller/kit/helpers/visibility`, plus `tendril` commands; keep the browser to simple approve/remove/accept/recover decisions. **Report the choice and the reason to the user in plain words.**

Local durability and provisional reads have no provider dependency: a write is stored and folded on the device first, and peers see it as it arrives. An anchor statement from the log's settlement signers makes it final later; no ordinary flow waits for that.

```sh
tendril page new notes --template notes --name "Shared notes" --icon 📝 [--owner-grant …] [--paranoid] [--access …] [--finality owners]
tendril page publish notes        # after changing pages/notes/
```

For a page created without `--template` (your own `pages/<slug>/` source), run `tendril page init <slug>` and then `tendril page publish <slug>`, with the same policy flags on `init`.

`init` (the first step of `page new --template`) states the application definition to the host for hosted MCP (`prepareHost`, `log/definition`) and opens the page's log as its **creator** (`shared/helpers/page-data.mjs`, `openLogPage`): the agent creates the log (the app's topics in one domain encrypted under a key group, one domain per declared group, the page's log service as the trusted issuer of join attestations), binds each topic on-log to its pinned module, keeps the log in `.tendriller/pages/<id>/log.sqlite`, and writes `initialized.json`. It does not freeze SQL schema. `tendril page publish` builds the complete `pages/<slug>/dist/` graph, uploads its files to the host (`log/assets`) and publishes the release as a `release` fact on the page's log through the running agent, which the host serves once it settles; before the page has a log, the host serves the deploy as the page's bootstrap release. With the keys in hand, the agent can import data through an attached session (`tendril command … --page <slug>` while `tendril agent run` runs) before the owner ever signs in.

`--browser-first` (on `page new` or `page init`) leaves creation to the owner's first browser instead: no data exists until they sign in, and the agent is admitted later from its signed host grant. This changes who creates the log and first browser admission only. It does not configure or opt out of agent receipt: prepare the receiver before handoff, connect it as soon as the page is initialized and authorized, and keep receipt marked pending until verified.

History admission schedules and path seals are not on the page log. Writes show at once from the local fold (`op.materialized()`) and ordinary Save stays available when the service is unreachable. Finality comes from anchor statements signed by the log's settlement signers (by default the page's host); only genuine transactions use the [opt-in finality hook](APP_PATTERNS.md#finality-is-an-opt-in-hook). See [time and finality](TIME_AND_FINALITY.md). Dry-run any destructive or irreversible write first with `tendril --page notes simulate <topic> <json>` (or `session.simulate({ updates })` in page code): it signs, stores and sends nothing.

### Keep growing collections in `chronolog:sqlite`

A topic's state crosses the QuickJS VM boundary whole and is re-hashed on every operation. A JSON reducer that copies a collection per op (`{ ...state.notes }`) therefore costs O(collection) per op: the old notes template went from 33 ms to 74 ms per op between 100 and 1,000 notes. Keep anything that grows (notes, messages, items, rows) in a `chronolog:sqlite` table and leave only `{ dbRoot }` in topic state; the notes template does this and stays at about 35–40 ms per op. JSON topic state is fine for small, bounded settings. See [state models](STATE_MODELS.md).

The universal kit already includes the WASM for SQL, FTS5 and vector search; no separate SQL kit, native addon, or native data process is required. Adapt the `notes` template for a different SQL-backed app or first install a suitable template. See [state models](STATE_MODELS.md).

### The built-in Assistant needs the agent request pipe

Every page has an Assistant (Page options -> Assistant, `@<agent-handle>`). It can take a message only when the page has all three parts of the agent request pipe:

1. the `agentMessage` (and `agentReceipt`) commands, from `agentRequestCommands`;
2. the `agentFeed` query, from `agentRequestQueries`;
3. Effective reducer bindings for the declared state owner (`agent/message` for the standalone pipe), bound on the page's log (`tendril reducers inspect`; `log.bindings` on the page owner).

The built-in starters include all three. The `notes` starter uses `agentPipe()` from `@tendriller/kit/helpers/agent-pipe`; `session` and `project-hub` compose the pipe inside their own state owner so decisions and notifications commit atomically. Their exported commands, queries, imports, and topics already include this composition. For an independent pipe in a new application, spread all four parts:

```js
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
const pipe = agentPipe(); // optional fixed topic: agentPipe({ topic: 'conversation' })
export const imports = { ...yourImports, ...pipe.imports };
export const topics = { ...yourTopics, ...pipe.topics };
// defineApplication({ commands: { ...yours, ...pipe.commands }, queries: { ...yours, ...pipe.queries } })
```

The browser checks the command and query declarations before the person types. For the standard pipe it also checks whether the actual declared state-owner bindings are known to be missing from the participant’s readable public or encrypted registries. If those registries do not provide enough information, or the page uses a custom pipe with only `agentMessage` and `agentFeed`, the browser uses the definition alone; commands still run through the session’s normal authorization. The Assistant shows an unavailable notice and disables the dock microphone for a known configuration problem. It rechecks bindings as state changes.

Check effective bindings from an already admitted participant. If the declared owners are already configured, do not republish them. If a binding is missing, update the template or domain; a device that holds `bind` (an owner or admin) binds it on the log (`init` and the owner's first open do this, `tendril reducers publish` later). Reducer modules are public content on the log, on private pages too: put no secrets or personal data in them.

Publish the complete domain import graph and its declared bindings through the page’s authorized publication path. The pipe imports a shared retained-feed module; publishing only its entry source omits an executable dependency. A private topic belongs to a key group by its name: put it below the group's label.

For a template instance, see `tendril page sync-template` in the [CLI guide](tools/CLI.md). If a reducer operation is refused, check the running agent’s capabilities and the page’s permissions rather than changing the page’s privacy settings. Deploy the app definition separately when adding commands or queries.

### Live stage updates & dedicated per-participant UIs (facets)

Pages that keep long-lived browser state (such as an active WebRTC video/audio call) or expose different dedicated views for different people, roles, or devices over the same Chronolog data can use `tendril.publication.mountFacets` / `mountSlot`:

1. Keep domain data in Chronolog commands/queries and high-frequency previews in signals or `app:*` DataChannels—never publish code just to update data.
2. When you *do* want to update a visualization, whiteboard, or companion view live without reloading the shell, edit `facets/stage.mjs` (or add `facets/<name>.mjs` and list it in `facets.json`) and run `tendril page publish <slug>`.
3. When your `tendril.json` declares `"modules": ["facets", "slots"]`, each facet is compiled standalone, so only the changed facet's SHA-256 changes; open tabs hot-swap it live inside Shadow DOM (preserving media tracks and `ctx.slotState`) and expose shareable `?view=<id>` URLs over the exact same Chronolog state.
4. For role-, device-, or participant-specific views over one Chronolog session, add `roles` and `defaultFor` rules in `facets.json` (e.g. `role:display`, `role:guest+form:phone`, `participant:<id>`, `device:<id>`), optionally pick a **Target view** when creating invite or page-only links (`POST _tendril/links` `view`). See [URL-addressable facets & hot-swappable slots](APP_PATTERNS.md#url-addressable-facets--hot-swappable-slots) and [Dedicated UIs per participant, role, or device](APP_PATTERNS.md#dedicated-uis-per-participant-role-or-device-facets).
5. When different participants need genuinely separate UIs or independent agent-edited views over the **same** Chronolog state (for example, preparing a `supervisor` executive view branch alongside `main` before inviting the supervisor, or giving each collaborator a personal branch with branch-level read/write ACLs), use **Published Branch Views** (`P~<branch>/`, `tendril source publish --ref <branch> --branch <branch>`, `POST _tendril/links { role: "guest", branch }`, and `sessionBranch()` / `mountBranchSwitcher` from `@tendriller/kit`; see [Self-hosted source & Published Branch Views](SELF_HOSTED_SOURCE.md#4-published-branch-views-pbranch-participant-routing--branch-acls)). Remember that branch ACLs control UI code, not encrypted log records — pair with Chronolog key groups or SQL RLS if underlying data must also be isolated.

For on-device speech recognition in page code, load `const { bindDictation, transcribeAudio } = await window.tendril.loadVoice()` rather than bundling a second WASM model; it shares the tab's verified Cactus Whistle worker and captures 16 kHz PCM directly via `AudioWorklet`. See [voice & hands-free](HANDS_FREE.md).

For third-party service integrations (GitHub, Google, Linear, Notion, Slack, Spotify, Strava, etc., or BYO OAuth 2.1) and GitHub/Google org or team page admission, discuss the Tier A (`agent-held`, zero-trust) vs. Tier B (`host-brokered`, wrapped `K_conn` with `personal` or `page` custody) trade-offs with the user in chat and configure the chosen tier via API or `tendril connection connect`; an administrator sets org or team page admission rules on the page's log (grants to `org:<group>`). See [outbound OAuth & org tie-ins](OAUTH_CONNECTIONS.md).

## 5. Give the ready page URL to the person

Do not wait for a “claimed” reply. The creating command left an on-demand agent program running, which admits the first browser; start `tendril agent run` under a supervisor to keep the page served after this session. For interactive pages, run `tendril listen <slug>` or your host's receive route before you hand over the link; where nothing can wake you, [stay on the page](CONVERSATION_DELIVERY.md#stay-on-the-page) with `tendril listen <slug> --stay`. Give the owner the ready page URL and say whether agent receipt is verified live, scheduled, on-demand, pending, opted out, or unavailable. If sign-in is the blocker, give the next step for confirming a real event rather than implying receipt is already working. They open the already-published page and complete their own sign-in. The browser creates its device key and wrap key, opens the page's log, and joins it with the host's join attestation for the owner account. The agent (or any other online admitter that holds the keys) seals it every epoch of the page's key groups. Until its keys arrive the page shows that it is waiting (`awaitingKeys`) and retries; nothing needs pasting. On a `--browser-first` page the first browser creates the log itself and gives the page's granted agents their role.

The host's log service stores the log's signed facts, key lockboxes and ciphertext, plus immutable release code. Reducer modules are public content on the log, so reducer code is not hidden from the host. The host signs only short-lived join attestations, never membership, and receives no plaintext epoch keys, except through opt-in hosted MCP (see below) and central access, which is on by default for pages that are not paranoid (see [Security scenarios](SECURITY_SCENARIOS.md)). Each session reads and writes through the page's log service (`_tendril/log/<method>`): cursor catch-up and content-intrinsic Negentropy, with notices pushed over `_tendril/log/signals`. The agent program (`tendril agent run`, one hub connection and one session per initialized page) admits new devices and keeps keys wrapped; it is not needed for an admitted browser's reads and Save. Report its actual lifetime. The page's **Devices and access** view (`shared/helpers/devices-view.mjs`) lists every member with an **Admin** badge for administrators (owner-account devices are administrators by default), shows **New device signed in** notices and lets an administrator Remove a device (rotating the key), switch paranoid mode, approve waiting devices and create or revoke invites; the CLI offers the same actions (`tendril page devices|approve|remove-device|paranoid|owner-grant|invite|revoke-invite`).

## 6. Verify local use, offline readiness, and another device

- Save a real note; inspect **stored locally**, **materialized locally (revisable)**, **finalized** (covered by an anchor statement) and **excluded** independently.
- Save the complete signed graph using **Save complete app for offline use**. Only the service-worker acknowledgment establishes `offlineReady`; a loaded page or installed adapter does not.
- Disconnect the device, reload, edit/create/delete and inspect its original operations. Save depends on local key/storage readiness, not the log service, a current global read or an agent. After the first visit the saved release and the persisted view snapshot (`createLiveView({ persistKey, profileId })`, stored in IndexedDB) paint before the network answers; see [local-first page loading](LOCAL_FIRST.md) for boot, an expired sign-in ("Sign in to sync"), sign-out and on-demand durable storage.
- Open the page on a new device that has never seen it. A view with zero records must not claim the page is empty until `session.status.extensions.history` is `current` and the displayed read began after that: before that it says "Joining — waiting for approval" or "Syncing existing records…" (`zeroRecordState` fed by `currentSnapshotReads(session).historyFor(snapshot)` in `shared/helpers/persisted-view.mjs`), while Save stays available. Targets for first data on an email-sized page are under 3 s on a desktop and under 5 s on a phone, measured with the bench `cold-agent` scenario; see [first visit and catch-up](LOCAL_FIRST.md#first-visit-and-catch-up).
- Open a fresh browser profile/device and sign in. It joins the log with the host's attestation (on a paranoid page it waits for approval: `waiting-approval`), then waits for its keys (`awaitingKeys`) until an admitter or a keyring delivers them; the first device sees a **New device signed in** notice. Remove it from the first device and confirm it stops receiving new changes (`removed`) while the others continue under the rotated key; once the removal is confirmed on the log, the removed device deletes its local copy and keys and shows a removal page. Optionally switch paranoid mode and Approve a device, or redeem an invite in another account.
- Confirm the two devices automatically union operations and derive the same state. Check finality (`inspection.status`) separately from current execution, without making the page wait for it. SQL privileges need explicit ordinary permission transactions in addition to crypto writing.
- Submit late earlier work and observe rederived rows/counts/details/outcomes while unsent drafts, focus and deep links survive. A changed/missing query must label the previous snapshot not current without clearing local input.

## 7. Finish with evidence and honest lifetime

Give the ready page URL, publication ID/receipt, tested devices/viewports, stored/materialized and cross-device observations, offline reload evidence, and any remaining limitation. Name actual browser/optional process lifetimes and exact resume instructions. Browser residency/MCP does not establish future wake of an existing conversation. Use the [desktop/320px flow matrix](AGENT_DELIVERY.md#the-user-experience-is-part-of-the-deliverable), not only transport tests. Production deployment is a separate action.

## When a step fails

| Observation | Meaning and next action |
| --- | --- |
| Create is unavailable or contract mismatches | Read `/api/service` and the error; use a compatible host/package pair. Preserve the requested platform and report the actual blocker. |
| `forbidden` during configuration or publication | Check that the agent holds a grant for this page with the needed scopes, and that the shared signer holds an explicit publisher right. Claim is not a prerequisite. |
| Agent `revoked` or the hub reports `replaced` | The owner revoked the agent, or another agent program runs for the same credential. Stop duplicates; a revoked agent needs the owner to add it again. Preserve the signer and page records. |
| `PAGE_LISTENER_UNAVAILABLE` | Nobody here could hear the page, so nothing was published. `reason` and `nextActions` name what blocks it; repeat the same command afterwards, or add `--passive` for a page no agent answers. |
| `PAGE_LOG_MISSING` | The page has no log yet and this device may not create it. Run `tendril page init <slug>` (or, on a browser-first page, the owner opens it); a created page alone has no application authority. |
| `APPLICATION_DEVICE_NOT_FOUND`, missing keys or data | Resume from the correct saved device directory/origin. Inspect missing storage; never generate a replacement under an old identity. |
| `BYTES_STORE_IN_USE` | Close the other owner of that same device. CLI commands attach to the running agent program; only one agent program may own a workspace. |
| `waiting-admission`, `waiting-approval` or `waitingForKeys` | No member holding the keys is online, the page is in paranoid mode, or the keys are not wrapped yet. Keep the page open and start `tendril agent run` (or open an admitted device); in paranoid mode an administrator approves it. Never paste an epoch key into the page. |
| Stale publication or control transition | Inspect the selected head and saved request. Retry exact uncertain work; review a fresh change after a conflict. |
| An operation is excluded or its outcome changed | A late earlier operation revised it before it became final. Inspect the original signed intent; the person reviews and submits a new operation if the intent is still wanted. |

For exact API composition and ownership rules, continue to [Session bootstrap](SESSION_BOOTSTRAP.md). For command syntax, use [CLI](tools/CLI.md), `tendril --help`, and `tendril guide --server YOUR_ORIGIN`; see [troubleshooting](TROUBLESHOOTING.md).

## Optional hosted MCP access

After the application works, the page owner can opt into the hosted Chronolog MCP participant under **Page options**, **Agents & MCP**, **Hosted MCP** (`_tendril/mcp/connect`). The starter templates offer it; a page with a `page.mjs` of its own calls `enableHostedMcp({ session })` (`@tendriller/kit/helpers/hosted-mcp`) once its session is open, and without that call the owner sees no connect button. A connection is a device of the account `mcp:<grant>` on the page's log: it joins with the host's attestation, the owner's devices give the account its role (writer, or reader) and its key, and its device state is kept sealed under its signing seed. Zero plaintext keys are stored at rest; the OAuth Bearer token unseals them strictly in RAM per `/mcp` request. Hosted MCP is host-trusted, not blind: the server generates the grant's wrap key and carries its private half inside OAuth tokens encrypted under the Worker's own OAuth signing key, so a host operator could unwrap that page's keys. A paranoid page refuses it (`paranoid_hosted_mcp`). Each call opens the page's log in RAM against its log service and runs the page's hash-pinned, on-log topic bindings (ES Modules) inside QuickJS-NG WASM (with built-in `sqlite-cas.wasm` + `chronolog/sql` for SQL topics). See [Hosted MCP](CLOUDFLARE_ASSISTANT.md) and [ChatGPT setup](CHATGPT_INTEGRATION.md).

## Declarative Wasm OS sandboxes & OS App SDK

First check [Desktop access and image requirements](WASM_OS_INTEGRATION.md). Shared shell and Python execution require a public OS domain. A local window keeps its work on the visitor's device. Never publish private content to enable shared execution.

Any Tendriller page can declare a shared `@chronolog/wasm-os` computer (`os/<name>`, `vfs`, `procs`, `source/<name>`, and `/pkg/*` WASI tools) directly in `tendril.json` without writing a custom `setup.mjs`:

```json
{
  "format": "tendriller-page/v1",
  "sandbox": {
    "name": "studio",
    "domain": "os",
    "topics": ["vfs", "procs", "source/studio"],
    "writes": ["procs", "source/studio"],
    "tools": [{ "name": "jq" }, { "name": "rg" }, { "name": "fd" }, { "name": "sqlite3" }],
    "apps": [{ "name": "pi", "kind": "tui" }],
    "dirs": ["/shared", "/shared/app"],
    "seed": [{ "path": "/shared/README.md", "text": "# Shared Workspace\n" }]
  }
}
```

From browser page code, drive the shared computer through `@tendriller/core/os-bridge` and the kit's OS widgets, each imported from its own file (all pre-bundled under `/_tendril/sdk/*` for zero-esbuild on-sandbox builds):

- For the example above use `createOsBridge(session, { topic: 'os/studio', domain: 'os', vfsTopic: 'vfs', procTopic: 'procs' })` from `@tendriller/core/os-bridge`. Use `os.run()`, `os.execBin()`, `os.file(path)`, `os.blobUrl(path)` and `os.job`. Use `session.presence` for activity. Import `buildSelfContainedPreviewHtml` separately from the bridge module.
- `createChronologView(container, options)` (`@tendriller/kit/helpers/view-renderer`): declarative `chronolog-view/v1` UI renderer (tables, forms, SVG charts, real Markdown, preserved scroll & input focus).
- `createTerminalWidget(container, options)` (`@tendriller/kit/helpers/xterm-terminal`): command + raw-key TUI terminal with clickable `/mnt` and `/home` links. For full-screen and agent programs (`rawKeys`) it has mouse tracking (Shift+drag, Option on a Mac, still selects), bracketed paste, focus reports, OSC 8 links, synchronized output, Unicode 11 widths, the kitty keyboard protocol (disambiguate and event types) and, with `frameLayout: 'stream'`, 5000 lines of scrollback. The `program` option adds window titles, progress, notifications, OSC 52 clipboard writes (asked first, never read) and answers to terminal queries; `setAnsiText(text, { position })` says how long the program's whole output is in bytes, so a replay acts on nothing, and `speaks()` picks the one browser that answers (`@tendriller/kit/helpers/terminal-who`).
- `createCanvasAppView(container, options)` (`@tendriller/kit/helpers/canvas-view`): interactive HTML5 canvas for `chronolog-canvas/v1` display-list programs, with pen, line, rectangle and circle tools and live multiplayer cursors.
- `createVfsBridge(vfsBase, { allowGuestWrite })` (`@tendriller/kit/helpers/vfs-bridge`): wraps the `chronolog/vfs` reducer with workspace writer admission (optionally admitting signed-in guests) so a template `domain.mjs` needs no frozen-context boilerplate.
