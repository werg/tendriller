// Conflict inbox helpers over a `chronolog/sql` topic, and the opt-in finality hook for a genuine
// transaction (`confirmTransaction`). Pages show writes from `op.materialized()` and never wait
// for finality (docs/TIME_AND_FINALITY.md).

/**
 * Confirm one transaction that everyone must agree on before something irreversible happens (a
 * payment handed to an outside system, a unique name claim, an announced result). Not for saves,
 * edits or anything a page shows: those read `op.materialized()`.
 *
 * `onPending(local)` gets the local outcome at once, to show as pending; the promise resolves
 * with the final outcome once the page log's signer has anchored the write (minutes, by default),
 * or rejects on `signal`. `final.outcome` may differ from the local one: an earlier claim won.
 */
export async function confirmTransaction(op, { onPending, signal } = {}) {
  const local = await op.materialized();
  onPending?.(local);
  const final = await op.finalized({ signal });
  return { local, final, confirmed: final.outcome === 'accepted' };
}

/**
 * List unresolved assumption/precondition conflicts recorded in a chronolog/sql topic.
 */
export async function listUnresolvedConflicts(session, sqlTopic = 'db') {
  const res = await session.query(sqlTopic, { query: 'conflicts', arguments: { unresolvedOnly: true } });
  return Array.isArray(res?.conflicts) ? res.conflicts : [];
}

/**
 * Mark a conflict entry resolved after the user or agent accepts an alternative or dismisses it.
 */
export async function resolveConflictEntry(session, { sqlTopic = 'db', opId, resolution = 'resolved' }) {
  const op = await session.write(sqlTopic, 'resolveConflict', { command: 'resolveConflict', arguments: { opId, resolution } });
  const mat = await op.materialized();
  return { ok: mat.outcome === 'accepted', reason: mat.rejectionCode };
}
