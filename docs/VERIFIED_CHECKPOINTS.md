# Independently verified checkpoints

Snapshot bundles are computation candidates, not authority. Their ML-DSA seals authenticate
who supplied the bytes and bind their contents. An administrator signature, quorum checkpoint,
history-admission frontier or matching output hash does not prove that the state follows from
its operations.

Every recipient replays the original signed operations under the pinned runtime and exact
evidence context before treating a snapshot as verified computation or using its control membership.
Non-paranoid browser sessions render candidate application data immediately and apply eligible local
edits over that provisional view. `status.presentation: 'provisional'` and the read revision's
`basis.state: 'provisional'` distinguish it; the UI says “Checking in background…” without blocking edits.
Reducers, source code, releases, permissions, keys, receipts, outgoing messages, derived exports and
checkpoints still use verified history. Paranoid sessions render verified state only. Executable tool descriptors stored in application
tables also require verified reads: `loadToolModule` retrieves the publisher-approved catalog entry
with `{ provisional: false }` before selecting code or configuring the tool bridge.

A mismatch discards the candidate presentation and rederives from original facts. Local drafts and
original signed edits are retained. The candidate never replaces the authoritative kernel, never
suppresses covered-history retrieval, and is never persisted as a verified live-view cache. Pending
bundles retain `status.snapshot` / `status.controlSnapshot: 'pending-verification'`.

The `snapshotTrust` setting and administrator/sample trust modes have been removed. There is
one computation-verification rule in all privacy modes. Actual proof-backed state support must
bind the complete program, inputs, coverage and dependencies. Qualified bounded records proofs
and historical authority guest receipts do not establish arbitrary QuickJS/SQL checkpoint
correctness or the semantics of the current pinned authority composition.

## Local reuse

In-process kernel frontiers carry an opaque locally verified capability. Remote bytes cannot
mint it. Serialized caches currently replay retained original facts before acceptance. A future
durable local verification receipt may avoid repeating that work, but must be owned by the local
store and bound to the exact runtime, source, inputs, state and evidence. It is never a remote
computation proof.

## Blind-host distribution and retention

Admitted writers may publish candidates; the blind host validates their signatures, coverage,
epoch and upload budgets before storing them. Delivery eligibility is separate from state
correctness. Paranoid mode disables optional hosted snapshot distribution.

The host archives original operations and their required CAS dependencies into content-addressed
segments. It may move bytes out of hot storage, but a checkpoint or inclusion frontier no longer
authorizes permanent deletion of the history needed for independent replay. Cold clients retrieve
covered history too. Missing original facts leave verification pending or unavailable; a sealed
state bundle is not a fallback.

The network-owning browser or agent may publish its independently materialized checkpoint after
an ordinary sync. Existing size, cadence and upload limits bound this optional distribution;
snapshot publication does not create its own network polling loop.
