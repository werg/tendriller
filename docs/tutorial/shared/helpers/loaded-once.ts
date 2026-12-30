/** `load`, run once: what it brought stays, and a failure is forgotten, so the next call tries again. */
export function loadedOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | null = null;
  return () => loading ??= load().catch((error: unknown) => {
    loading = null;
    throw error;
  });
}
