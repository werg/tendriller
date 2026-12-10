# The commons: one shared computer on a log, with no agents

> **Status:** built across Chronolog, chronolog-os, and Tendriller (`docs/tutorial/templates/commons`):
> - **svelte Wasm-native default (`os/commons` on `wasi-proc-v3`)**: 467 KiB `chronolog-shell.wasm` (shell, coreutils, `chronolog` CLI, CAS-native `git`, `/pkg/<name>` hot installs) — zero boot, zero 57 MiB initramfs, ~100–200 ms commands, instant cold join;
> - optional RV64 Linux compatibility fallback (`TENDRIL_COMMONS_RUNTIME=linux`, `vm/commons`, accelerated by native Cranelift N-API jet) for unmodified ELF binaries;
> - owned homes, local ephemeral branches (`app.branch({ domain: 'os' })`, "try locally" mode with optional `publish()`), hooks, and atomic `chronolog/source` Git integration.
>
> Remaining: a prebuilt published boot bundle (setup currently needs a chronolog-os checkout),
> per-user `source` branch bindings on home claim, and live browser E2E run. The agent-hosted
> `linux-lobby` and `linux-sandbox` templates were removed. They are to be rebuilt on this model.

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

## The live experience: local ephemeral branches (built)

"Live machine" means the experience of one, not a running VM. Each thing you type is a `run`, a
reducer over the log-backed machine state:
- **Local (`try locally`):** backed by Chronolog's unified `session.branch({ domain: 'os' })`
  (forwarded over `MessageChannel` from the page Worker). Commands fold locally over the real
  `DomainFoldEngine`, keeping `/tmp`, memory, and drive writes across commands without touching the
  shared log. When ready, `Publish` promotes the pending entries atomically back to the shared log
  (reusing the derivations already computed locally), or `Reset` discards them.
- **Shared (`my session` / `commons`):** the run is submitted to the log — in your owned session
  (`run { session }`) or directly from the clean image — and everyone sees the transcript.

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
