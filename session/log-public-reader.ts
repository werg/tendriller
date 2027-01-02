// Reading a public page's log from anywhere: a copy that follows its parent, a clone of a page's
// source outside the workspace, a Tendril-page upstream. A public page's log serves its public
// domains to anyone (`pullAfter` without a signed request) at the page's
// `/_tendril/log/<method>`, across origins and without cookies.
//
// The reader trusts nothing the host says. It is a Chronolog session on the log with a throwaway
// device key, which never joins: the session checks that the genesis hashes to the log id
// (`SESSION_GENESIS_MISMATCH`), every fact's signature and every anchor statement against the
// signers the genesis names, as a signed-out visitor's session does. A host can withhold what comes
// after; it cannot alter, reorder or forge what it serves, nor make anything final.
//
// It starts from the newest checkpoint an owner or admin of the page claimed (checked against the
// authority at its time cut) and fetches only what came after it
// (docs/VERIFIED_CHECKPOINTS.md). `checkpoints: { trust: 'none' }` replays from the genesis.
import {
  LogApplicationSession,
  MemoryBytesStore,
  connectLogService,
  createLogIdentity,
} from '@chronolog/peer-session/log-service';
import {
  somePublic,
  type AuthorityRegisters,
  type DomainLogGenesis,
  type LogApplicationSession as PageSession,
} from './log-primitives.ts';

export type { AuthorityRegisters, DomainLogGenesis, PageSession };

type OpenOptions = Parameters<typeof LogApplicationSession.open>[0];

/** How far into each domain of a fork family's log a reader is. */
export type FamilyPlace = NonNullable<Parameters<PageSession['fetchFamilyFacts']>[0]>;

/** What a public page's log is read with. */
export interface PublicLogOptions {
  /** Credentials are always omitted. */
  readonly fetch?: typeof fetch;
  /** Where the reader keeps its verified state (default in memory). */
  readonly store?: OpenOptions['store'];
  readonly builtins?: OpenOptions['builtins'];
  /**
   * As for `LogApplicationSession.open`: `{ trust: 'none' }` replays from the
   * genesis instead of starting from a checkpoint.
   */
  readonly checkpoints?: OpenOptions['checkpoints'];
}

/**
 * A public page's log, read without joining and verified as a signed-out visitor's session verifies it.
 */
export interface PublicLogReader {
  readonly logId: string;
  readonly genesis: DomainLogGenesis;
  /** The read-only session: `app.topic`, `app.session.finalCommands`, … */
  readonly app: PageSession;
  /** Verify what came since; resolves once the reader holds what the host served, and throws `PUBLIC_LOG_UNREAD` if the host gave no whole answer. */
  sync(): Promise<void>;
  /**
   * The log's settled commands for its fork family after `after`, as signed
   * (`app.fetchFamilyFacts`: reaches before the reader's checkpoint).
   */
  familyFacts(after?: FamilyPlace, limit?: number): ReturnType<PageSession['fetchFamilyFacts']>;
  /** The page's settled releases (the authority's `releases` register), or null before any. */
  releases(): AuthorityRegisters['releases'] | null;
  close(): Promise<void>;
}

const refused = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;

/**
 * Open the public log `logId` of the page at `pageUrl` (its public address, for example
 * `https://<id>.<pages>/`) and verify what the host holds of it.
 */
export async function openPublicLog(
  pageUrl: string | URL,
  logId: string,
  { fetch: doFetch = globalThis.fetch, store, builtins, checkpoints }: PublicLogOptions = {},
): Promise<PublicLogReader> {
  if (!HEX64.test(logId ?? '')) {
    throw refused('PUBLIC_LOG_ID_INVALID', 'A public log is named by its 64-hex log id.');
  }
  const host = connectLogService(new URL('_tendril/log', pageUrl).href, {
    fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }),
    signals: false,
  });
  const genesis = await host.genesisOf(logId);
  // The session verifies the genesis against the log id before it trusts a fact or anchor
  if (!genesis || genesis.logId !== logId) {
    throw refused('PUBLIC_LOG_GENESIS_MISMATCH', 'The page served a log that is not the one asked for.');
  }
  if (!somePublic(genesis)) {
    throw refused('PUBLIC_LOG_PRIVATE', "This page's log has no public domains to read.");
  }
  const app = await LogApplicationSession.open({
    genesis,
    host,
    store: store ?? new MemoryBytesStore(),
    // A reader's own key: it never joins, writes or signs a request
    identity: createLogIdentity({}),
    syncIntervalMs: 0,
    ...(builtins ? { builtins } : {}),
    ...(checkpoints ? { checkpoints } : {}),
  });
  // A reader reads: its sync waits for the checkpoint it starts from too (`caughtUp`). That never
  // throws, and a log nobody could fetch looks like an empty one. Only content that a program of
  // the page lacks everywhere (`CONTENT_MISSING`) leaves the log itself read.
  const sync = async (): Promise<void> => {
    await app.caughtUp();
    const failed = app.status.syncError;
    if (failed !== null && !failed.startsWith('CONTENT_MISSING:')) throw refused('PUBLIC_LOG_UNREAD', `The page's log could not be read: ${failed}`);
  };
  try {
    await sync();
  } catch (error) {
    await app.close().catch(() => {});
    throw error;
  }
  return {
    logId,
    genesis,
    app,
    sync,
    familyFacts: (after = {}, limit = 256) => app.fetchFamilyFacts(after, limit),
    releases: () => app.session.authority?.latest().registers.releases ?? null,
    close: () => app.close(),
  };
}
