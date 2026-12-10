# The commons: one shared computer on a log, with no agents

> **Status:** in progress, not yet run end to end in a browser. Built: the commons template
> (`docs/tutorial/templates/commons`) with the shared machine, homes, submitter-run commands and
> owned sessions. Designed, not built: live browser VMs, Git per-user branches and hooks. The agent-hosted `linux-lobby` and `linux-sandbox` templates were removed. They
> are to be rebuilt on this model.

## Principles

- **No agent systems.** Nothing runs on anyone's behalf between operations: no `tendril agent run`
  executing machines, no tunnels to an agent-hosted VM, no keystrokes forwarded to a server.
  An agent is a hidden central server, and it forces non-idiomatic workarounds (writes signed by
  the agent for people, "grants" to repair that).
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
- **Setup happens once, at page creation.** `templates/commons/setup.mjs` boots a headless image
  from chronolog-os (about 5 s, 8 MiB of content, 154 nodes) and binds `vm/commons`
  (`claimedAccounts`). Next step: a published, prebuilt image that page creation imports, so
  hosted creation needs no chronolog-os checkout.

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
- Inside the guest, a run's machine gets exactly these users (`USERS_SCRIPT`), and `/home` is the
  drive's `/mnt/home`. The 9P server reports each home as its user's (`driveOwner`), so Linux
  answers EACCES, not a rejected fact.
- The live 9P bridge (`TendrilMachine({ driveHomes })`, chronolog-os 1eab33a) reports owners the
  same way. A browser VM's bridge should pass the commons users.

## Live sessions: an ephemeral VM in your own tab

- Interactive work is too slow as log operations (2–4 s per command end to end). It runs in a VM
  in the user's tab, from the commons image: chronolog-os `packages/web-desktop`, a wasm worker
  that demand-faults pages from IndexedDB.
- The VM mounts the drive through a 9P bridge backed by the tab's own log session. Every file
  write is a vfs write signed by the user's device, so the drive's home rule applies, and nobody
  acts on anyone's behalf.
- Closing the tab ends the VM, while the drive (home, `/shared`) persists. A user may checkpoint
  the VM into a session (below) to keep its memory.
- Shared live sessions use web-desktop's `ephemeral-shared` lockstep. Each participant runs the
  same machine, and only inputs cross the wire (under 300 B in the test).
- Measured so far: web-desktop's browser e2e runs a toy RISC-V program, not Linux. Booting or
  restoring the 8 MiB Alpine image in a browser still needs proving. The same wasm emulator runs
  machine commands in Node in about 3.4 s each (about 23M guest cycles; nearly all of it is
  fixed restore and record cost).
- Not built. The blocker: the live machine host (chronolog-os `packages/sandbox/src/machine.mjs`)
  is Node-only (`node:net` vsock, `node:fs` kernel and golden cache). The 9P bridge
  (`packages/virtio-9p/src/bridge.mjs`) needs only an app session and `@chronolog/crypto`, so it
  can run in a tab. Needed: a browser host that runs the emulator in web-desktop's wasm worker,
  restores the commons image through the page worker's `machineProvider` (resumable page
  faults, being built in riscv-core and Chronolog's machine-bridge), and wires virtio-9p and the
  console to the tab's session and a terminal.
- The 9P server can tell which Linux user made a request: the guest mounts with the default
  `access=user`, so each uid attaches separately (`Tattach.nUname`, decoded in
  `virtio-9p/src/protocol.mjs`).

## Sessions as your own machine (built)

- `run { session }` keeps a machine's memory between operations. A session is its creator's
  (chronolog-os 5e78a02): only they run in it or end it (`vm:not_your_session`). `promote` and
  `image` need an administrator (`vm:admin_only`).
- The commons page's "my session" mode runs in the session named after your Linux user, so your
  own machine on the shared computer needs no topic binding (which would need an administrator).

## Hooks (shared scripts woken by other operations)

- Not built: a script on the shared machine that runs as part of someone else's operation, e.g.
  on a wall post. It fits the model: the post's fact also carries a `run` part, which the topic's
  program asks for.

## Git: per-user branches and builds

What exists:
- `chronolog/source` (Chronolog `packages/materializer/src/std/programs/source.mjs`): a Git
  repository on the log, with exact commit objects, refs and per-branch `$publications` policies.
  Branches can be personal, owned by an account.
- `git-remote-tendril` (`tools/cli/lib/source-git.mjs`) and published branch views
  (`docs/design/SOURCE_REMOTE_AND_BRANCH_VIEWS.md`): a personal branch's published UI is what
  its owner sees.

Not integrated:
- In-VM `git` is plain Alpine Git. A repo in `~` stores `.git` as drive files and knows nothing
  of `chronolog/source`.

Plan:
- Each claimed home gets a personal branch `<user>` of the page's source:
  `branch-policy --kind personal --owner-account`.
- A Git remote helper in the guest (`chronolog::source`) relays fetch and push over virtio to the
  session that owns the VM. A push from a one-shot run is a staged `source` part in the same fact
  (like `applyFrom`); from a browser VM it is a write signed by the tab. Tree and blob bytes go to
  CAS through the same channel.
- Pushing to your branch rebuilds your published view of the page's UI. An administrator merges
  into the default branch.

## Latency notes

- End to end (submit → result in the browser) measured 2.4–3.7 s with the agent executing. Of
  that, about 1.3–2.4 s was submit → result at the executing device, including the run. An
  earlier 12 s didn't reproduce.
- With submitters executing, the run happens before the fact is sent (in-fact claim), so others
  see the result as soon as the fact syncs.
- `LogApplicationSession.submit({ attest })` (Chronolog b1371066; default: the session's
  `derive.attest`) carries the tab's claim in its own fact, not in a later claims-only fact.
  Tendriller pins it.
