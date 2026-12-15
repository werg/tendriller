import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

export interface PublicSourceSession {
  readonly content: { get(target: unknown, options?: unknown): Promise<Uint8Array | null>; put(...args: unknown[]): Promise<never> };
  query(topic: string, input: unknown): Promise<unknown>;
  readonly extensions: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
}

/** A public page's Git source, read without signing in: the read-only session `createSourceRepo` reads through. */
export declare function openPublicSource(pageUrl: string, options?: {
  /** Skip page discovery and open this exact log ID through the supplied page's log route. */
  readonly logId?: string;
  readonly fetch?: typeof fetch;
  readonly store?: unknown;
  readonly sandbox?: unknown;
  readonly builtins?: unknown;
  readonly checkpoints?: { readonly trust?: 'admins' | 'none' };
}): Promise<{ readonly logId: string; readonly app: LogApplicationSession; readonly session: PublicSourceSession; sync(): Promise<void>; close(): Promise<void> }>;
