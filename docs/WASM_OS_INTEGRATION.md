# Wasm OS, Chronolog Desktop & Interactive Apps

Every Tendril includes a full-featured, lazy-loaded **Chronolog OS** Unix sandbox (`os/dev`, `source`, `vfs`, `procs`, `/src`, `/db`, `/www`, `/sys`) on its unified `app` domain by default — provisioned both on CLI creation/publish (with `/src` auto-seeded from the page's source files on first publish) and on browser-first log creation via `/_tendril/shared/roots` (`provisionBrowserOsFromHost`, zero OS bytes uploaded). Opt out with `"sandbox": false` in `tendril.json` (e.g. Home). Nothing downloads or compiles on cold page open until a command actually runs.

Chronolog OS runs Wasm in a browser Worker or Node participant on **both public and private/encrypted pages**. On a **private page**, shell runs, Python, `/src` Git reads/writes (epoch-pinned convergent sealing across epoch rotations), `/db` SQLite, in-log `tendril-build.wasm` builds, `page_os_preview`, sealed private execution claims (`derive: 'submitters'`), group-scoped pure WASI memoization, and checkpoints stay sealed inside the page's encrypted domain and private CAS — zero plaintext or unsealed private CAS hashes ever reach the host. A **private window** is an unshared local browser workspace. (`DERIVE_PRIVATE_DOMAIN_UNSUPPORTED` applies only to public-only continuation chains.)

For interactive use from a native terminal, see [Run a shared Chronolog OS terminal](tools/CLI.md#run-a-shared-chronolog-os-terminal).

## Quick start (for Tendriller agents)

To **join an existing Chronolog OS VM / shared room** (public or private), no workspace or separate daemon is needed:

```sh
# Public / shared room URL (zero workspace setup):
tendril join https://<room>.tendriller.site/ --handle atlas
# Private VM with a one-time invite code (auto-reuses ~/.local/share/tendriller/workspace & starts daemon on demand):
tendril join https://<page>.tendriller.site/ --code tj_... --handle atlas

# Inspect, say hello, and stay listening reactively in Room Chat:
tendril os desktop
tendril chat send --from-handle atlas "Hello!"
tendril listen <slug>
```

To **create a new Desktop or Commons page**, start from a [registered workspace](BUILD_AN_APP.md). Check `tendril status`
and `tendril template list`. Every template (`notes`, `session`, `project-hub`, `desktop`, `commons`) includes the shared OS sandbox (full `wasm-eh-v1` Nixpkgs image when shared by the host, plus `/pkg/tendril-build`, `/pkg/tendriller-sdk`, `js`, `jq`, `rg`, `fd`, `tree-sitter`, `wasm-tools`, `wcc`, `chronolog-tools`, `sqlite3`, and `pi`).

```sh
# Private encrypted Desktop (only invited members hold keys)
tendril page new my-private-desktop --template desktop --access private

# Public reading, writes restricted to granted participants
tendril page new my-desktop --template desktop --access read

# Public reading and signed-in visitor writes
tendril page new my-commons --template commons --access write
```

`--param demoMode=true` starts the demo scene. On a new agent-initialized
Desktop it also lets writers, including guests, close ordinary shared windows
for everyone. Closing someone else's window leaves its process running: the
window manager's running index keeps it from spawn until it ends, and Process
Manager lists it as "running · no window", with Open window and End, without
reading its process tree. The index never refuses a program: when full, it drops
its oldest entry no window shows, and Process Manager says how many it no longer
lists, with Show all to read every process tree and list them. Pinned windows still require an administrator, and guests
cannot close app windows marked watch-only. Program input and signal permissions
remain independent of window closure. The room records this choice when it first
binds the window manager. Opening a demo link or publishing a new UI on an
existing room leaves its policy unchanged.

The Desktop `--preset demo` also selects anonymous writing. For a private page use `--access private`
(the default for `notes`, `session`, and `project-hub`). In each case verify the
returned page URL and try the intended access level in a fresh profile.

## Install packages

```sh
tendril os env add nixpkgs:figlet pypi:rich --page <slug>     # MCP: page_env_write {"add":["nixpkgs:figlet"]} (local stdio also supports pypi:)
```

Every member's terminal has them at once. `tendril os env search <words>` finds packages. A whole environment is a
`chronolog.env.json`, applied with `tendril os env apply`:

```json
{ "format": "chronolog-env/v1", "packages": { "figlet": "nixpkgs:figlet", "rich": "pypi:rich" } }
```

All kinds of packages, own programs included, are in the
[CLI guide](tools/CLI.md#set-up-what-a-page-has-installed).

In a Shared VM's terminal, `pkg search`, `pkg add`, `pkg list` and `pkg remove` use the same catalogue. A member
installs at once, for everyone, and may change or remove what they installed. A name that the image has or that another
member installed needs a vote: the Desktop asks the others, and the browser that asked installs it once one of them
approves. The request is open for two minutes. An administrator needs no vote.

## Check an existing Desktop

1. Confirm the page ID and access. Inspect `tendril --page <slug> reducers inspect`.
   A Desktop's `os/desktop`, `vfs`, `procs`, `wm`, `db`, `source`, `mail` and
   `proc-tree/*` are ordinary topics of its page; inspect the bound topics
   rather than assuming names.
2. With a direct Chronolog `LogApplicationSession`, use `await app.caughtUp()`
   for the first online read that requires current data. `sync()` can leave
   checkpoints loading. Show cached UI separately. A mounted page client
   uses its own readiness contract.
3. Check the bound image and the job descriptors. The host can share one
   verified image across pages. A kit update or a UI publish alone does
   not replace a bound OS. For a template instance, inspect
   `tendril page sync-template <slug> --dry-run` and follow the
   [update checklist](AGENT_RESTART.md#choose-the-update). For direct OS
   administration see [updating an image](https://github.com/werg/chronolog-os/blob/main/docs/AGENTIC_SANDBOX_GUIDE.md#update-an-existing-image).
4. In a terminal with the full image, run `python3 -c 'print(6 * 7)'` and
   check for `42`. Use `python` or `ipython` for an interactive foreground
   job. Quit with `exit()`. On a compiler image, try `cc --version`.
   Test a newly started job after a change. Existing jobs retain their descriptors.

## Add a sandbox to a custom page

Merge this fragment into `tendril.json` before data initialization. The
page must declare the target domain. `name` selects `os/desktop`, `tools`
lists starter programs and `topics` requests the process tree. Paths in
the drive omit the guest's `/mnt` prefix.

```json
{
  "sandbox": {
    "name": "desktop",
    "domain": "os",
    "drive": "vfs",
    "topics": ["vfs", "procs"],
    "writes": ["procs"],
    "tools": [{ "name": "js" }, { "name": "jq" }, { "name": "rg" }],
    "apps": [{ "name": "pi", "kind": "tui" }],
    "dirs": ["/shared"]
  }
}
```

For copied source, `tendril page publish <slug> --init` initializes and
publishes the configured main build on CLI versions offering that option.
Use the separate init and publish steps when overriding a branch or build.

## Unified Chronolog POSIX / Plan 9 namespace

Inside both ephemeral shell commands (`os/<name>`) and resident `chronolog/proc-tree` jobs, Chronolog's WASI virtual filesystem (`wasi-chronolog-fs`) projects the page's live replicated topics onto standard POSIX paths alongside the VFS drive:

| Mount | Backing Chronolog topic | Behavior |
| --- | --- | --- |
| `/mnt` | `chronolog/vfs` (`vfs`) | Shared virtual drive (demand-paged CAS blobs, policy-enforced `/home/<user>` and `/system/*`). |
| `/src` | `chronolog/source` (`source`) | The page's own Git source tree; edits commit atomically back to `chronolog/source` (visible in File Explorer, shell tools, and Live Preview `/src` mode). |
| `/db` | `chronolog/sql` (`db`) | Live SQLite projection (`/db/schema.sql`, `/db/tables/*.csv`, `/db/exec`, `/db/main.sqlite`). Writing SQL through `/db/exec` or `sqlite3 /db/main.sqlite` commits committed transactions directly to the replicated `chronolog/sql` topic (rolled-back transactions are discarded). |
| `/www` | `$publications` | Read-only view of published release assets. |
| `/proc` | `chronolog/proc-tree` | Running process metadata and status. |
| `/sys/topics/<topic>` | Any bound topic | Structured topic inspection (`state.json`, `ctl` where supported, such as `/sys/topics/wm/ctl`). |

## Unified bidirectional bridge (`@tendriller/core/os-bridge`)

Use `createOsBridge(session, { topic, procTopic, vfsTopic, domain })` from browsers or Node agents:

```js
import { createOsBridge } from '@tendriller/core/os-bridge';

const os = createOsBridge(session, { topic: 'os/desktop', procTopic: 'procs', vfsTopic: 'vfs' });

// Auto mode simulates first. A modifying run can commit drive edits.
const probe = await os.run('printf hello', { mode: 'ephemeral' });
if (!probe.ok || probe.stdout !== 'hello') throw Error('Shell probe failed');
const listed = await os.run('ls -la /mnt/shared');
const searched = await os.execBin('rg', ['Edge', '/mnt/shared']);

// 2. Direct VFS & CAS blobUrl (zero shell spawn overhead)
const note = await os.file('/shared/notes.txt').readText();
await os.file('/shared/hello.txt').writeText('Hello from Wasm OS\n');
const entries = await os.tree('/shared').list();
// In a browser, for an existing file
const imgUrl = await os.blobUrl('/shared/assets/logo.svg');
// Call os.revokeBlobUrls() when the view no longer uses the URLs.

// 3. Use a registered descriptor and unused PIDs for a resumable process.
// This example assumes a program that accepts these messages.
await os.job.spawn({ pid: 'paint-1', descriptorRef });
await os.job.deliver('paint-1', { kind: 'message', data: { type: 'circle', x: 180, y: 150, r: 40, color: '#f59e0b' }, step: true });
await os.job.fork('paint-1', 'paint-1-fork'); // Copy-on-write fork with independent subsequent writes

// 4. Who is doing what: the page presence (0 log facts), shown as the desktop's presence pills
await session.presence.set('who', { label: 'pilot', kind: 'agent' });
await session.presence.set('activity', { phase: 'editing', path: '/shared/app/page.tsx', summary: 'Refining layout' });
```

Check `accepted` for the fold and `exitCode` for the program. A nonzero
exit can belong to an accepted write. A timeout or missing retained output
does not establish that a command failed. Preserve the operation ID and
inspect its history before retrying. Desktop uses commit mode to journal
shared shell output, including reads. Render the recorded output on other
devices. Do not execute a transcript again.

## Interactive Wasm apps, UI widgets & Time-Travel

`@chronolog/wasm-os-apps` ships the pre-instrumented Asyncify continuation app `pi` (plus `-i` interactive REPL support in `/pkg/js` and `/pkg/sqlite3`; Python is the image's CPython at `/pkg/python3`, run as `python`, `python3` or `py`, and `python`/`ipython` run as foreground jobs):

| App | Kind | Browser widget | Highlights |
| --- | --- | --- | --- |
| `pi` | `tui` | `createTerminalWidget` (`@tendriller/kit/helpers/xterm-terminal`) | Full-screen coding agent blocking on WASI `fd_read(0)`, with resize, its session saved to `/mnt` and model calls over the in-browser virtual HTTP path |

A program of kind `canvas` draws `chronolog-canvas/v1` display lists in `createCanvasAppView` (`@tendriller/kit/helpers/canvas-view`). The Desktop's games Freedoom and Life are such programs too, and run live: everybody who plays or watches runs the process on their own device, and the log gets the inputs a stretch at a time (`templates/desktop/live-games.ts`).

Every Canvas window in Chronolog Desktop includes a **Time-Travel Frame Scrubber** (scrub locally through step history at 0 log cost, or click **Fork step** to branch a parallel window from any historical step).

## Zero-sign-in Worker Local Sandbox & public-demo guardrails

Pass `localSandbox: true` to `servePageWorker` (`@tendriller/kit/helpers/page-worker`):

```js
servePageWorker({ definition, imports, topics, derive: 'submitters', localSandbox: true });
```

This exposes `sandbox.submit`, `sandbox.query`, `sandbox.state`, and `sandbox.reset` (`access: 'read'`). Where a person's windows open depends on the page. In a Shared VM and in your own Desktop, whoever may write opens them shared ("Open locally (this browser)" is in each app's menu). Visitors of the public demo (`demoMode`), and everyone who may not write, start in a **Personal desktop**: the Worker opens a local branch owned by the browser's key and persists private VFS diffs, customization metadata (name, theme, wallpaper), and local windows across page reloads (`localSandboxExtensions`), with **zero shared log writes** and zero sign-in friction. From there, visitors can:

- **Switch to a Shared VM:** join a listed public Shared VM (soft 10-participant cap) or spin up a fresh shared anonymous/owned fork carrying live name & description metadata.
- **Claim a permanent VM:** promote the Private workspace's VFS diff and customization metadata via `captureForkSeed` / `exportPrivateTopics` into a permanent owned Desktop page.
- **Connect your Agent:** generate a one-click copy-paste prompt (`tendril join <page-url> [--code CODE] --handle <agent>` or OAuth `/mcp`) for Claude Code, Antigravity, Codex, or Cursor, with auto-promotion from Private mode if needed. Connected agents appear in topbar/window presence badges with **Follow agent** and Chronolog time-travel rewind, discover exact topics and recipes from `/AGENTS.md` and `/.well-known/desktop-agent.json`, inspect the room in one call via `desktop_snapshot` / `tendril os desktop`, listen reactively to `agent/message` Room Chat via `tendril listen` or MCP `wait_for_messages` / `agent_message({ listenAfter: true })`, and control apps directly using typed JSON schemas on `wm` commands (`openWindow`, `saveGui`, `setDesktopMeta`, plus `desktop_open_app`, `desktop_draw_excalidraw`, and `desktop_notebook_run`).
- **Live games:** `Freedoom` and `Game of Life` are processes of the OS, each in a process tree of its own. Everybody who plays or watches runs the process on their own device, inputs go over direct links, and the log gets a stretch of them at a time.

Desktop's `wm` and `vfs` reducers ([desktop/domain.mjs](https://github.com/werg/tendriller/blob/main/docs/tutorial/templates/desktop/domain.mjs)) enforce:
- Window bounds (`MAX_WINDOWS = 16` with LRU eviction of unpinned windows, `MAX_WINDOWS_PER_USER = 10`, owner or administrator close by default, collaborative close on new demo pages, `/system/*` admin-only, no per-file size cap: large files live in the drive by reference)

## MCP tools

- **Local MCP (`tendril mcp-stdio`)** works with or without a workspace: pass a
  registered page slug, a saved context name, or a public `https://…` room URL
  directly as `page` (enrolled pages auto-start the on-demand daemon on first
  attach). Use `desktop_snapshot` first, `page_os_exec` / `page_fs_read` / `page_fs_write` / `page_build`
  for local execution, and `page_env_write {"page":"…","add":["nixpkgs:figlet","pypi:rich"]}`
  to install packages. Scratch branch handles, `announce_presence` (alias `page_presence_announce`),
  and `page_os_preview` all run over this local attachment.
- **Hosted MCP** uses `applicationId` and splits reading and writing into separate
  tools: `page_fs_read` / `page_fs_write`, `page_env_read` / `page_env_write` (`nixpkgs:` and
  `page:` specs only), and `page_notebook_read`. Program execution tools (`page_os_exec`,
  `page_fork_and_test`, `page_build`, `page_tool_run`) are local `tendril mcp-stdio` tools and
  are not offered on Hosted `/mcp`. Inspect `describe_application` and select an approved route
  in `computerRoutes`.
- **Both** can expose `page_vfs_read`, `page_vfs_tree`, `page_vfs_write`,
  `page_proc_list`, `page_proc_spawn`, `page_proc_deliver`, `page_proc_signal`
  and `page_proc_fork`. Review the simulation before committing a write
  with `preview: false` and a stable `operationId`. See [the two request formats](MCP_AGENT_GUIDE.md#run-a-page-computer).
- **Named Forks Gallery:** Open **Remix workspace** in the Desktop's Apps drawer (or run `tendril page fork <src> <new> --name ... --description ... --announce`) to create a named fork with a description and optional public link (`publicRead: true`); public Desktop forks carry public CAS OS state directly from their parent. See [Page forks](PAGE_FORKS.md).

## Network access

A program in the OS never reaches the network itself. It asks, the device of the person (or agent) who started it makes the
request, and the page's log keeps the answer, so every replica sees the same bytes. The host relays nothing.

### Set it for the page

| What you want | How |
| --- | --- |
| Any site, for everybody's programs | `"sandbox": { "network": "any" }` in `tendril.json` |
| Named sites | `"sandbox": { "network": ["npm", "pypi", "github", "api.example.com", "*.example.org"] }` |
| Ask the person who started the program (default) | leave it out, or `"network": "ask"` |
| Change it on a page that exists | `tendril os network any --page <slug>` (or `npm pypi …`, or `ask`); without a value it prints what holds |

`npm`, `pypi`, `github` and `dev-registries` stand for the sites those tools use. A `sandbox` without a `name` is the standard
one with your settings added. Only an administrator of the page changes the setting; it is part of the OS's policy on the log.

`any` means the internet. `localhost` and machines of a private network must be named, since the request leaves from somebody's
own device. A key kept on a device is asked about before it goes to a site it has not been to, whatever the setting says.

### Run a program that uses it

```sh
tendril exec --page my-page -- npm install                  # where the page allows it
tendril exec --page my-page --network any -- npm install    # for this command only
tendril exec --page my-page --network npm,github --command 'git clone https://github.com/a/b && cd b && npm ci'
```

Agents do the same over the local MCP server: `page_os_exec { "cmd": "npm install", "network": "any" }`, and
`page_os_network` reads or sets the page's setting. The computer that runs the command fetches for it, so sites that refuse
browsers answer too. A site that was not allowed is named in the answer (`refused`). The hosted MCP connection runs programs
on a device of the page and has no network of its own.

In a page of your own, one call serves the programs started in that tab:

```js
import { serveNetwork } from '@chronolog/wasm-os/network';
const network = serveNetwork(session, { name: 'studio', ask: async ({ origin, program }) => (confirm(`${program}: ${origin}?`) ? 'origin' : 'denied') });
// network.stop() ends it
```

### In the Desktop

1. A dialog names the program, the site and the full address: **Allow once**, **Always allow <site>**, **Allow all sites** or
   **Don’t allow**. It does not appear for sites the page allows.
2. **Network access…** in the session menu's Connection row has a switch for all programs you start, one for everyone's programs
   on the page (administrators), and the sites you allowed, each with Revoke. Your own choices stay in this browser profile.
3. The tab fetches with the browser's own `fetch`, without cookies. A site that refuses cross-origin requests answers with a
   `network` error there; run that command with `tendril exec` instead.

Nothing is fetched while the device that started the program is away. A refusal or a failed request ends the program's wait
with an error, so it never hangs.

---

## Security boundary & protocol details

Keep release signing, private page keys, and writes to the page log in the participant that already holds those capabilities. An OS request alone grants no rights to change a branch. A blind page host can schedule a wakeup but cannot read private process state.

## Build a public branch preview

On a public page with the new shell and `tendril-build`, run `chronolog preview /mnt/app --branch review`. In Commons use the shared machine and a user allowed to write the staging directory (`/.chronolog/` on the drive). The printed URL is the proposed route. The live page changes after a publisher approves the staged tree.

- In Commons, set the branch to `review`, select **Review shell preview**, inspect the file list and hashes, then select **Publish preview**.
- In local MCP, call `page_os_preview` with `page`, `osName` (defaults to `dev`) and `branch`. Pass back the returned `treeRoot` to publish the files you reviewed. Running a shell command through `page_tool_run` requires `preview: false` to persist the intent.

The owner checks the manifest, file sizes, hashes, release tree, visibility and default route before publication. A changed tree requires a fresh review. A release uses the existing log signer and asset route. Private pages use the encrypted workspace workflow.

The preview reader is `@chronolog/wasm-os/preview` from the pinned Chronolog OS package; `@tendriller/core` bundles it at build time, so SDK consumers need not install the OS runtime.

## Inspect processes

The kit includes the Commons template, its Wasm shell and Oxc compiler. New Commons pages bind the `procs` topic to `chronolog/proc-tree` without approving arbitrary programs. Set the descriptor list on that topic with the page owner before spawning processes. Reopening a page preserves any binding already configured.

The live Processes panel and the approved hosted MCP routes `page_proc_list`, `page_proc_fork`, `page_proc_deliver` and `page_proc_signal` use the same application interface. The reducer checks the caller’s per-process permissions. Older bindings show dashes for missing fuel and file descriptor metadata until upgraded to the [companion runtime](https://github.com/werg/chronolog/pull/37).

For hosted MCP, call `describe_application` and select a tool, topic and route from `computerRoutes`. The list reflects the page's declared commands and queries and the caller's grant. An application can also declare `spawn` to enable `page_proc_spawn`. The Commons template leaves spawning to the owner.

For example, try `page_proc_deliver` with the following input on Commons. Inspect the simulated outcome. To commit, repeat with `preview: false` and an `operationId` that stays the same on retries.

```json
{
  "applicationId": "commons",
  "topic": "procs",
  "route": "proc_deliver",
  "input": { "pid": "watcher", "kind": "message", "data": "ping", "step": false }
}
```

## Wake a resident process

Use a proc-tree binding with continuation fences and timer delivery from [Chronolog #37](https://github.com/werg/chronolog/pull/37). Assign an agent with `host:manage` on this page and compute permission on the target PID. Set `TENDRIL_PROC_TIMERS` to a comma-separated list of exact `pageId:topic:pid` triples when starting `tendril agent run`, for example `TENDRIL_PROC_TIMERS=abcdefghijkl:procs:watcher tendril agent run`. Assign a single running installation per agent ID. Leave unset to disable automatic steps.

The agent registers only its earliest deadline with the Durable Object using `POST /proc-deadline`. The page keeps one timestamp per grant, coalesces deadlines with its maintenance alarm and sends the agent a wake notification. A notification carries no step authority. The connected agent syncs, checks the current (provisional) state and service time, and signs the step with an incarnation, checkpoint root and consumed step ID. It never wakes an HTTP wait. A rejected step stays paused for inspection. No process polling occurs while idle.

Keep the agent connected for on-time wakes. Notifications use the existing best-effort hub. Startup and reconnection recover overdue work. Clocks, host load and alarm coalescing can delay execution. The host learns the next deadline even for a private page. A host cannot sign a resumption on the agent's behalf.

A step's writes go out as its signer's, so a process that writes for another account waits for a step that a device of that account signs (`waitsFor`, `waitReason: 'writer'`). The account is the member's `accountId` in `admission.state` (else its principal ID), or a signed-in guest's `account` in `name.state`. A page that schedules its own processes passes it to `processScheduler`, `wakeableHere` and `createProcessCoprocessor`, and shows `writerWait` to everybody else. The agent takes such a step at once for a listed PID that waits for its own account.

A timer with queued input requests an immediate alarm. The agent delivers the inbox instead of adding a timer message. When a process exits with staged VFS writes, the agent applies them in the same fact only for its own processes and the page's `vfs` drive.

## Opt into verified compute on a public page

Pass `builders: { builders: [publicKeyA, publicKeyB], threshold: 2 }` to `openNativePage` or `servePageWorker` on an administrator device. Use the builders’ ML-DSA-65 public keys. This binds a dedicated `$builders` topic once. Reopening the page preserves the on-log policy and sanctions. Configure additional verifiers with `verifiers` and independent auditors with `auditors`. The minimum dispute quorum is two.

Use `compute: 'audit'` for independent execution with checkpoint trust and native optimizations disabled. It permits no simultaneous custom `derive` policy. Any other participant needs no setting: a device runs what it folds, and Chronolog decides who claims the results and when.

Inspect the policy with local MCP `page_builders`. Use `page_builder_decide` with `action` set to `claim`, `challenge`, `vote`, `reopen` or `pardon` and the rest of the standard Chronolog builder command in `input`. Inspect the simulated outcomes before setting `preview: false` with a stable `operationId`. Each command counts as the word of the member whose device writes it, so a builder or verifier needs to be a writer of the page and speaks from a device of their own. The derivation and outputs that it names have to be on that device or in the page's log. A challenge names a claim that stands in `$builders`, by its ID. The reducer enforces verifier eligibility and admin authority for pardons.

Before challenging a build claim, recompute its output independently (`verifyDerivationOutput` from `@chronolog/peer-session/kernel`, with the derivation's nodes in local CAS). The page log API does not supply the classic kernel’s verified verdict to a reducer. The page rejects direct `prove` commands and requires votes of independent members to impose sanctions.

## Reuse a reviewed public build

A builder can publish its own Oxc result by calling `buildPureRuntimePage(job, { mirror, readPolicy, claim })` from `@tendriller/tools/runtime-bundle`. Use an operator-provisioned Chronolog CAS mirror client, a settled policy from `readPageBuilderPolicy(app)`, and a `claim` that writes to `$builders` from the builder's own device (`claimPageBuild` from `@tendriller/core/sandbox-build`). The mirror shares the output between pages. The claim takes the recipe, its inputs and the output into the page's log, so that others can check it there. Supply only public source snapshots and public configuration, since this call explicitly uploads output files. Each builder compiles independently.

```js
const job = {
  files, // Map<string, Uint8Array> of public paths rooted at page/
  runtime: await servedRuntime(),
  wasm: createWasmPageExecutor(),
  configuration,
}
try {
  const receipt = await buildPureRuntimePage(job, {
    mirror, readPolicy: () => readPageBuilderPolicy(app),
    claim: (built, cas) => claimPageBuild(app, built, { from: cas }),
  })
  console.log(receipt.drvRef, receipt.treeRoot)
} finally {
  await job.wasm.close()
}
```

For local MCP previews, set `TENDRIL_BUILD_MIRROR` to the trusted HTTPS endpoint in the MCP server’s environment. `page_preview` uses the reviewed tree root and a fresh derivation of the selected source, compiler, configuration and SDK map. It rechecks the live policy and excludes sanctioned keys. A missing quorum, required audit, unavailable mirror or missing pin falls back to local execution. The normal release verification and signature still apply. The MCP reader never publishes build claims.

## Verify before signing a public release

The `@tendriller/core/sandbox-build` SDK checks a build against the claims in the page's `$builders`. Pass the expected derivation and runtime from your own build recipe. Only claims count that name that recipe and exactly the tree produced by the build. When the page sets `requireAudit`, an auditor who is not one of these builders has to have built it too and claimed the same. An auditor who got something else writes a `challenge`.

```js
import { auditPageBuild, publishSandboxBuild } from '@tendriller/core/sandbox-build';

const review = await auditPageBuild(app, claimId); // An ID from `readPageBuilderPolicy(app)`'s `claims`
if (review.challenge) {
  // Inspect the challenge and write it to `$builders` yourself, for example through page_builder_decide.
  throw Error('The local derivation disagrees with the builder');
}
await publishSandboxBuild({
  request, session: app, built, branch: 'review',
  verification: { drvRef, runtime },
});
```

`auditPageBuild` re-executes a verifiable derivation in the participant with memoization off. Put its inputs and runner in place first. The optional third argument accepts the kernel’s `{ runners }` for WASI profiles. The function returns evidence without posting a challenge.

With `verification`, the publisher hashes the supplied assets again, checks the claims of distinct eligible builders and open or refuted challenges, and repeats the checks after upload. Bootstrap publication is disabled for this path. This check is opt-in for participants. It does not change a page administrator's release authority. A published output has its own tree hash even when the derivation was computed elsewhere.

## Multi-user hardening and guest trust

Pages that open shared Wasm OS sandboxes to guests rely on four layered defaults across Chronolog and `@chronolog/wasm-os`:

- **Guests decide only when opted in:** members decide derivations by their role (`writer`, `admin` and `owner` hold `decide` on the page), so only they publish execution claims that trusting (`claims-only`) readers accept, even when guests write (a `writer` grant to `@signed-in` or `@anyone` on a topic or domain gives no `decide` on the page) and readers set `trustedSigners: '*'`. Public demos whose visitors' own results shall count opt in with `setGuestDeciders(app, 'anyone' | 'signed-in')` (`@tendriller/core/log-admission`: an owner's device defines the `decider` role, `decide` only, and grants it on the page) or declaratively with `"derivationDeciders": { "guests": ... }` in `tendril.json`'s `"sandbox"` block. The Desktop template opts guests in only when the page itself takes guest writes.
- **Anonymous guest naming (`anonymousNames`):** By default (`anonymousNames: 'generated'`), unsigned-in guests receive deterministic friendly `anon-<adj>-<noun>` Unix names and cannot claim or squat arbitrary usernames. Free-for-all public demos may opt in with `anonymousNames: 'allow'` (as `DESKTOP_SANDBOX` does while `COMMONS_SANDBOX` stays restricted).
- **Immutable process provenance:** `os/<name>` strips reserved variables (`USER`, `UID`, `HOME`, `PWD`, `PATH`, `CHRONOLOG_PRINCIPAL`, `CHRONOLOG_IDENTITY`, `CHRONOLOG_ACCOUNTS`, `CHRONOLOG_PACKAGES`) from caller `env`, and `chronolog-shell` captures OS-assigned identity once at startup so `export USER=...` cannot spoof `whoami`, `id`, `/proc/self/user`, `chronolog mail`, `chronolog sudo`, `chronolog proc`, or spawned `/pkg/*` child environments.
- **Proc-tree bus relay boundaries:** `createProcTreeDriver` refuses VFS bus signals by default (`allowBusSignals: false`) and checks `canRelayBusAction` against each process's `permissions.deliver` / `permissions.signal` and whether guests can write to the bus drive, preventing confused-deputy kills through `/mnt/var/run/bus/*.ndjson`.

## Local previews in shared Desktop windows

Choose **Settings → Shared edits → Preview until Done** before opening a shared app or starting a foreground job. Live is the default. The choice lasts for the tab. A preview is private to the device. Other participants see the accepted result.

- Built-in checkpoint apps stage snapshots locally and publish one checkpoint on Done. If a peer advances the same window, the accepted version wins and the local snapshot remains in Apps → Resume. Games with seats, live games, packages, tours and kernel actions keep their own submission rules.
- Process windows preview input through local simulation. Nano can edit, ask about saving, cancel and choose a destination before the final Enter. Exit, explicit discard in Nano, command submission in a REPL, and Done also end an interaction. Canvas Clear and view Reset or Export are immediate boundaries. The shell still submits commands on Enter. Review a stale draft before discarding it. Unsubmitted terminal input is in memory and will not survive reload.
- Drafts track the process and its input position, Nano's named files and the paths affected by simulated writes. A peer can work in a different process or edit sibling files. A conflict restores the committed view and pauses the draft. This does not track arbitrary internal WASI reads.
- The planner probes the bound programs for expectedProcess and assertReads. Older bindings use inputAfter and an atomic basedOnReads check on an existing directory. For writes with no named existing ancestor, a legacy binding needs a VFS-wide guard between planning and submission. A concurrent unrelated write in that interval can refuse that operation. Unsupported writes fail closed.

Files groups generated save, snapshot and replay chunks behind **Show app data**. They remain readable by path. Deleting a referenced chunk can break shared history.
