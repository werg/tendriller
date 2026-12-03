# Fork pages and merge selected changes

A page fork is a real Chronolog descendant with its own page URL, publication,
owner policy and encryption keys. Its identity is the original log hash followed
by a Merkle chain of signed branch origins. The origin can rewrite state, including
control policy. Tendriller preserves the application and resets page ownership,
publication authority and envelope keys for the new page.

| Kind | Initial application state | Later parent operations |
| --- | --- | --- |
| Copy state (`closed`, the default) | A pinned state replay derivation over exact history, followed by the signed branch rewrite. | Require an explicit import grant. |
| Copy state and allow parent updates (`open`) | The same checkpoint and rewritten branch state. | Remain eligible under the child's admission policy when delivered. They run against the child state under its author permissions and reducer guards. |

Following the parent is separate from the initial state copy. Both modes begin
from the same exact checkpoint; covered parent operations are not applied twice.
Later parent operations run under the branch’s rewritten state and rules. The
UI and CLI do not install a background subscription between page URLs. Deliver
later history explicitly with `followParent(parent, child)`. It relays only
operations whose author is a writer or administrator in the parent's *current*
membership: an author the parent has removed since the fork is dropped, even when
the fork copied them as a writer. The source checkpoint
identifies exactly which history produced the initial state, rather than asserting
that every possible parent operation has been discovered.

Use a blueprint or dashboard **Remix** for an app's code and empty schema. Use a
page fork for application data and verifiable ancestry.

## Fork in the browser

The Notes, Inventory, Knowledge, Session and Call starter pages include a
**Forks and branches** panel. Open the source as its signed-in page owner, enter a
name, then choose **Copy current data** or **Start clean (keep app and source)**
under **Starting data**. **Parent changes** defaults to **Independent copy**;
choosing **Copy that can receive this page’s later changes** requires current
data and disables the clean choice. Select **Fork this page**.
Allowing parent updates changes admission policy; an authorized participant still
delivers each later update explicitly. The choice does not start live synchronization.
The new page opens in another tab. Keep both tabs open until the panel confirms
completion. The optional community notice is submitted only after the child has
initialized successfully.

The host allocates a page and copies the source's published public UI. The new
page's browser Worker creates its own signing and wrap keys. The source Worker
prepares a branch whose owner is that new device, retains the exact private
package, and encrypts the package for the recipient. On modern private pages,
the package also carries the selected encrypted reducer bindings, readable
private UI files and verified Git source objects. Window messages carry only
public keys, identifiers and recipient-encrypted bytes. The target Worker opens
the package, installs fresh group keys, restores source history under its own
content keys, re-encrypts private UI files, signs its copied UI publication and
initializes the host. Plaintext application state and private keys remain in the
Workers and their device stores.

Allocation and transfer retain a stable request identity. If a reply is lost,
select **Retry this copy** from the source panel, with the same target browser
profile. The page name, starting data, mode, recipient device and exact signed
branch cannot be changed during that retry. The panel displays and locks the
retained choices, including after a source-page reload. An uncertain or restored
request remains retry-only even if a later attempt fails during preparation.
For a fresh request rejected before any transfer because inherited attachments
need re-encryption or hidden private topics cannot follow, **Choose a different
copy** explicitly unlocks a new request. Choose clean or independent copying as
appropriate. The previously allocated page remains; this action does not delete it.
If the target device's private storage was removed before completion, start a
new explicit fork through another fork entry point; the old recipient-encrypted
package cannot be reassigned, and the retained panel request remains unchanged.

On a private page, the signed-in owner can allocate a browser fork. On a public,
unencrypted page with open read access, a signed-in visitor can create their own
copy. Every fork chooses one starter: `state` (copy the current state, the
default), `clean` (keep the source and reducer bindings, reset application state)
or `follow` (copy state and admit later parent operations; exactly the open mode).
A closed copy (`state` or `clean`) is an encrypted log. A following fork keeps the
parent log's encryption mode so it can accept original signed operations.
Hidden private reducer topics currently support closed state and clean copies.
Following them is rejected with `BRANCH_PRIVATE_FOLLOW_REQUIRES_TARGET_POLICY`:
their names cannot be placed in the public admission allowlist. Publicly named
application topics retain the existing explicit follow behavior.

A fork's lifetime is `ad_hoc` (an ordinary page) or `ephemeral` (a 24-hour tryout,
closed only). A tryout takes a free active-page slot; it never archives your
other pages to make room, so a full plan refuses the tryout instead. The host
deletes a tryout at its expiry, also when it is archived. **Keep** (the dashboard,
the page's starter bar, `POST /api/agent/pages/<id>/keep`, or the `keep` bulk
action) makes it resident in place, in the active slot it already holds; only the
resident-page limit applies (409 `quota_exceeded`). Pinning a tryout keeps it.
The service's `/fork?from=<id>[&lifetime=ephemeral]` confirmation and the
dashboard's **Fork** copy only the published app files, by content hash. Use the
browser fork flow to transfer state and source history. See
[Self-hosted source](SELF_HOSTED_SOURCE.md).

## Fork from an agent workspace

Keep the source page open in `tendril agent run`, then run:

```sh
tendril page fork notes notes-experiment --name "Notes experiment"
```

The command creates the target, prepares the branch, initializes its keys and
host controls, copies authored source or the template instance, builds with the
new configuration, and publishes. The result includes its page URL, root hash,
parent hash, origin hash and child hash. The resident agent opens the initialized
child and can admit the owner's browser with the child's keys.

| Option | Behavior |
| --- | --- |
| Default | A closed fork based on an exact state replay derivation. |
| `--clean` | A closed copy that keeps the source and reducer bindings and resets application state. |
| `--follow-parent` | Copy the same checkpointed state and also admit later parent operations under the child’s rules. |
| `--keep-parent-writers` | With `--follow-parent`, explicitly grant current parent contributors writer-only roles. Needs an administrator of the source. |
| `--announce` | Submit a branch notice in the parent after the child initializes. |
| `--no-publish` | Prepare the child and local source; publish later with `tendril page publish NEW-SLUG`. |

The exact private intent is retained before initialization. Repeat the same
source, target, name and options after a lost reply. A conflicting target,
changed intent, source-file conflict or damaged package is an error. Retrying
never chooses another page or regenerates a different signed branch.

## Access and private state

Tendriller gives the destination creator its own owner permissions. Parent-target
admission does not grant source authors roles. To keep current source contributors
as writers, explicitly select that checkbox in the browser or pass
`--keep-parent-writers` alongside `--follow-parent`. Only an administrator of the
source (its owner) can make this choice; the host refuses it for a visitor's copy
and `forkPage` refuses it for a non-administrator device. This preserves scopes and
expiry, without granting child readership, administration, publication authority
or wrap keys. Otherwise only explicitly configured destination members can write.
New parent contributors need an explicit child role before their operations apply.
Destination roles and reducer guards are always checked.

Every envelope group starts with fresh child keys. Private app state is committed
as ciphertext bootstrap data. Later parent operations delivered to an open branch
are rewrapped under child keys, while the original signed target, group and epoch
remain verifiable. Transport encryption does not change an operation’s meaning
or make the host its author.

Opaque recipient-sealed fields, private-group cells and encrypted content retain
their original cryptographic scopes. Their existing recipients keep their rights
where the original keyboxes and content are available. A new child reader does
not automatically receive the keys to these separately protected source fields.
Private group grants remain explicit.

Host initialization receives the public genesis, bounded public controls and
public CAS only. Private CAS, plaintext history and all epoch keys stay in the
device store. Normal authorized participant sync transfers application data.
Never publish the private fork or merge records under `.tendriller/` as page files
or add them to source control.

## Copy state and its resources

The destination origin supplies its own controls and permissions. The selected
application topics, their exact reducer imports and reachable CAS data form the
copy. Supplying `topics` to `createPageFork` selects a subset. Independent
destination reducers may be supplied through Chronolog's lower-level `origin`
option. Source authors gain no destination permissions from provenance alone.
Application bindings in `chronolog.reducers.<group>` and their private seals are
selected from the same captured revision, filtered to the requested topics and
retained in encrypted child metadata. Omitted private bindings and code stay out
of the copy. A clean fork keeps these bindings and seals while resetting their
application state.

Bound `chronolog/source:sourceRepo` topics are restored through verified Git
export/import. The transfer includes the refs and reachable commit, tree, blob
and tag objects; the destination writes new content references under its own
keys while preserving every Git SHA. Its SQL source index is rebuilt as child
operations, and source changes subsequently use the page's Git remotes and merge
workflow. Parent source-index operations are not placed in the fork's follow
allowlist. This applies to both state and clean copies.

Private UI releases are copied by default for all-topic page forks. An explicit
topic subset omits them unless `copyPrivatePublications: true` is requested;
then only the selected groups' releases are included. Each selected current
release is decrypted on the source, retained inside the encrypted handoff, and
published under fresh child keys. Branch names and the group's default branch
are retained; publication authority comes from the child. These first-publication
intents retain their operation identity and opaque retention key, so a lost reply
does not create another release. A browser handoff is bounded to 8 MiB / 32 UI
releases, 8 MiB / 8192 Git objects in total and 256 refs per source repository, within the
private transfer record's overall 32 MiB limit. Oversized transfers fail before
host initialization; export/import larger repositories separately or use an
agent workspace to rebuild the UI. The CLI rebuilds its UI instead of embedding
the UI files in the fork package.

Application state must contain the information needed for future transitions.
Chronolog also copies an explicit execution-state context: small operation
receipts, topic revisions and author heads used by guards. The default projection
retains a receipt only when all of its touched topics were copied unchanged.
Selecting part of an atomic change does not claim its full effect was copied.
Lower-level `session.fork({ execution: 'reset' })` starts fresh guard context;
both modes retain applicable effect coverage so later synchronization cannot
apply already copied effects again. These indexes are committed state, not a
hidden source operation stream, and private indexes remain encrypted.
Emitted events are useful for notifications and read-side inspection; a view
that needs to survive a state copy should retain its durable data in a topic.
The Session and Call starter feeds use the SQL-backed `retained-feed.mjs`
helper, so copied chat, receipts, participant names and saved transcripts remain
queryable without replaying parent operations.

Resource references inside opaque SQL cells need an application declaration.
An application can expose a `forkResources` query accepting `{ topics: string[] }`
and returning canonical `cas:sha256-…` references for resources reachable from
those selected topics. `createPageFork` discovers this query, verifies that its
result came from the same state root as the copied view, and transfers only the
declared reachable graphs. Notes declares photos referenced by current notes;
Session and Call declare retained chat attachments. Deleted or unrelated
historical resource graphs are not copied. Code using the lower-level SDK can
also pass an explicit `resourceRoots` array. Missing selected resource bytes
must be obtained from a source participant before a complete copy can finish.
Encrypted attachments keep their original recipient scope. A copy made with
the same workspace identity can keep reading content it already had access to.
A fresh browser recipient does not receive source epoch keys; declared encrypted
resource graphs and references nested directly in selected JSON state therefore fail with `PAGE_FORK_RESOURCE_REKEY_REQUIRED` instead
of producing unreadable attachments. Choose a clean copy or implement an explicit
application migration that re-encrypts selected objects and rewrites their
references. Fresh-recipient resource validation is bounded to 8 MiB and 8192 CAS
objects, including selected SQLite graph bytes; opaque cells still require
`forkResources`. Row-level sealed values retain their own original access policy.

The exact source-history commitment is audit provenance. It does not authorize
replaying that history over the destination's state or substituting parent
permissions for the destination's rules. Chronolog's explicit execution state
and checkpoint profile supply the minimal state needed by replay and admission.

## Register and review branches

New pages have the standard branch registry. To enable it explicitly on a page
whose controls do not yet bind it, use the panel's **Enable branch announcements**
action or:

```sh
tendril --page notes branches enable --operation enable-branches-v1 --wait materialized
tendril page fork notes notes-experiment --name "Notes experiment" --announce
tendril --page notes branches status
```

`enable` installs the standard branch reducer and its state-sensitive target
policy. Custom admission modules remain responsible for their
`authorizeLogTarget` hook. If source state changes between preparation and the
fork's state-root fence, creation reports a stale-source error for review/retry.

A branch announcement identifies the child, parent, origin hash, label and
announcing member. It grants no import authority. Administrators can approve
exact original operation hashes, include future application operations from a
registered child, or close that inclusion. Sharing a root is not an authorization
rule by itself.

## Cherry-pick and merge atomically

Review source hashes and simulate one complete inclusion against the destination:

```sh
tendril page merge notes-experiment notes --dry-run
```

The preview verifies original signatures, lists stable ids, hashes, signers,
author times and topics, transfers only the selected history's reachable CAS
closure, and runs the destination's actual admission rules and reducers. It
reports the before revision, accepted/rejected outcome and affected topics.
Previewing authors no log operation and imports none of the source's history into
the destination (`mergePages(source, target, { dryRun: true })`). An unapproved
selection can therefore correctly preview as rejected.

Approve and merge two exact original operations from an announced child:

```sh
tendril --page notes branches select CHILD_LOG_HASH \
  --operations OP_HASH_ONE,OP_HASH_TWO --operation approve-notes-changes --wait materialized
tendril page merge notes-experiment notes \
  --operations OP_HASH_ONE,OP_HASH_TWO --operation import-notes-changes
```

A single hash is a cherry-pick. Omitting `--operations` captures the source's
currently exportable local application operations. A merge is **one atomic
history inclusion** at the destination: all selected changes apply together, or
none applies. A failing guard cannot leave a partially applied selection. The
per-source receipts identify the same destination operation and aggregate outcome.

Every merge needs a stable `--operation` id. The CLI retains the exact signed
selection and selected CAS closure before submission. Retrying cannot add later
source edits. Use another id for another merge. Future source changes require
another delivery, even when policy already permits them.

Persistent admission is a separate choice:

```sh
tendril --page notes branches include CHILD_LOG_HASH --operation include-notes-branch --wait materialized
tendril page merge notes-experiment notes --operation merge-notes-branch-current
tendril --page notes branches close CHILD_LOG_HASH --operation stop-notes-branch --wait materialized
```

`close` blocks subsequent imports; it does not undo accepted changes. Chronolog's
canonical replay can revise outcomes when earlier signed history arrives.
Imports preserve original signed source identities. Destination author roles and
reducers still apply, and registry grants exclude `$` control changes.

The hosted control transport classifies a public history inclusion from its
verified selected source leaves. A control-only inclusion is replayed by the
host; an application-only inclusion on a public page is relayed to participants.
An inclusion that mixes application and control updates is refused at this host
boundary, because the host cannot project part of an atomic operation into its
control replica. Missing manifest nodes are requested before classification.
The fork and merge tools select application operations by default.

For a closed child importing its parent, configure `session.setLogTargets` with
an explicit parent source rule, such as `{logId, importsOnly: true, opIds}`. A
parent is not registered as a descendant of its own child.

## Public APIs and custom pages

`@tendriller/core/branches` exports:

| API | Purpose |
| --- | --- |
| `forkPage(source, target, {mode, starter, keepParentWriters, label, topics, transport})` | The fork: one policy (starter `state`/`clean`/`follow`, closed copies encrypted, parent writers only by a source administrator) over the destination's public identity `{publicKey, wrapKey, pqWrapKey?, hostKey, accounts, paranoidRequired?, subject?}`. Returns the private prepared branch, or `transport.deliver(prepared)`. The browser handoff and the CLI are its transports. |
| `followParent(parent, child, {opIds})` | Relay later parent operations to a following fork, dropping authors the parent no longer admits as writers. Returns `{followed, dropped}`. |
| `mergePages(source, target, {opIds, dryRun, operationId, selection})` | One atomic merge of selected source operations; `dryRun` simulates and writes nothing to the target. `selection` reuses a retained `previewPageMerge` result. |
| `createPageFork(source, options)` | The lower-level primitive under `forkPage`. |
| `validatePageFork(prepared)` | Verify the exact signed lineage and retained keys. |
| `encodePageFork` / `decodePageFork` | Canonical private transfer package; encrypt for a recipient before transmitting it. |
| `initializePageForkSource(session, prepared)` | Restore the retained verified source graph with child content keys and exact retry identities. |
| `initializePageForkPublications(session, prepared)` | Re-encrypt and publish the retained private UI with child keys, preserving exact retries. |
| `initializePageFork({store, peers, applicationId, prepared, publicOps, casNodes})` | Retain exact target bytes and freshly authored key/publication CAS, initialize with bounded public records and cache the confirmed genesis. |
| `describePageBranches(session)` | Return lineage, registry status and target policy. |
| `previewPageMerge(source, {opIds})` | Verify selected original operations and export their exact reachable history graph for destination preview/import. |

The CLI in `tools/cli/lib/page-branches.mjs` shows native composition. Create the
child session from the prepared bytes/CAS, call
`initializeBranchKeys(prepared.groupEpochKeys)`, `initializePageForkSource` and
`initializePageForkPublications`, then export facts for host initialization.
The copied application state already covers its source history; no historical
operations need reapplying. Close the temporary device before the resident agent opens it.
Host account access and Chronolog membership are separate authorities.

`@tendriller/core/browser-branches` supplies the concrete browser provider,
recipient Worker handoff and source Worker extensions. The authenticated host
allocation endpoint is `POST /_tendril/branches`, with
`{requestId, name, mode, announce, keepParentWriters, starter?, lifetime?}`. It
accepts no private state. Same-request retries return the same allocated
application identity; an uncertain dispatch is reconciled by that identity (an
indexed lookup) before any further allocation. Intents expire after 24 hours; a
page holds at most 256 open intents and 16 per account. The handoff's source
origin is always the page origin the host routed the request through, never a
caller-chosen header. The allocation runs outside the source page's authority
lock and copies the publication by content hash.

All starter templates mount this panel with the real provider:

```js
import { mountPageBranches } from './shared/helpers/branches-view.mjs';

const panel = mountPageBranches({
  root: document.querySelector('#branches'),
  session,
  configuration,
});
```

A custom app can replace `onFork(request)` and provide
`openSource(logId) -> {session, close()}` for reviewing readable source branches.
With that source opener, the panel supports exact-hash approval, atomic preview
and selected merge. Browser source discovery is explicit; a branch notice is not
a URL, a credential, or access to that source's private data. The built-in panels
provide fork creation, lineage and admission management; cross-page merge access
is supplied by a custom provider or the workspace CLI.

Chronolog's lower-level APIs include `fork`, `branchInfo`, `enableBranches`,
`registerBranch`, `setBranchStatus`, `setLogTargets`, `exportBranchOperations`,
`exportBranchHistory`, `previewBranchMerge`, `includeHistory`, `cherryPick` and
`mergeBranch`. Fork/history export over an owner attachment require its
`replication` capability; independently restricted attachments need that grant.
