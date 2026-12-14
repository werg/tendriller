// A page log for tests of page helpers: Chronolog's log service in memory under `_tendril/log/*`
// (as the page host serves it), with the host's `page` and `attest` answers for a signed-in
// account. `host.open()` opens a device of an account on the page (`openLogPage`: the first open
// of the owner creates the log and binds its topics; others join with the host's attestation and
// the log's default role, writer). `pageClient()` is the session a page's code sees: the page
// session with the app's definition bound, so `command(name, input)` and `query(name, input)`
// follow its routes.
import { LogService, MemoryBytesStore, createLogIdentity, createBuiltinRuntime, createLogServiceHandler } from '@chronolog/peer-session/log-service';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { openLogPage } from '../../session/log-page.mjs';
import { pageSession } from '../../session/page-session.mjs';
// Harnesses are hermetic: the CLIs and agent programs they spawn find their workspace from their own
// directory, never a TENDRIL_WORKSPACE the developer's shell or a session hook exports.
delete process.env.TENDRIL_WORKSPACE;

export const PAGE_BASE = 'https://page.test/';
/** Log service calls that pull facts (Chronolog's mesh tests pause the same ones). */
const FACT_PULLS = new Set(['pullAfter', 'getEntriesByFactIds', 'reconcileUnsequenced', 'boot']);

let runtime = null;
/** The process's heavy builtins (SQLite-CAS from the installed file), shared by every device a test opens. */
export const testBuiltins = () => (runtime ??= createBuiltinRuntime());

export function pageLogHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity({ accountId: 'page-notary' });
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ service, call: (method, args) => service[method](...args) }, { prefix: '/_tendril/log' });
  let logId = null;
  const fetch = async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const res = await handler(request);
    if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  const opened = [];
  let lastOpenMs = 0;
  return {
    service,
    get logId() { return logId; },
    /**
     * Open a device of `account` (the owner by default) on the page. The owner's first open creates
     * the log with `imports`, `topics` and `groups`, private unless `privateLog: false`. A device
     * syncs when told to (`syncAll`, `app.sync()`), or every `syncIntervalMs`.
     */
    async open({ account = owner, imports = {}, topics = {}, groups, definition, privateLog = true, store = new MemoryBytesStore(), syncIntervalMs = 0, peers, fetchIce, gate, wrapFetch = f => f } = {}) {
      // `wrapFetch(fetch)` sees this device's calls to the log service (the lazy conformance
      // tests count them). `gate.paused` refuses this device's fact pulls from the service (as Chronolog's mesh tests
      // do), so whatever it gets meanwhile came over its links
      const gated = gate ? async (input, init) => {
        const method = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname.split('/').at(-1);
        if (gate.paused && FACT_PULLS.has(method)) { gate.refused = (gate.refused ?? 0) + 1; return new Response(JSON.stringify({ error: 'PULL_PAUSED' }), { status: 503 }); }
        return fetch(input, init);
      } : fetch;
      const page = await openLogPage({
        base: PAGE_BASE, store, imports, topics, privateLog, watermarkLagMs: 20, fetch: wrapFetch(gated), webSocket: false, syncIntervalMs,
        ...(peers !== undefined ? { peers } : {}),
        // The page host's ICE policy (`peers/ice`): none here, unless a test gives one
        fetchIce: fetchIce ?? (async () => ({ iceServers: [], turnEnabled: false, sfuAvailable: false })),
        ...(groups ? { groups } : {}),
        ...(definition ? { definition } : {}),
        builtins: testBuiltins(),
        // An agent account (`agent:<id>`) may create the log before an owner claims the page; its
        // devices hold the `agent` capability
        pageInfo: async () => {
          const role = account === owner ? 'owner' : account?.startsWith('agent:') ? 'agent' : account ? 'guest' : null;
          return { logId, notaryPublicKeyHex: identity.publicKeyHex, accountId: account, role, ...(role === 'agent' && logId === null ? { mayCreate: true } : {}) };
        },
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }),
        homeSeal: async () => null,
        inviteEmail: async () => null,
        stateDefinition: async () => {},
      });
      opened.push(page);
      lastOpenMs = Date.now();
      return page;
    },
    /** Sync every open device, twice, so keys and facts one delivers reach the others. */
    async syncAll() {
      // Key couriers use settled membership. Let the last join pass the notary watermark
      // before asking the existing member to seal keys and the new member to fetch them.
      if (opened.length > 1 && lastOpenMs) {
        const { watermarkLagMs } = await service.genesisOf(logId);
        const remaining = lastOpenMs + watermarkLagMs + 1 - Date.now();
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
        lastOpenMs = 0;
      }
      for (let round = 0; round < 2; round++) for (const page of opened) if (page.app.status.phase !== 'closed') await page.app.sync();
    },
    async close() {
      for (const page of opened.splice(0)) await page.app.close().catch(() => {});
    },
  };
}

/** The session a page's code sees over an opened page, with `definition` bound when given. */
export function pageClient(page, definition = null) {
  const session = pageSession(page.app, { definition });
  return definition ? bindApplicationSession(session, definition) : session;
}
