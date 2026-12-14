# The commons: one shared computer on a log, with no agents

> **Status:** built & verified end-to-end across Chronolog, chronolog-os, and Tendriller (`docs/tutorial/templates/commons`):
> - **svelte Wasm-native default (`os/commons` on `wasi-proc-v3`)**: bundled standalone `chronolog-shell.wasm` (zero sibling `chronolog-os` checkout required; bash ergonomics, coreutils, `awk`, `xargs`, `grep -E`/`rg`, `chronolog` CLI, CAS-native `git`, structured `result.cwd` with zero `WRAP` hack, hot `/pkg/js` installs and the image's CPython at `/pkg/python3`) — zero boot, **~12 ms** warm local branch/ephemeral commands, instant cold join;
> - **self-hosting Git source (`source/commons`)**: `chronolog/source:sourceRepo` bound in domain `os` alongside `os/commons` so users and agents can edit, commit, and `git push origin <branch>` directly from the browser Wasm shell atomically in one fact;
> - optional RV64 Linux compatibility fallback (`TENDRIL_COMMONS_RUNTIME=linux`, `vm/commons`, accelerated by native Cranelift N-API jet) for unmodified ELF binaries;
> - **one reducer per process tree (`chronolog/proc-tree`, `chronolog-proc-spec/v1`)** for long-running / resumable WASI+Asyncify continuations with deterministic halt, permission, inbox (`deliver`), interrupt (`signal`), and O(1) CoW `fork` policies;
> - **execution-proven auto-ephemeral reads** (`ephemeral: 'auto'`): read-only shell commands run locally in ~12 ms with 0 log facts;
> - **shared-computer fast path (`attest: 'deferred'`)**: interactive modifying commands sequence immediately (~2 ms) without waiting for local computation, reducing lag contention across participants;
> - owned homes, local ephemeral branches (`app.branch({ domain: 'os' })`, "try locally" mode with `Publish` / `Reset`), hooks, unified `chronolog-tool/v1` MCP discovery (`app_discover` + `page_tool_run`, legacy external AF_VSOCK `sandbox.mjs` retired), and live multi-user Chromium E2E (`scripts/test/browser/commons-template.test.mjs`).

## Principles

- **No agent systems.** Nothing runs on anyone's behalf between operations: no `tendril agent run`
  executing machines, no tunnels to an agent-hosted VM, no keystrokes forwarded to a server.
  An agent is a hidden central server, and it forces non-idiomatic workarounds (writes signed by
  the agent for people, "grants" to repair that).
- **Linux runs only in reducers.** There is no other way to run it: no VM in a worker, no
  daemon, no PTY. chronolog-os has no other runner (bccd32b).
- **The machine wakes up when a reducer folds its state.** `vm/<name>` is a topic whose state is
  the machine:
  - the image (a checkpoint);
  - users;
  - kept sessions;
  - the last results.

  A `run` operation is a fact. Folding it restores the machine, runs the command deterministically
  and yields the next state: the result, session state and staged drive writes. The same fact
  applies those writes to the drive (`applyFrom`). Between facts the machine is only data.
- **Submitters run and sign their own commands.** Running Linux is the expensive derivation. The
  tab that submits a command runs it, with the page worker's `machineProvider`, and signs an
  execution claim. Other devices take claimed results (`derive: 'submitters'` in
  `session/log-page.mjs`: `trust`, any signer, threshold 1). They run the command themselves when
  nobody claimed it, or when claims disagree (a dispute). A false claim only stands when a
  submitter lies about their own command. It can't reach further than what they may write anyway,
  because the drive's home rule checks every staged write.
- **Setup happens once, at page creation.** `templates/commons/setup.mjs` binds `vm/commons`
  (`claimedAccounts`) and submits its `boot`: the boot bundle (firmware, kernel, initramfs, boot
  arguments; one CAS page file) is booted inside the derivation, about 10 s, and the checkpoint
  becomes the image. Next step: a published boot bundle that page creation imports, so hosted
  creation needs no chronolog-os checkout.

## Identity: one person, one Linux user

- A writer is `signerPrincipal(tx)`: `guestPrincipal(tx.account ?? tx.author)`, hashed with sha256
  when the id isn't a plain name. Members and signed-in guests carry `tx.account`, so all of a
  person's devices are one person.
- `vm/commons.accounts` (principal → `{ user, uid }`) is the only identity table. A home
  `/home/<name>` belongs to whoever is the Linux user `<name>` there.
  - Claiming is one fact, `[vm/commons account {name}, vfs claimHome {name}]`. The drive checks
    `accounts[principal].user === name`.
  - The drive's `homes` keeps only metadata (display name, time).
  - The page reads owners from the machine's users.
- Inside the guest, `chronolog-execd` installs only the signer's Linux user in `/etc/passwd`
  in-process (zero shell forks; other users resolve through `chronolog nscd` and are recorded in
  the run's read set), and `/home` is bind-mounted once from `/mnt/home`. The 9P server reports
  each home as its user's (`driveOwner`), so Linux answers EACCES, not a rejected fact.

## The live experience: auto-ephemeral reads, local branches & the shared-VM fast path (built)

"Live machine" means the experience of one, not a running VM. Each thing you type is a `run`, a
reducer over the log-backed machine state, with three complementary latency optimizations:

1. **Execution-proven auto-ephemeral reads (`ephemeral: 'auto'`):**
   - In `commons` mode on `os/commons` (and by default in `runOnOs` / MCP `page_tool_run`), commands
     run locally via `session.simulate({ updates })` first (~12 ms in the browser Web Worker).
   - Rather than brittle command-name whitelists, the runtime inspects the actual deterministic
     outputs (`driveOutput.commands.length === 0` and `staged.topics` empty).
   - Pure read-only commands (`ls`, `cat`, `pwd`, `cd`, `grep`, `awk`, `git status`, `python3 -c 'print(...)'`,
     `chronolog sql 'SELECT ...'`) finish immediately in **~12 ms** with a `local (read-only)` badge,
     writing **0 facts** to the shared log and causing **zero sequencer contention**. Refused writes
     (e.g. writing into someone else's `/home/<other>`) also fail fast locally without wasting a round-trip.
2. **Shared-computer fast path (`attest: 'deferred'`):**
   - When a command **does** modify shared state (or runs on a heavy shared RV64 Linux `vm/commons`),
     blocking inline attestation (`attest: true`) would stall the submitter's tab while computing
     locally *before* sending the intent to the sequencer—causing head-of-line lag contention and
     stale read-sets whenever two people type concurrently.
   - Instead, `page.mjs` submits shared-computer runs with **`attest: 'deferred'`**:
     - `session.submit({ updates, attest: 'deferred' })` signs and enqueues the command intent to
       the sequencer immediately (**~1–2 ms**, zero local preflight computation).
     - Concurrent users' intents sequence immediately in true arrival order.
     - Once settled, the fastest executor (or the submitter's background `syncWithHost()`) executes
       the derivation **once** against the exact settled predecessor state and publishes a standalone
       execution claim via `publishAttestations()` (also supported for signed-in guests, scoped
       strictly to their own settled `factId`).
     - Every trusting tab adopts the deferred claim with zero local re-execution.
   - **Rule of thumb for demos & interactive apps:** use **`attest: 'deferred'`** for interactive
     shared-computer commands (multiple participants, heavy VMs); keep **`attest: true`** when
     promoting already-computed `localBranch.publish()` work or single-writer offline-first batches.
3. **Local ephemeral branches (`try locally`):**
   - Backed by Chronolog's unified `session.branch({ domain: 'os' })` (forwarded over `MessageChannel`
     from the page Worker). Multi-step edits keep `/tmp`, working state, and drive writes locally
     without touching the shared log. When ready, `Publish` promotes the pending entries atomically
     back to the shared log (reusing the derivations already computed locally), or `Reset` discards them.

## One reducer per process tree (`chronolog/proc-tree`, `chronolog-proc-spec/v1`)

For long-running, pauseable, or event-driven workloads (agents, builds, interactive daemons), bind
a `chronolog/proc-tree` topic per process tree (`procs`, `proc-tree/<name>`):
- Spawning child processes (`spawn`) and O(1) CoW forks (`fork`) create PIDs inside that topic's
  process table without per-child authority `bindTopic`.
- Each `spawn` declares `lifecycle: 'ephemeral' | 'resident'`, deterministic `halt` policy
  (`runToCompletion` or bounded `quantum` with `quantumFuel`, `maxFuel`, `fuelPolicy`, `onSuspend`),
  and per-process `permissions` (`compute`, `deliver`, `signal`, `fork`).
- Incoming information (`deliver` with `stdin` / `message` and optional immediate `step: true`) and
  interrupts (`signal`: `SIGINT`, `SIGTERM`, `SIGUSR1`, `SIGHUP`, `SIGKILL`) drive 4 KiB
  Merkle-paged Asyncify WASI continuations deterministically across facts.

## Sessions as your own machine (built)

- `run { session }` keeps a machine's memory between operations. A session is its creator's
  (chronolog-os 5e78a02): only they run in it or end it (`vm:not_your_session`). `promote` and
  `image` need an administrator (`vm:admin_only`).
- The commons page's "my session" mode runs in the session named after your Linux user, so your
  own machine on the shared computer needs no topic binding (which would need an administrator).

## Hooks (built)

- `/system/hooks/<event>` on the drive: administrators' files, because a hook runs as whoever
  triggers it. The person whose operation is the event runs it on the commons machine, as their
  own user, with the event's details as arguments. Its output is in the transcript.
  - `home-claimed <name>` runs in the claim's own fact.
  - `wall-post <user> <text>` runs as the poster's next write (operation id `hook-<post id>`),
    because the wall is its own domain.
- When no executable hook exists, nothing runs.

## Git: reducer integration (core built)

Built:
- `chronolog/source` (`packages/materializer/src/std/programs/source.mjs`): Git repository on the
  log with `applyFrom` for atomic multi-topic application alongside a VM command.
- Source control files in the machine host (`/chronolog/source/{query,blob,put-blob,push}`,
  `machine-host/log-port.mjs`) backed by `ctx.query` and `chronolog:cas`, with read-set recording
  and `writes: ['source']` staging.
- `git-remote-chronolog` in the guest image (`chronolog-cli/src/git_remote.rs`) speaking Git's
  remote-helper protocol over `/mnt/chronolog/source/*`, verified end-to-end (`vm-git-source.test.mjs`:
  `git init/commit/push` in ~2.9 s, trusting replica agreement, and fresh `git clone` back out of CAS).
- `git-remote-tendril` (`tools/cli/lib/source-git.mjs`) and published branch views
  (`docs/design/SOURCE_REMOTE_AND_BRANCH_VIEWS.md`).

Next: bind `source` in the commons template so each claimed home gets a personal branch `<user>`
that rebuilds its owner's published UI view, with administrators merging into the default branch.

## Latency notes

- Measured on Linux x86_64 (`chronolog-os` `f148691`, Chronolog `1fae500c`):
  - Boot in a derivation: ~8–9.4 s.
  - Warm sandboxed command: ~0.4 s; full attested round trip (`true`): ~1.0–1.1 s.
  - Cold replica join taking an attested boot + executing 3 unattested commands: ~7.8 s (down from 28 s).
  - End-to-end `git init + commit + push` inside Linux derivation: ~2.9 s.
- With submitters executing, the run happens before the fact is sent (in-fact claim via
  `LogApplicationSession.submit({ attest })`), so trusting peers see the result as soon as the fact syncs.
