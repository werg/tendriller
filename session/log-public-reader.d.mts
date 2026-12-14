import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { FamilyPlace } from './log-forks.mjs';

/** A public page's log, read without joining and verified as a signed-out visitor's session verifies it. */
export interface PublicLogReader {
  readonly logId: string;
  readonly genesis: { readonly logId: string; readonly domains: readonly { readonly domain: string; readonly privacy: { readonly content: 'public' | { readonly group: string } } }[] };
  /** The read-only session: `app.topic`, `app.session.finalCommands`, … */
  readonly app: LogApplicationSession;
  /** Verify what came since; resolves once the reader holds what the host served. */
  sync(): Promise<void>;
  /** The log's settled commands for its fork family after `after`, as signed (`app.fetchFamilyFacts`: reaches before the reader's checkpoint). */
  familyFacts(after?: FamilyPlace, limit?: number): Promise<{ readonly facts: readonly { readonly domain: string; readonly factId: string; readonly fact: unknown }[]; readonly next: FamilyPlace }>;
  /** The page's settled releases (the authority's `releases` register), or null before any. */
  releases(): unknown;
  close(): Promise<void>;
}
/**
 * Open the public log `logId` of the page at `pageUrl` (its public address) over its
 * `/_tendril/log/<method>` route, with credentials omitted, and verify it to the latest watermark.
 */
export declare function openPublicLog(pageUrl: string | URL, logId: string, options?: {
  readonly fetch?: typeof fetch;
  /** Where the reader keeps its verified state (default in memory). */
  readonly store?: unknown;
  readonly sandbox?: unknown;
  readonly builtins?: unknown;
  /** As for `LogApplicationSession.open`: `{ trust: 'none' }` replays from the genesis instead of starting from a checkpoint. */
  readonly checkpoints?: { readonly trust?: 'admins' | 'none'; readonly publishEvery?: number };
}): Promise<PublicLogReader>;
