// A page's reducer sandbox before QuickJS is there: a log opens while the module and its WASM are
// still coming, and only the first reducer call waits for them.
import type { createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import type { ReducerSandbox } from '@chronolog/peer-session';
import type { QuickJsSandbox } from '@chronolog/peer-session/sandbox';

/** `load`, run once: what it brought stays, and a failure is forgotten, so the next call tries again. */
export function loadedOnce<T>(load: () => Promise<T>): () => Promise<T> {
  let loading: Promise<T> | null = null;
  return () => loading ??= load().catch((error: unknown) => {
    loading = null;
    throw error;
  });
}

export function createLazySandbox<B extends ReturnType<typeof createBuiltinRuntime>>(
  loadReal: () => Promise<QuickJsSandbox>,
  builtins: B,
): ReducerSandbox & { readonly builtins: B; readonly resolve: () => Promise<QuickJsSandbox> } {
  let real: QuickJsSandbox | null = null;
  let isDisposed = false;
  const ensure = loadedOnce(async () => {
    const instance = await loadReal();
    if (isDisposed) { instance.dispose(); throw new Error('SANDBOX_DISPOSED'); }
    real = instance;
    return instance;
  });
  return {
    get sqliteBuiltinId() { return real?.sqliteBuiltinId ?? null; },
    get disposed() { return isDisposed || (real?.disposed ?? false); },
    builtins,
    resolve: ensure,
    async invoke(input) { return (await ensure()).invoke(input); },
    dispose() {
      isDisposed = true;
      if (real) real.dispose();
    },
  };
}
