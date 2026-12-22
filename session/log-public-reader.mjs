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
import { domainLabel } from './log-primitives.mjs';
import { LogApplicationSession, MemoryBytesStore, connectLogService, createLogIdentity } from '@chronolog/peer-session/log-service';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} PageSession */
/** @typedef {import('./log-primitives.mjs').DomainLogGenesis} DomainLogGenesis */
/** @typedef {import('./log-primitives.mjs').AuthorityRegisters} AuthorityRegisters */
/** @typedef {Parameters<typeof LogApplicationSession.open>[0]} OpenOptions */
/** @typedef {NonNullable<Parameters<PageSession['fetchFamilyFacts']>[0]>} FamilyPlace How far into each domain of a fork family's log a reader is. */
/**
 * What a public page's log is read with.
 * @typedef {object} PublicLogOptions
 * @property {typeof fetch} [fetch] Credentials are always omitted.
 * @property {OpenOptions['store']} [store] Where the reader keeps its verified state (default in memory).
 * @property {OpenOptions['sandbox']} [sandbox]
 * @property {OpenOptions['builtins']} [builtins]
 * @property {OpenOptions['checkpoints']} [checkpoints] As for `LogApplicationSession.open`: `{ trust: 'none' }` replays from the
 *   genesis instead of starting from a checkpoint.
 */
/**
 * A public page's log, read without joining and verified as a signed-out visitor's session verifies it.
 * @typedef {object} PublicLogReader
 * @property {string} logId
 * @property {DomainLogGenesis} genesis
 * @property {PageSession} app The read-only session: `app.topic`, `app.session.finalCommands`, …
 * @property {() => Promise<void>} sync Verify what came since; resolves once the reader holds what the host served.
 * @property {(after?: FamilyPlace, limit?: number) => ReturnType<PageSession['fetchFamilyFacts']>} familyFacts The log's settled commands
 *   for its fork family after `after`, as signed (`app.fetchFamilyFacts`: reaches before the reader's checkpoint).
 * @property {() => AuthorityRegisters['releases'] | null} releases The page's settled releases (the authority's `releases` register), or null before any.
 * @property {() => Promise<void>} close
 */

const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const HEX64 = /^[0-9a-f]{64}$/u;

/**
 * Open the public log `logId` of the page at `pageUrl` (its public address, for example
 * `https://<id>.<pages>/`) and verify what the host holds of it.
 *
 * Options: `fetch` (credentials are always omitted), `store` (a bytes store the reader keeps its
 * verified state in; default in memory), `sandbox` / `builtins` (to fold the log's programs,
 * as for `LogApplicationSession.open`), `checkpoints` (as for `LogApplicationSession.open`).
 *
 * Returns `{ logId, genesis, app, sync(), familyFacts(after, limit), releases(), close() }`:
 * - `app`: the read-only `LogApplicationSession` (`app.topic`, `app.session.finalCommands`, …).
 * - `sync()`: verify what came since; resolves once the reader holds what the host held when asked.
 * - `familyFacts(after, limit)`: the log's final commands for its fork family after `after`, as
 *   `app.fetchFamilyFacts` (async; reaches before the reader's checkpoint by fetching).
 * - `releases()`: the page's final releases (the authority's `releases` register), or `null`.
 * @param {string | URL} pageUrl
 * @param {string} logId
 * @param {PublicLogOptions} [options]
 * @returns {Promise<PublicLogReader>}
 */
export async function openPublicLog(pageUrl, logId, { fetch: doFetch = globalThis.fetch, store, sandbox, builtins, checkpoints } = {}) {
  if (!HEX64.test(logId ?? '')) throw refused('PUBLIC_LOG_ID_INVALID', 'A public log is named by its 64-hex log id.');
  const host = connectLogService(new URL('_tendril/log', pageUrl).href, {
    fetch: (input, init = {}) => doFetch(input, { ...init, credentials: 'omit', cache: 'no-store' }),
    signals: false,
  });
  const genesis = await host.genesisOf(logId);
  // The session verifies the genesis against the log id before it trusts a fact or anchor
  if (!genesis || genesis.logId !== logId) {
    throw refused('PUBLIC_LOG_GENESIS_MISMATCH', 'The page served a log that is not the one asked for.');
  }
  if (!genesis.domains.some(d => domainLabel(d) === 'public')) throw refused('PUBLIC_LOG_PRIVATE', 'This page\'s log has no public domains to read.');
  const app = await LogApplicationSession.open({
    genesis, host, store: store ?? new MemoryBytesStore(),
    // A reader's own key: it never joins, writes or signs a request
    identity: createLogIdentity({}),
    syncIntervalMs: 0,
    ...(sandbox ? { sandbox } : {}),
    ...(builtins ? { builtins } : {}),
    ...(checkpoints ? { checkpoints } : {}),
  });
  // A reader reads: its sync waits for the checkpoint it starts from too (`caughtUp`)
  const sync = () => app.caughtUp();
  try { await sync(); } catch (error) { await app.close().catch(() => {}); throw error; }
  return {
    logId, genesis, app, sync,
    familyFacts: (after = {}, limit = 256) => app.fetchFamilyFacts(after, limit),
    releases: () => app.session.authority?.latest().registers.releases ?? null,
    close: () => app.close(),
  };
}
