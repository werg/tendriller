# The commons: one shared computer on a log, with no agents

> **Status:** built but not yet run end to end in a browser. Built: the commons template
> (`docs/tutorial/templates/commons`) with:
> - the shared machine, booted by a reducer, with homes and submitter-run commands;
> - owned sessions;
> - hooks.
>
> Not built: ephemeral runs (the live experience); Git reducer integration; a prebuilt boot
> bundle (setup needs a chronolog-os checkout). The agent-hosted `linux-lobby` and
> `linux-sandbox` templates were removed. They are to be rebuilt on this model.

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
- Inside the guest, a run's machine gets exactly these users (`USERS_SCRIPT`), and `/home` is the
  drive's `/mnt/home`. The 9P server reports each home as its user's (`driveOwner`), so Linux
  answers EACCES, not a rejected fact.

## The live experience: ephemeral runs (not built)

"Live machine" means the experience of one, not a running VM. Each thing you type is a `run`, a
reducer over the log-backed machine state:
- **Local:** the run is folded in your tab and not submitted. Nobody else sees it, and its drive
  writes are discarded. For trying things.
- **Shared:** the run is submitted, in your session (`run { session }`), so it keeps memory
  between commands and others see the transcript.

A terminal over these feels live: commands take about 1-2 s each, and a session continues where
the last one stopped. Still to find: the Chronolog mechanism for a local fold that is never
published (a local fork of the log, or a preview fold of an unsigned operation).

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

## Git: reducer integration

What exists:
- `chronolog/source` (Chronolog `packages/materializer/src/std/programs/source.mjs`): a Git
  repository on the log, with exact commit objects, refs and per-branch `$publications` policies.
  Branches can be personal, owned by an account.
- `git-remote-tendril` (`tools/cli/lib/source-git.mjs`) and published branch views
  (`docs/design/SOURCE_REMOTE_AND_BRANCH_VIEWS.md`): a personal branch's published UI is what
  its owner sees.

Plan: Git inside a run works the way `chronolog sql` does there.
- Source control files in the machine host (`/chronolog/source/*`, like `log-port.mjs`'s
  `db/*`): fetching refs and objects reads `chronolog/source` as the run's fact sees it, and the
  reads are part of the claim.
- A push stages source writes (`run { writes: ['source'] }`). A `chronolog/source` `applyFrom`
  part in the same fact applies them, all or none, so the commit and the command are one fact.
  This needs `applyFrom` on `chronolog/source` in Chronolog, like `chronolog/sql`'s.
- `git-remote-chronolog` in the guest image speaks the remote-helper protocol over those files.
- Each claimed home gets a personal branch `<user>`. A run can name a branch to check out.
  Pushing to your branch rebuilds your published view of the page's UI. An administrator merges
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
