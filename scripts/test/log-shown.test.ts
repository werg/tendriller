// One page's signed rows in another page's program: `session.show` there, `session.setSource` and a write's
// `shown` here (session/log-shown.ts), as a tab calls them through its page's owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LogService,
  MemoryBytesStore,
  connectLogApplication,
  createBuiltinRuntime,
  createLogIdentity,
  createLogServiceHandler,
  decodeLogValue,
  serveLogApplication,
  type LogApplicationSession,
} from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.ts';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import { pageSession } from '../../session/page-session.ts';

const pollImports = { 'app/poll': `export default {
  reduce(state, tx) {
    const v = tx.payload;
    if (v === null || typeof v !== 'object' || typeof v.choice !== 'string') return { ok: false, code: 'poll:invalid' };
    const cur = state && typeof state === 'object' ? state : {};
    return { ok: true, state: { ...cur, [v.choice]: (cur[v.choice] || 0) + 1 } };
  },
  query(state) { return state; },
};` };
const boardImports = { 'app/board': `export default {
  reduce(state, tx) {
    const shown = (tx.shown || []).find(s => s.of === 'poll');
    const row = shown && shown.rows.find(r => r.found && r.path.length === 3 && r.path[1] === 'ballots');
    if (!row) return { ok: false, code: 'board:no_shown' };
    const cur = state && typeof state === 'object' ? state : {};
    return { ok: true, state: { ...cur, [row.path[2]]: row.value } };
  },
  query(state) { return state; },
};` };
const builtins = createBuiltinRuntime();

function pageHost(
  base: string,
  {
    imports = pollImports,
    topics = { ballots: { module: 'app/poll', initialState: {} } },
  }: { imports?: Record<string, string>; topics?: Record<string, { module: string; initialState: unknown }> } = {},
) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: [new URL(base).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler(
    { call: async (method, args) => Reflect.apply(Reflect.get(service, method) as (...a: unknown[]) => unknown, service, args) },
    { prefix: '/_tendril/log' },
  );
  let logId: string | null = null;
  const fetchAs = (account: string): typeof fetch => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.origin !== new URL(base).origin) throw Error(`unexpected request to ${url.origin}`);
    if (url.pathname === '/_tendril/log/page') {
      return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === 'acct:owner' ? 'owner' : null });
    }
    if (url.pathname === '/_tendril/log/attest') {
      const { deviceHex } = await new Request(url, init).json() as { deviceHex: string };
      return Response.json(service.issueJoinAttestation(logId!, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    const res = await handler(new Request(url, init));
    if (!res) return new Response(null, { status: 404 });
    if (url.pathname === '/_tendril/log/openLog' && res.ok) {
      logId = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } } | null)?.result?.logId ?? logId;
    }
    return res;
  };
  return {
    base, fetchAs,
    open: ({ store = new MemoryBytesStore(), privateLog = false } = {}) =>
      openLogPage({ base, store, imports, topics, privateLog, fetch: fetchAs('acct:owner'), signals: false, syncIntervalMs: 0, builtins }),
  };
}

async function until<T>(what: string, devices: readonly LogApplicationSession[], find: () => Promise<T | null | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    assert.ok(Date.now() < deadline, `no ${what}`);
    for (const device of devices) await device.sync();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** A tab's session on `app`, over a port, with `access`. */
async function tab(app: LogApplicationSession, access: 'read' | 'write' | 'admin') {
  const { port1, port2 } = new MessageChannel(), extensions = pageOwnerExtensions(app);
  const stop = serveLogApplication(app, port1, { access, extensions });
  const log = await connectLogApplication(port2);
  return { session: pageSession(log), close() { log.close(); stop(); extensions.close(); port1.close(); port2.close(); } };
}

test('a page checks another page\'s signed rows in its own program and takes each once', { timeout: 120_000 }, async () => {
  const poll = await pageHost('https://poll.test/').open();
  const board = await pageHost('https://board.test/', { imports: boardImports, topics: { board: { module: 'app/board', initialState: {} } } }).open({ privateLog: true });
  const reader = await tab(poll.app, 'read'), admin = await tab(board.app, 'admin'), visitor = await tab(board.app, 'write');
  try {
    for (const choice of ['yes', 'no', 'yes']) {
      const op = await poll.app.submit({ updates: [{ topic: 'ballots', command: 'vote', input: { choice } }] });
      assert.equal((await op.materialized()).outcome, 'accepted');
    }
    const rows = [{ path: ['topic', 'ballots', 'yes'], taker: ['topic', 'board'] }];
    const shown = await until('rows', [poll.app], () => reader.session.show('app', rows, { as: 'poll' }));
    const take = async () => (await (await admin.session.submit({ updates: [{ topic: 'board', command: 'take', input: null }], shown })).materialized());

    // Nobody's rows count before an administrator says whose do
    assert.equal((await take()).outcome, 'rejected');
    await assert.rejects(visitor.session.setSource('poll', { logId: poll.app.logId, domain: 'app' }, { for: 'app' }));
    await admin.session.setSource('poll', { logId: poll.app.logId, domain: 'app' }, { for: 'app' });

    const taken = await take();
    assert.equal(taken.outcome, 'accepted', taken.rejectionCode ?? undefined);
    assert.deepEqual(await board.app.query('board', null), { yes: 2 });
    const again = await take();
    assert.deepEqual([again.outcome, again.rejectionCode], ['rejected', 'shown:taken']);

    // Without a domain a source is one for people's rights, and listed
    await admin.session.setSource('team', { logId: poll.app.logId });
    assert.deepEqual((await admin.session.sources()).map(source => source.name), ['team']);
  } finally {
    for (const one of [reader, admin, visitor]) one.close();
    await Promise.all([board.app.close(), poll.app.close()]);
  }
});
