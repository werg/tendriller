// Binding diagnostics for an application participant: which of a page's declared topics its log
// does not have. A page log's read view names every active topic (`view.topics`).

interface BindingView {
  readonly topics?: unknown;
  release?(): unknown;
}

/**
 * Return the topics the page's log does not have, or [] if the backend cannot tell.
 */
export async function missingReducerBindings(
  backend: { readView?(): unknown } | null | undefined,
  topics: readonly string[],
): Promise<string[]> {
  let view: BindingView | null | undefined;
  try {
    view = (await backend?.readView?.()) as BindingView | null | undefined;
  } catch {
    return [];
  }
  try {
    if (!Array.isArray(view?.topics)) return [];
    const bound = new Set<unknown>(view.topics);
    return topics.filter((name) => !bound.has(name));
  } finally {
    try {
      await view?.release?.();
    } catch {
      /* an already-released view needs no further cleanup */
    }
  }
}
