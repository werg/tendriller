# The commons: one shared computer on a log, with no agents

The commons template (`docs/tutorial/templates/commons`) is one public page log that everyone writes
to without joining (page access `write`). It holds a shared computer: the Wasm OS `os/commons` on
`wasi-proc-v3` (bash ergonomics, coreutils, `grep`/`awk`, the `chronolog` CLI, CAS-native `git`, the
image's CPython), a shared drive (`vfs`, `chronolog/vfs`, mounted at `/mnt`), a Git source topic
(`source/commons`, `chronolog/source`), a process tree (`procs`, `chronolog/proc-tree`), a `wall` and
the page's one presence (`session.presence`, zero log writes). Chromium end-to-end:
`scripts/test/browser/commons-template.test.mjs`.

## Principles

- **No agent systems.** Nothing runs on anyone's behalf between operations: no `tendril agent run`
  executing machines, no tunnels to an agent-hosted VM, no keystrokes forwarded to a server.
  An agent is a hidden central server, and it forces non-idiomatic workarounds (writes signed by
  the agent for people, "grants" to repair that).
- **Linux runs only in reducers.** There is no other way to run it: no VM in a worker, no
  daemon, no PTY. chronolog-os has no other runner (bccd32b).
- **The machine wakes up when a reducer folds its state.** `os/commons` is a topic whose state is
  the machine (the image, users, kept sessions, the last results). A `run` operation is a fact.
  Folding it restores the machine, runs the command deterministically and yields the next state: the
  result, session state and staged drive writes. The same fact applies those writes to the drive
  (`applyFrom`). Between facts the machine is only data.
- **Submitters run and sign their own commands.** The tab that submits a command runs it and signs an
  execution claim. Other devices take claimed results (`derive: 'submitters'` in the template's
  `tendril.json`, `session/log-page.mjs`: `trust`, any signer, threshold 1). They run the command
  themselves when nobody claimed it, or when claims disagree (a dispute). A false claim only stands
  when a submitter lies about their own command. It can't reach further than what they may write
  anyway, because the drive's home rule checks every staged write.
- **Setup happens once, at page creation** (`sandbox` in the template's `tendril.json`: domain `os`,
  drive `vfs`, `claimedAccounts`, the `source/commons` and `procs` topics).

## Identity: one person, one Linux user

- A writer is `signerPrincipal(tx)`: `guestPrincipal(tx.account ?? tx.author)`, hashed with sha256
  when the id isn't a plain name. Members and signed-in guests carry `tx.account`, so all of a
  person's devices are one person.
- `os/commons.accounts` (principal -> `{ user, uid }`) is the only identity table. A home
  `/home/<name>` belongs to whoever is the Linux user `<name>` there.
  - Claiming is one fact that takes the user and the home together (`claimHome`). The drive checks
    `accounts[principal].user === name`.
  - The drive's `homes` keeps only metadata (display name, time).
  - The page reads owners from the machine's users.
- `/shared` is anyone's; everything else outside a home is the administrators'.

## The live experience: auto-ephemeral reads, local branches and the shared-computer fast path

"Live machine" means the experience of one, not a running VM. Each thing you type is a `run`, a
reducer over the log-backed machine state, with three latency optimizations:

1. **Execution-proven auto-ephemeral reads (`ephemeral: 'auto'`).** Commands run locally via
   `session.simulate({ updates })` first. Rather than brittle command-name whitelists, the runtime
   inspects the actual deterministic outputs (`driveOutput.commands.length === 0` and `staged.topics`
   empty). Pure read-only commands finish at once with a `local (read-only)` badge, write no fact
   and cause no contention with other writers. Refused writes (for example into someone else's
   `/home/<other>`) also fail fast locally.
2. **Shared-computer fast path (`attest: 'deferred'`).** When a command modifies shared state,
   blocking inline attestation would stall the submitter's tab while it computes before sending
   the intent, and two people typing concurrently would race on stale read-sets. `page.mjs`
   submits shared-computer runs with `attest: 'deferred'`: the intent is signed and sent at once.
   Concurrent intents sort by their signed `(authorTime, factId)`. The fastest executor (or the
   submitter's background sync) executes the derivation once against the command's predecessor
   state and publishes a standalone execution claim (`publishAttestations()`, also for signed-in
   guests, scoped to their own `factId`). Every trusting tab adopts it with no local re-execution.
   Use `attest: 'deferred'` for interactive shared-computer commands; keep `attest: true` when
   promoting already-computed `localBranch.publish()` work or single-writer offline batches.
3. **Local ephemeral branches ("try locally").** `session.branch({ domain: 'os' })` keeps `/tmp`,
   working state and drive writes in this tab without touching the shared log. `Publish` promotes
   the pending entries to the shared log (reusing the derivations computed locally), `Reset`
   discards them.

## One reducer per process tree (`chronolog/proc-tree`, `chronolog-proc-spec/v1`)

For long-running, pauseable or event-driven workloads, bind a `chronolog/proc-tree` topic per process
tree (`procs`):

- Spawning child processes (`spawn`) and O(1) CoW forks (`fork`) create PIDs inside that topic's
  process table without a per-child authority `bindTopic`.
- Each `spawn` declares `lifecycle: 'ephemeral' | 'resident'`, a deterministic `halt` policy
  (`runToCompletion` or a bounded `quantum` with `quantumFuel`, `maxFuel`, `fuelPolicy`,
  `onSuspend`) and per-process `permissions` (`compute`, `deliver`, `signal`, `fork`).
- Incoming information (`deliver` with `stdin` / `message` and optional immediate `step: true`) and
  interrupts (`signal`) drive 4 KiB Merkle-paged Asyncify WASI continuations deterministically
  across facts.

## Hooks

- `/system/hooks/<event>` on the drive holds administrators' files, because a hook runs as whoever
  triggers it. The person whose operation is the event runs it on the commons machine, as their own
  user, with the event's details as arguments. Its output is in the transcript.
  - `home-claimed <name>` runs in the claim's own fact.
  - `wall-post <user> <text>` runs as the poster's next write (operation id `hook-<post id>`),
    because the wall is its own domain.
- When no executable hook exists, nothing runs.

## Git

- `chronolog/source` (`source/commons`) is a Git repository on the log. `applyFrom` applies a
  shell command's staged writes and the repository's atomically in one fact.
- `git-remote-chronolog` in the guest image speaks Git's remote-helper protocol over
  `/mnt/chronolog/source/*` (chronolog-os `tests/vm-git-source.test.mjs`).
- `git-remote-tendril` (`tools/cli/lib/source-git.mjs`) and published branch views
  (`docs/SELF_HOSTED_SOURCE.md`) cover pushing from outside the browser.
