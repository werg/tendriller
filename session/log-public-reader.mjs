// Reading a public page's log from anywhere: a copy that follows its parent, a clone of a page's
// source outside the workspace, a Tendril-page upstream. A public page's log serves its public
// domains to anyone (`pullAfter`, `getStatement` without a signed request) at the page's
// `/_tendril/log/<method>`, across origins and without cookies.
//
// The reader trusts nothing the host says. It is a Chronolog session on the log with a throwaway
// device key, which never joins: the session checks that the genesis hashes to the log id
// (`SESSION_GENESIS_MISMATCH`), every statement against the sequencer chain and every fact's
// signature, as a signed-out visitor's session does. A host can withhold what comes after; it
// cannot alter or forge what it serves.
//
// It starts from the newest checkpoint an owner or admin of the page claimed (checked against the
// sequencer's statements and the signed authority root) and fetches only what came after it
// (docs/VERIFIED_CHECKPOINTS.md). `checkpoints: { trust: 'none' }` replays from the genesis.
import { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity } from '@chronolog/peer-session/log-service';

const refused = (code, message) => Object.assign(new Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;

/**
 * Open the public log `logId` of the page at `pageUrl` (its public address, for example
 * `https://<id>.<pages>/`) and verify it up to the host's latest statement.
 *
 * Options: `fetch` (credentials are always omitted), `store` (a bytes store the reader keeps its
 * verified state in; default in memory), `sandbox` / `sqliteDriver` (to fold the log's programs,
 * as for `LogApplicationSession.open`), `checkpoints` (as for `LogApplicationSession.open`).
 *
 * Returns `{ logId, genesis, app, sync(), familyFacts(after, limit), releases(), close() }`:
 * - `app`: the read-only `LogApplicationSession` (`app.topic`, `app.session.settledCommands`, …).
 * - `sync()`: verify what came since; resolves once the reader holds the host's latest statement.
 * - `familyFacts(after, limit)`: the log's settled commands for its fork family after `after`, as
 *   `app.fetchFamilyFacts` (async; reaches before the reader's checkpoint by fetching).
 * - `releases()`: the page's settled releases (the authority's `releases` register), or `null`.
 */
export async function openPublicLog(pageUrl, logId, { fetch: doFetch = globalThis.fetch, store, sandbox, sqliteDriver, checkpoints } = {}) {
  if (!HEX64.test(logId ?? '')) throw refused('PUBLIC_LOG_ID_INVALID', 'A public log is named by its 64-hex log id.');
  const host = connectLogService(new URL('_tendril/log', pageUrl).href, {
    fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }),
    webSocket: false,
    // Pages of settled entries come from the page router's edge cache
    pullByGet: true,
  });
  const genesis = await host.genesisOf(logId);
  // The session verifies the genesis against the log id before it trusts a statement
  if (!genesis || genesis.logId !== logId) {
    throw refused('PUBLIC_LOG_GENESIS_MISMATCH', 'The page served a log that is not the one asked for.');
  }
  if (!genesis.domains.some(d => d.label === 'public')) throw refused('PUBLIC_LOG_PRIVATE', 'This page\'s log has no public domains to read.');
  const app = await LogApplicationSession.open({
    genesis, host, store: store ?? new MemoryBytesStore(),
    // A reader's own key: it never joins, writes or signs a request
    identity: createLogIdentity({}),
    syncIntervalMs: 0,
    ...(sandbox ? { sandbox } : {}),
    ...(sqliteDriver ? { sqliteDriver } : {}),
    ...(checkpoints ? { checkpoints } : {}),
  });
  const sync = () => app.sync();
  try { await sync(); } catch (error) { await app.close().catch(() => {}); throw error; }
  return {
    logId, genesis, app, sync,
    familyFacts: (after = {}, limit = 256) => app.fetchFamilyFacts(after, limit),
    releases: () => app.session.authority?.latest().registers.releases ?? null,
    close: () => app.close(),
  };
}
