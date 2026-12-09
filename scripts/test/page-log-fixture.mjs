// A page log for tests of page helpers: Chronolog's log service in memory under `_tendril/log/*`
// (as the page host serves it), with the host's `page` and `attest` answers for a signed-in
// account. `host.open()` opens a device of an account on the page (`openLogPage`: the first open
// of the owner creates the log and binds its topics; others join with the host's attestation and
// the log's default role, writer). `pageClient()` is the session a page's code sees: the page
// session with the app's definition bound, so `command(name, input)` and `query(name, input)`
// follow its routes.
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createSqliteCasDriver } from '@chronolog/peer-session/log-service';
import { bindApplicationSession } from '@chronolog/peer-session/browser';
import { openLogPage } from '../../session/log-page.mjs';
import { pageSession } from '../../session/page-session.mjs';

export const PAGE_BASE = 'https://page.test/';

let sqlite = null;
/** The SQLite-CAS driver `chronolog:sqlite` reducers need, made once per process. */
export const sqliteDriver = () => (sqlite ??= createSqliteCasDriver());

export function pageLogHost({ owner = 'acct:owner' } = {}) {
  const identity = createLogIdentity({ accountId: 'page-sequencer' });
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
  return {
    service,
    get logId() { return logId; },
    /**
     * Open a device of `account` (the owner by default) on the page. The owner's first open creates
     * the log with `imports`, `topics` and `groups`, private unless `privateLog: false`. A device
     * syncs when told to (`syncAll`, `app.sync()`), or every `syncIntervalMs`.
     */
    async open({ account = owner, imports = {}, topics = {}, groups, definition, privateLog = true, store = new MemoryBytesStore(), sql = true, syncIntervalMs = 0 } = {}) {
      const page = await openLogPage({
        base: PAGE_BASE, store, imports, topics, privateLog, fetch, webSocket: false, syncIntervalMs,
        ...(groups ? { groups } : {}),
        ...(definition ? { definition } : {}),
        ...(sql ? { sqliteDriver: await sqliteDriver() } : {}),
        // An agent account (`agent:<id>`) may create the log before an owner claims the page; its
        // devices hold the `agent` capability
        pageInfo: async () => {
          const role = account === owner ? 'owner' : account?.startsWith('agent:') ? 'agent' : account ? 'guest' : null;
          return { logId, sequencerPublicKeyHex: identity.publicKeyHex, accountId: account, role, ...(role === 'agent' && logId === null ? { mayCreate: true } : {}) };
        },
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }),
        homeSeal: async () => null,
        inviteEmail: async () => null,
        stateDefinition: async () => {},
      });
      opened.push(page);
      return page;
    },
    /** Sync every open device, twice, so keys and facts one delivers reach the others. */
    async syncAll() {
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
