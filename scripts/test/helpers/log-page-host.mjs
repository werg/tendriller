// The in-process page host the page log tests run against (scripts/test/log-page*.test.mjs):
// Chronolog's log service handler under `_tendril/log/*`, plus the host's `page` and `attest`
// routes, with a signed-in account per request.
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, decodeLogValue, encodeLogWire } from '@chronolog/peer-session/log-service';
import { openLogPage as openPage } from '../../../session/log-page.mjs';
import { findSourceCommit } from '../../../contract/source-commits.mjs';
import { homeSealSlot } from './home-seal.mjs';

// Windows short enough for finality within a test, long enough that a write pushed after its
// local fold still reaches the host's signer in time (a shorter window refuses it as late).
/** @typedef {import('../../../session/log-page.mjs').OpenedLogPage} Opened */
/**
 * A device as the tests read it: its session is `any`, as topic state, query answers and extension
 * results are whatever the page's reducers and extensions return.
 * @typedef {Omit<Opened, 'app'> & { app: any }} TestPage `app: any`: its methods depend on the test's definition
 */
/** @type {(options: Parameters<typeof openPage>[0]) => Promise<TestPage>} */
export const openLogPage = options => openPage({ settlement: { quietMs: 3_000, intervalMs: 20 }, ...options });

// A device that may admit seals the page keys to new members as soon as it folds their admission
// (Chronolog's delivery takes provisional admissions); syncing twice brings the keys back to the host
export const handKeys = async page => { await page.app.sync(); await page.app.sync(); };

export const BASE = 'https://page.test/';

/** The log service's store, keeping its keys so a test can read everything the host holds. */
export class RecordingStore extends MemoryBytesStore {
  seen = new Set();
  async put(key, bytes) { this.seen.add(key); return super.put(key, bytes); }
  async conditionalBatch(condition, changes, options) {
    const ok = await super.conditionalBatch(condition, changes, options);
    if (ok) for (const change of changes) if (change.value) this.seen.add(change.key);
    return ok;
  }
  /** Whether any value the host holds contains `text`. */
  async holds(text) {
    const needle = new TextEncoder().encode(text);
    for (const key of this.seen) {
      const value = await this.get(key);
      if (!value) continue;
      outer: for (let i = 0; i + needle.length <= value.length; i++) {
        for (let j = 0; j < needle.length; j++) if (value[i + j] !== needle[j]) continue outer;
        return true;
      }
    }
    return false;
  }
  /** Whether the host keeps anything under, or naming, the hash `hex` (a CAS node of it, or a reference to it). */
  async names(hex) {
    for (const key of this.seen) if (String(key).includes(hex)) return true;
    return this.holds(hex);
  }
}

export function pageHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity();
  const serviceStore = new RecordingStore();
  const service = new LogService({ identity, origins: origin => origin.endsWith('.test'), store: serviceStore });
  const host = { service, call: (method, args) => service[method](...args) };
  const handler = createLogServiceHandler(host, { prefix: '/_tendril/log' });
  let logId = null;
  const agents = new Set();
  // Agents granted `host:manage`: the host names them admins, every other agent a key courier
  const managers = new Set();
  // Email bindings of invites, and the invite a guest account came through (the service's invite route)
  const emailBindings = new Map();
  const invitedGuests = new Map();
  // The owner's Home inbox key (set by a test) and the page's Home seal the host keeps
  let homeInbox = null;
  const homeSeal = homeSealSlot();
  const commitIndex = new Map();
  const fetchAs = (account, /** @type {{ role?: string }} */ { role } = {}) => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    const request = new Request(url, init);
    if (url.pathname === '/_tendril/log/page') {
      // As server/src/log-service.ts: the genesis inline when the service holds the log
      let genesisWire;
      if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost: the device asks */ }
      return Response.json({ logId, ...(genesisWire ? { genesisWire } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: /** @type {const} */ ('host'), accountId: account, role: role ?? (account === owner ? 'owner' : account ? 'guest' : null),
        ...(account === owner ? { agents: [...agents].map(accountId => ({ accountId, role: managers.has(accountId) ? 'admin' : 'courier' })), homeInbox, homeSeal: homeSeal.hint() } : {}), ...(invitedGuests.has(account) ? { invite: invitedGuests.get(account) } : {}) });
    }
    if (url.pathname === '/_tendril/log/source-commit') {
      // As server/src/log-service.ts: one commit object of a public page's log
      const genesis = logId ? await service.heldGenesis(logId) : null;
      const found = genesis ? await findSourceCommit({ sha: url.searchParams.get('sha'), state: commitIndex, domains: genesis.domains.filter(d => d.privacy?.content === 'public').map(d => d.domain),
        pull: (domain, cursor, limit) => service.pullAfter(logId, domain, cursor, { limit }), entry: async (domain, factId) => (await service.entriesNamed(logId, domain, [factId])).entries[0] }) : { status: /** @type {const} */ ('missing') };
      if (found.status === 'found') return Response.json({ logId, sha: url.searchParams.get('sha'), raw: found.raw });
      return Response.json({ error: found.status }, { status: found.status === 'reading' ? 202 : 404 });
    }
    if (url.pathname === '/_tendril/log/home-seal') {
      if (request.method !== 'GET' && account !== owner) return Response.json({ error: 'forbidden' }, { status: 403 });
      return homeSeal.respond(request);
    }
    if (url.pathname === '/_tendril/log/invite-email') {
      if (account !== owner) return Response.json({ error: 'forbidden' }, { status: 403 });
      const { inviteId, email } = await request.json();
      emailBindings.set(inviteId, email);
      return Response.json({ inviteId, email, link: `https://service.test/invite/page/${inviteId}` });
    }
    if (url.pathname === '/_tendril/log/attest') {
      if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
      const { deviceHex } = await request.json();
      return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    if (url.pathname === '/_tendril/log/openLog' && account !== owner) return Response.json({ error: 'FORBIDDEN' }, { status: 403 });
    const res = await handler(await homeSeal.request(request));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      const body = /** @type {{ result?: { logId?: string } }} */ (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())));
      logId = body.result?.logId ?? logId;
    }
    return res;
  };
  // A granted agent asks through its page API: the same answers for account `agent:<id>`
  let claimedBy = null;
  const agentRoutes = agentId => ({
    pageInfo: async () => {
      let genesisWire;
      if (logId) try { genesisWire = encodeLogWire(await service.heldGenesis(logId)); } catch { /* lost: the device asks */ }
      return { logId, ...(genesisWire ? { genesisWire } : {}), issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: /** @type {const} */ ('host'), accountId: `agent:${agentId}`, role: 'agent',
        mayCreate: logId === null, ...(claimedBy ? { owner: claimedBy, homeInbox, homeSeal: homeSeal.hint() } : {}) };
    },
    homeSeal: homeSeal.route,
    attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: `agent:${agentId}`, issuedAtMs: Date.now() }),
    openLog: async param => {
      if (param.genesis?.creatorAccountId !== `agent:${agentId}`) throw Error('FORBIDDEN');
      const result = await service.openLog(homeSeal.opened(param));
      logId = result.logId;
      return result;
    },
  });
  return { fetchAs, agents, managers, agentRoutes, emailBindings, invitedGuests, service, serviceStore, claim: account => { claimedBy = account; }, get logId() { return logId; },
    setHomeInbox: key => { homeInbox = key; }, get homeSeal() { return homeSeal.seal; } };
}

export const imports = {
  'app/notes': `export default {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
      const notes = Array.isArray(state) ? state : [];
      if (tx.payload?.command !== 'add') return { ok: false, code: 'unknown_command' };
      return { ok: true, state: [...notes, { text: String(tx.payload.arguments.text), by: tx.author.slice(0, 8) }] };
    },
    query(state, input) { return input?.query === 'count' ? (Array.isArray(state) ? state.length : 0) : state; },
  };`,
};
export const topics = { notes: { module: 'app/notes', initialState: [] } };
