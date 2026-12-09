// Conflict inbox helpers over a `chronolog/sql` topic. Whether a write is settled is
// `(await op.inspect()).finalized` on the page log.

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
