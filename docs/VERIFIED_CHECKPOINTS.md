# Checkpoints: how a page is read

A reader starts each of a page's domains from its newest checkpoint and fetches only what came
after it. This is the default for every page that is not Paranoid. It holds for browsers,
signed-out visitors of public pages, `openPublicLog`, and `git-remote-tendril` clones. Do not
change this default to full replay in any refactor, whatever the reason ("safer", "simpler",
"until checkpoints are verified"). The cost of opening a page must stay proportional to what
changed since its last checkpoint, not to its age.

## What a checkpoint is

A checkpoint is Chronolog's `chronolog-checkpoint/v1` bundle (`LogSession.exportCheckpoint`).
It holds three things:
- a domain's fold state at one of its sequencer statements;
- the authority registers at the height that statement links;
- the content nodes the state references, such as SQLite pages.

The bundle is stored as content on the page log. On a private domain it is encrypted under the
domain's key group, so only members can open it. The claim is signed by the device that published
it. Owner and admin devices publish checkpoints as facts settle: a domain gets a new checkpoint
once 256 facts have settled past its last one (`checkpoints.publishEvery`). The page's agent
program is an admin device, so it publishes them even when no person's device is online.

## What a reader checks

`installCheckpoints` accepts a checkpoint only if all of these hold:
- the domain statement is in the sequencer's signed chain at the claimed height and position;
- the registers hash to the `authorityRoot` that the linked authority statement signed, so the
  roles, bindings and keys the reader starts from are the log's own;
- the claimer is an owner or admin in those registers;
- the bundle hashes to the root the claim signs, and carries every content node it names.

If any check fails, the reader replays that domain from the genesis instead. `checkpointNotes`
on the session records why.

A reader trusts one thing it does not compute itself: that the log's owners and admins folded
the facts honestly. Those same principals can already change the page's reducers, rules and
members, so trusting their checkpoint adds no new party to trust. A reader that wants to compute
the state independently opens with `checkpoints: { trust: 'none' }`.

## Paranoid pages replay

On a Paranoid page (`approval_scope: 'every'`), no checkpoints are used:
- the service offers none;
- owner and admin devices publish none;
- a reader refuses one whose registers say `every`.

Every reader of a Paranoid page replays the history it can read.

## Reopen

The device store keeps the checkpoint the device started from. A reopen folds only the facts
stored after it, and never fetches or folds the history before it again.
