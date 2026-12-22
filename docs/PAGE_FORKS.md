# Copy a page

A copy of a page (a fork) is a new page with its own log, keys and members. It runs the same app
and starts either with the data its creator can read on the source page or clean. By default later
changes on either page do not reach the other. A copy of a page with a public log can keep
following its parent, in the browser or from an agent workspace, and an agent workspace can merge
a copy's changes back ([Follow and merge](#follow-and-merge)), and
a copy can be listed on its parent ([Announce](#announce-a-copy-on-its-parent)).

## Copy in the browser

Mount the panel (`@tendriller/kit/helpers/forks-view`) on a page:

```js
import { mountPageForks } from '@tendriller/kit/helpers/forks-view';
mountPageForks({ root: document.querySelector('#forks'), session, configuration });
```

The page's owner (or, on a public page, any signed-in visitor) names the copy, adds an optional
**description** (`<= 240` chars), chooses its starting data (**Copy current data**, **Start clean
(keep app and source)**, or, on a page with a public log, **Copy current data and keep following
this page**), whether to **list the copy on this page** (`announce`), and whether to **make the
fork public** (`publicRead: true`, which opens the fork with `open_readers: true` and a public log
so anyone clicking it in the parent's gallery can immediately open and play in Local Sandbox Mode).
A following copy may also **let this page's writers write in the copy** (the parent's owner only).
The panel then:

1. asks the host for the new page (`POST _tendril/forks`). The host keeps one retryable intent per
   request id, copies the app's published files (never private state, keys or other devices'
   data), and names the source page's origin and log in the new page's `forkHandoff`;
2. opens the new page in a pop-up. Its Worker sends its device keys (ML-DSA-65 and ML-KEM-768
   public keys) to the source tab over a `BroadcastChannel` and the opener window;
3. the source page's Worker (`page.branch.prepare`) captures what it can copy and seals it to
   the target device's ML-KEM key;
4. the target's Worker opens it and creates the copy's log with it (`openLogPage`'s
   `forkSeed`), then reports the new log to the source tab.

Keep both pages open until the panel says the copy is ready. A retry with the same request
reuses the allocated page. The panel's lineage line reads "Copy of …" on a copy
(`forks.describe`, from its `forkHandoff`).

The public starter bar (`@tendriller/kit/starter-bar`) uses the same provider for "Fork to my
Tendriller". `GET /fork?from=<id>` and the
dashboard's fork action make clean copies with no data.

## Use an app without copying it

**Use this app** in the starter bar, or a link to `<public page>/_tendril/use`, makes a private page
that builds on the app instead of copying its source. The page opens on the app's current release.
On first open its owner's device writes its source: one `tendril.json` that lists the app as its
upstream and names the reducers it takes. The owner's agent then adds only what it changes, and takes
new versions with `tendril source upstreams <slug> update`
([Building on other pages](SELF_HOSTED_SOURCE.md#building-on-other-pages)).

The app must be public and have a source repository. The same page is made by
`/fork?from=<id>&mode=use` on the service. Add `config=<text>` (at most 2,048 characters) to either
link to pass the app a setting. The app reads it as `configuration.config`; Tendriller does not
interpret it. The configuration file and the link are not secret, so do not put credentials in it.

## Copy from an agent workspace

```sh
tendril page fork notes notes-experiment [--name "Notes experiment"] [--description "What changed"] \
  [--clean] [--announce] [--follow-parent [--keep-parent-writers]] [--no-publish]
```

The agent program must serve the source page (`tendril agent run`): it seals the copy to the
agent's own log identity. The new page keeps it sealed in its private directory
(`fork-seed.json`), copies the source page's authored files (`fork.json` records the source),
and publishes. The agent creates the copy's log with the copied data when it first opens it.

## What a copy carries

`session/log-forks.mjs` (`@tendriller/core/log-forks`) captures each topic bound on the source
log that the copying device can read:

- **JSON state** is copied as it is.
- **A SQLite topic** (state `{ dbRoot, … }`, `chronolog:sqlite`) is copied as its schema and
  rows; the copy builds a fresh database from them, so no page of the source database, deleted
  rows or free space included, leaves the source device. An FTS5 table with external content is
  rebuilt rather than copied.
- **Topics of key groups the device does not hold** start empty in the copy (listed as
  `skipped`).
- **Public CAS-backed OS topics** (`os/<name>`, `vfs`, `procs` on a public source page) carry their
  public `cas:sha256-...` roots and topic bindings only when the topic itself folds in a public domain: the target pulls missing public CAS nodes from
  the parent's `/_tendril/log` (`credentials: 'omit'`), verifies every hash via `putManyVerified`,
  and rebinds the topic with its live Wasm binaries, descriptors, and state. Public bindings are
  also retained for topics that have no initial data, such as an unused signed inbox.
- **A private page's app** (its sealed releases in `tendriller.releases[.<domain>]`) comes along
  with every copy, clean ones included. The host copies only the generic boot shell, so the
  copying device opens each release it can read: it decrypts each file and checks it against the
  file's hash and the release's `treeRoot`. The files go into the seed (`releases`). The copy's
  owner seals them again as the copy's private content, under the copy's key group for the same
  domain, and publishes them as the copy's release of the same branch (`copyPrivateRelease` in
  `session/private-publication.mjs`). The copy's host receives only the new ciphertext, and the
  parent's keys cannot open it. The copy's release has the same paths, hashes, entry, CSS and
  params, but its own `treeRoot`, because that names the copy's content.
  - A release in a group the copying device does not hold stays behind (listed as `skipped`).
  - A device that can read none of the page's releases cannot copy the app
    (`PAGE_FORK_RELEASE_UNREADABLE`). This happens when the app is sealed to a group the member
    is not in, or when the device holds no page key yet. Copy from a device that opens the page.
  - A **public copy** (`publicRead: true`, passed to the source page's `page.branch.prepare`) is a
    public page: its owner publishes the app as public content (`visibility: 'public'`) in
    `tendriller.releases` of the copy's own public domain, which the loader opens like a sealed
    release, so a signed-out visitor opens the copy. A public copy never takes a declared key
    group's topics, releases, domains or programs, even from a member of the group (they are
    listed as `skipped`), and its log opens the reader role (`publicAccess.openRead`) so the host
    serves it to anyone.
- **Private attachments and private content references** in any other topic's state remain
  refused (`PAGE_FORK_RESOURCES_UNPORTED`): make a clean copy.

Bounds: 4 MiB per topic, 16 MiB per copy, 16,384 database pages, at most 16,384 public CAS
nodes / 64 MiB of encoded CAS bytes (including locally cached nodes), and 64 MiB of app files
(`PAGE_FORK_TOO_LARGE`).

The copy is sealed with a fresh AES-256-GCM key, itself sealed to the target device's ML-KEM-768
key; the tabs and the host relay only ciphertext and public keys.

## How the copy's log is seeded

The target device creates the copy's log as its owner. A private page's tabs run the generic
boot shell, which knows no topics, programs or groups: they come with its sealed app. So the
seed of a private page also carries the parent's **layout**:

- its genesis domains and their topics;
- each declared group's policy;
- each topic's binding, with the program sources it names (each checked against its hash).

The copy's genesis gets the same domains and policies, under fresh key groups. Then, for each
copied topic, the target:

1. binds the topic to the seed program `tendriller/fork-seed`;
2. writes one `seed` command with the copied state (an encrypted write, like any other on a
   private page: the data never goes into the log's public authority facts);
3. binds the app's own program, which keeps the seeded state. On a private page this is the
   parent's binding from the layout.

Then it seals each carried release under the copy's key groups. It uploads the ciphertext to
the copy's host and writes the release to the copy's encrypted releases topic.

Only an administrator's `seed` command is accepted, and only while the seed program is bound.
Every device of the copy replays the same commands to the same state. The copy is kept on the
creating device until every topic is seeded and every release is sealed again. An interrupted
copy resumes on the next open.

## Follow and merge

Every page writes its public commands to its **fork family**: the page, its copies and their
copies (Chronolog's union merges). A copy's log names its parent in its genesis (`origin`), so
each page of a family admits the others' commands with their **original signatures**: authors
and author times are kept, and nothing is re-signed. Each page's own rules decide every imported
command, so a command by someone a page does not let write is refused there (`UNAUTHORIZED`), and
a command never enters a page by being imported alone.

```sh
tendril page fork notes notes-next --follow-parent        # copy that follows notes
tendril page follow notes-next [--dry-run]                # take notes' later changes
tendril page merge notes-next notes [--operations ID,…] [--dry-run]   # merge the copy's changes back
```

- `page follow` takes the parent's commands made after the copy (the parent's place when copied
  is kept in the copy's private `fork-follow.json`) and moves its place on as it goes. Each page
  has its own device keys, so only authors the copy lets write get in: the agent's own commands
  (one signing key across its pages), and with `--keep-parent-writers` the parent's writers, which
  the copy's administrator admits as writers where their commands are authored. That works only
  within the log's backdating window: a copy that falls further behind its parent cannot admit
  writers for older commands.
- `page merge` imports the copy's family commands into the target page under the target's rules.
  Without `--operations` it takes everything new since the last merge (`fork-merge.json`); with
  it, only the commands with those fact ids. A merge into a page whose owner has not admitted the
  copy's writers is refused until they do.
- A copy's seed (its starting data) stays on its own log and is never offered to the family.
- Both run through the pages' owners (`tendril agent run`): `forks.familyFacts` on the source and
  `forks.importFamily` on the destination (session/log-forks.mjs).

### Follow in the browser

A browser copy made with **Copy current data and keep following this page** (`mode: 'open'`) gets
the parent's public address in its `forkHandoff` (`parentUrl`). While the copy is open on the
device that made it, its Worker follows the parent once on open, when the page
wakes, and in between (a minute after a round that brought something, up to ten when nothing
comes); the copy’s panel has **Get the original’s changes** (`forks.followParent`).

The copy reads the parent's log as anyone may read a public log: `openPublicLog`
(`@tendriller/core/log-public-reader`) calls the parent's `/_tendril/log/<method>` across origins
with credentials omitted, as a Chronolog session with a throwaway device key that never joins. The
session verifies the genesis against the log id, every anchor statement against the signers the genesis names and
every fact's signature, so the parent's host can hold back later commands but cannot alter or
forge one. The copy then imports the family commands after its place, as `page follow` does.

- The place is the device's (kept in its store from the copy's seed): another device of the
  copy's owner does not follow (`following: false`).
- Without **let this page's writers write in the copy**, only commands by authors the copy lets
  write get in; the others are counted as refused and passed.
- Merging a browser copy back runs from an agent workspace (`tendril page merge`).

Only public domains follow and merge: a private page's writes stay under its own keys, so its
copies are independent (the host answers `fork_follow_private`; a workspace copy,
`PAGE_FORK_FOLLOW_PRIVATE`). A page made with `--access read` or a `write` level has a public log, so its copies can follow it;
a private page cannot be opened to everyone (`ACCESS_PRIVATE_LOG`): publish a public copy of it instead.

## Announce a copy on its parent

A copy can be listed on its parent page: the browser panel's **List my copy on this page**, or
`tendril page fork … --announce [--description "…"]` (the agent's `forks/announce` route on the
parent). The parent lists its copies' ids, names, optional descriptions, `publicRead` flag, and
origins (`GET _tendril/forks`), never their keyed links: private copies still need access, while
copies created with **Make my fork public** (`publicRead: true`) open directly when clicked.
Chronolog Desktop mounts this panel as its built-in **🌿 Forks** gallery window. A page keeps its
256 latest announcements.

## Access

A copy is a new page: its creator owns it, and the source page's members, agents, invites and
key groups are not carried over (a following copy admits the parent's writers only with
`--keep-parent-writers`). Its declared groups come from the app (`tendril.json` "groups").
