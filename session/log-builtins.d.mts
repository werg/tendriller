// Heavy builtins a page's programs load on demand (see log-builtins.mjs).
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** A builtin someone waits on, as the tab shows it. */
export interface WaitedBuiltin {
  readonly builtin: 'chronolog:sqlite' | 'chronolog:machine' | string;
  /** For people: "SQL", "the Linux machine". */
  readonly label: string;
  readonly phase: 'fetching' | 'compiling' | 'failed';
  readonly loadedBytes: number;
  /** Null while any part's size is unknown. */
  readonly totalBytes: number | null;
  readonly error: string | null;
}

export interface BuiltinLoadState {
  readonly key: string;
  readonly kind: 'code' | 'content';
  readonly builtin: string;
  readonly label: string;
  readonly phase: 'idle' | 'fetching' | 'compiling' | 'ready' | 'failed';
  readonly loadedBytes: number;
  readonly totalBytes: number | null;
  readonly reason: 'required' | 'declared' | 'explicit' | 'recent' | null;
  readonly error: string | null;
}

export declare function waitedBuiltins(states: readonly BuiltinLoadState[], waited: Iterable<string>): WaitedBuiltin[];

export declare function watchWaitedBuiltins(runtime: LogApplicationSession['builtins'], options?: {
  readonly onChange?: (view: readonly WaitedBuiltin[]) => void;
  readonly sync?: () => unknown;
}): {
  state(): WaitedBuiltin[];
  retry(builtin: string): Promise<WaitedBuiltin[]>;
  close(): void;
};

export declare function builtinExtensions(app: LogApplicationSession): {
  readonly methods: Readonly<Record<string, (...args: any[]) => unknown>>;
  readonly access: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  subscribe(emit: (message: { readonly topic: 'builtins'; readonly state: readonly WaitedBuiltin[] }) => void): () => void;
  close(): void;
};
