# Checkpoints: how a page is read

A reader starts each of a page's domains from its newest checkpoint and fetches only what came
after it. This is the default for every page that is not Paranoid. It holds for browsers,
signed-out visitors of public pages, `openPublicLog`, and `git-remote-tendril` clones. Do not
change this default to full replay in any refactor, whatever the reason ("safer", "simpler",
"until checkpoints are verified"). The cost of opening a page must stay proportional to what
changed since its last checkpoint, not to its age.

## What a checkpoint is

A `LogCheckpointClaim` signs the state root of a `chronolog-log-checkpoint/v2` bundle (`LogSession.exportCheckpoint`). The bundle records:
- a domain's final fold through its final cut `throughMs`, an author time sealed by the log's anchor statements (see [time and finality](TIME_AND_FINALITY.md));
- the number of facts the fold applied;
- referenced content such as SQLite pages. Large immutable public nodes may be fetched lazily from CAS.

The bundle is stored as content on the page log. On a private domain it is encrypted under the
domain's key group, so only members can open it. The claim is signed by the device that published
it. Owner and admin devices publish checkpoints as facts become final: a domain gets a new checkpoint
once 256 facts have become final past its last one (`checkpoints.publishEvery`), subject to the page opener’s minimum interval (five minutes by default). The Node page agent sets a shorter interval of 64. As an admin device it can publish even when no person’s device is online. After an encrypted publication on an ordinary private log, the CLI also checks for domains at least 64 final entries past their checkpoint. An unavailable checkpoint does not invalidate a successful publication.

## What a reader checks

`installCheckpoints` accepts a checkpoint only if all of these hold:
- the signed claim names this log and domain, the state root and the bundle's exact cut;
- the cut is inside the authority's final prefix as this reader's own anchor statements show, so no later authority fact can change who could sign it;
- the claimer is an owner or admin in the final authority at that cut;
- the bundle hashes to the root the claim signs, and carries every content node it names.

If any check fails, the reader replays that domain from the genesis instead. `checkpointNotes`
on the session records why.

A reader trusts one thing it does not compute itself: that the log's owners and admins folded
the facts honestly. Those same principals can already change the page's reducers, rules and
members, so trusting their checkpoint adds no new party to trust. A reader that wants to compute
the state independently opens with `checkpoints: { trust: 'none' }`.

## Paranoid pages replay

On a Paranoid page (`approvesNewcomers: 'every'`), no checkpoints are used:
- the service offers none;
- owner and admin devices publish none;
- a reader refuses one whose registers say `every`.

Every reader of a Paranoid page replays the history it can read.

## Nothing sorts before the checkpoint

`throughMs` is a final cut in author time. A fact dated at or before a final cut that no signer took within the window is refused as `late`, so nothing new can sort before a checkpoint's cut and the saved fold never has to be rewound.

## How much history the service keeps

The Worker stores signed facts and their bodies in R2; it does not store writes as rows in the page object. The `auto` policy may prune old bodies a checkpoint covers: a newer checkpoint must advance past the previous one, the body must be covered by the previous cut and old enough (30 days by default), and the domain must have reached its minimum entry count (default 10,000). Pruning is batched.

Retention preserves authority history, family facts needed by following forks, and Paranoid history. `all` disables checkpoint-driven pruning.

A reader that comes back after the content it had not read was dropped gets `HISTORY_PRUNED` and
starts that part of the page again from the newest checkpoint. Its own unsent writes are kept. A
device that did this no longer holds the full history, so it cannot rebuild the service's copy
(`restoreHost`).

Set it with `tendril page retention <slug> all|auto [--min-age-days N] [--min-entries N]` (MCP
`page_retention`). It is an authority register, so a quorum can gate it.

## Reopen

The device store keeps the checkpoint the device started from. A reopen folds only the facts
stored after it unless an invalidation requires a replay.
