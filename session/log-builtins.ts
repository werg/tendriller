// Heavy builtins a page's programs load on demand (`builtins.*` owner methods).
//
// Chronolog loads `chronolog:sqlite` (SQLite-CAS) and `chronolog:machine` (a machine's emulator and
// images) the first time a program needs one, or earlier when a hint asks (`app.builtins`, a
// `BuiltinRuntime`; docs/PERFORMANCE.md "Lazy builtins" in Chronolog). The tab shows a builtin only
// while someone waits on it: a fold or read needed it (a `required` load), so the page's state stops
// at that fact until it is ready. A prefetch nobody waits on (the log's declared bindings, the
// service's boot hint, recent use) is never shown, and neither is its failure: the next need tries
// again.

import type { LogApplicationSession, OwnerAccess } from './log-primitives.ts';

export type { LogApplicationSession, OwnerAccess };
export type BuiltinRuntime = LogApplicationSession['builtins'];
/** One part of a builtin as Chronolog loads it: its code, or content it reads. */
export type BuiltinLoadState = ReturnType<BuiltinRuntime['state']>[number];
export type ProvidedBuiltin = BuiltinLoadState['builtin'];

/** A builtin someone waits on, as the tab shows it. */
export interface WaitedBuiltin {
  readonly builtin: string;
  /** For people: "SQL", "the Linux machine". */
  readonly label: string;
  readonly phase: 'fetching' | 'compiling' | 'failed';
  readonly loadedBytes: number;
  /** Null while any part's size is unknown. */
  readonly totalBytes: number | null;
  readonly error: string | null;
}

export interface BuiltinsNotice {
  readonly topic: 'builtins';
  readonly state: readonly WaitedBuiltin[];
}

/** What the tab says while a builtin loads, in words a person reads. */
const LABELS: Readonly<Record<string, string>> = Object.freeze({
  'chronolog:sqlite': 'SQL',
  'chronolog:machine': 'the Linux machine',
});

/**
 * Builtins someone waits on, as the tab shows them: `{ builtin, label, phase, loadedBytes,
 * totalBytes, error }` with phase `fetching | compiling | failed`. Code and content of one builtin are
 * summed ("34 of 52 MB"); a content prefetch that was cancelled is not a failure.
 */
export function waitedBuiltins(states: readonly BuiltinLoadState[], waited: Iterable<string>): WaitedBuiltin[] {
  const view: WaitedBuiltin[] = [];
  for (const builtin of waited) {
    const parts = states.filter(
      (s) => s.builtin === builtin && !(s.kind === 'content' && s.phase === 'failed' && s.error === 'aborted'),
    );
    const failed = parts.find((s) => s.phase === 'failed');
    const phase = failed
      ? 'failed'
      : parts.some((s) => s.phase === 'fetching')
        ? 'fetching'
        : parts.some((s) => s.phase === 'compiling')
          ? 'compiling'
          : 'ready';
    if (phase === 'ready') continue;
    const loadedBytes = parts.reduce((n, s) => n + s.loadedBytes, 0);
    const totalBytes = parts.reduce<number | null>(
      (n, s) => (n === null || s.totalBytes === null ? null : n + s.totalBytes),
      0,
    );
    view.push(Object.freeze({ builtin, label: LABELS[builtin] ?? builtin, phase, loadedBytes, totalBytes, error: failed?.error ?? null }));
  }
  return view;
}

/**
 * Follow `runtime` (a Chronolog `BuiltinRuntime`): which builtins someone waits on and how far each
 * has loaded. `onChange(view)` is called when that changes. Returns `{ state(), retry(builtin), close() }`.
 */
export function watchWaitedBuiltins(
  runtime: BuiltinRuntime,
  { onChange = () => {}, sync = () => {} }: { onChange?: (view: readonly WaitedBuiltin[]) => void; sync?: () => unknown } = {},
) {
  const waited = new Set<ProvidedBuiltin>();
  let last = '[]';
  const update = (): WaitedBuiltin[] => {
    const states = runtime.state();
    // A load an invocation needed (`required`); a prefetch an invocation joined shows as a use
    for (const s of states) {
      if (s.kind === 'code' && s.reason === 'required' && s.phase !== 'ready' && s.phase !== 'idle') {
        waited.add(s.builtin);
      }
    }
    const view = waitedBuiltins(states, waited);
    // Ready: nobody waits on it any more
    for (const builtin of [...waited]) {
      if (!view.some((v) => v.builtin === builtin)) waited.delete(builtin);
    }
    const key = JSON.stringify(view);
    if (key !== last) {
      last = key;
      try {
        onChange(view);
      } catch {
        /* The listener's failure is its own. */
      }
    }
    return view;
  };
  const stopState = runtime.subscribe(update);
  const stopUse = runtime.onUse((builtin) => {
    if (runtime.ready(builtin) === undefined) {
      waited.add(builtin);
      update();
    }
  });
  // A load the session's first folds needed may have started before this watch
  update();
  return {
    state: () => waitedBuiltins(runtime.state(), waited),
    /** Load a builtin that failed again, then let the page's folds try the fact they stopped at. */
    async retry(name: string): Promise<WaitedBuiltin[]> {
      if (!Object.hasOwn(LABELS, name)) {
        throw Object.assign(Error(`Unknown builtin ${name}`), { code: 'BUILTIN_UNKNOWN' });
      }
      const builtin = name as ProvidedBuiltin;
      waited.add(builtin);
      update();
      await runtime.load(builtin);
      await sync();
      return update();
    },
    close(): void {
      stopState();
      stopUse();
    },
  };
}

/**
 * The `builtins.*` owner methods over a log application session's runtime (`app.builtins`):
 * `builtins.state` (what the tab shows), `builtins.retry(builtin)`, and pushes
 * `{ topic: 'builtins', state }` when that changes. `close()` stops following the runtime (a page
 * Worker's runtime outlives each session it opens).
 */
export function builtinExtensions(app: LogApplicationSession): {
  readonly methods: {
    readonly 'builtins.state'?: () => WaitedBuiltin[];
    readonly 'builtins.retry'?: (builtin: string) => Promise<WaitedBuiltin[]>;
  };
  readonly access: OwnerAccess;
  subscribe(emit: (message: BuiltinsNotice) => void): () => void;
  close(): void;
} {
  const runtime = app.builtins;
  if (!runtime || typeof runtime.subscribe !== 'function') {
    return { methods: {}, access: {}, subscribe: () => () => {}, close() {} };
  }
  const listeners = new Set<(message: BuiltinsNotice) => void>();
  const watch = watchWaitedBuiltins(runtime, {
    onChange: (view) => {
      for (const emit of listeners) emit({ topic: 'builtins', state: view });
    },
    sync: () => app.sync().catch(() => {}),
  });
  return {
    methods: {
      'builtins.state': () => watch.state(),
      'builtins.retry': (builtin) => watch.retry(builtin),
    },
    access: { 'builtins.state': 'read', 'builtins.retry': 'read' },
    subscribe(emit) {
      listeners.add(emit);
      return () => {
        listeners.delete(emit);
      };
    },
    close() {
      listeners.clear();
      watch.close();
    },
  };
}
