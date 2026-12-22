// Binding diagnostics for an application participant: which of a page's declared topics its log
// does not have. A page log's read view names every active topic (`view.topics`).

/**
 * Return the topics the page's log does not have, or [] if the backend cannot tell.
 * @param {{ readView?(): unknown } | null | undefined} backend
 * @param {readonly string[]} topics
 */
export async function missingReducerBindings(backend, topics) {
  /** @type {{ readonly topics?: unknown, release?(): unknown } | null | undefined} */
  let view;
  try { view = /** @type {typeof view} */ (await backend?.readView?.()); } catch { return []; }
  try {
    if (!Array.isArray(view?.topics)) return [];
    const bound = new Set(view.topics);
    return topics.filter(name => !bound.has(name));
  } finally {
    try { await view?.release?.(); } catch { /* an already-released view needs no further cleanup */ }
  }
}
