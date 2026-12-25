// Cross-page verified rows and observations (session/log-observations.mjs, Chronolog 0.4.0 shown proofs).
// A source page signs its state tree and shares rows via `observations.show` / `observations.share`;
// a receiving page declares the source via `observations.setSource` (`setSource(..., { for: domain })`)
// and verifies the shown rows in its own reducer (`tx.shown`, once-only `shown:taken`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime, decodeLogValue, decodeLogWire } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import { pageOwnerExtensions } from '../../session/log-admission.mjs';
import { observationExtensions } from '../../session/log-observations.mjs';
import { domainLabel } from '../../session/log-primitives.mjs';
import { present } from './helpers/present.mjs';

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

/** @param {string} base @param {{ imports?: Record<string, string>, topics?: Record<string, { module: string, initialState: unknown }> }} [config] */
function pageHost(base, { imports = pollImports, topics = { ballots: { module: 'app/poll', initialState: {} } } } = {}) {
  const identity = createLogIdentity();
  const service = new LogService({ identity, origins: [new URL(base).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null;
  const fetchAs = account => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.origin !== new URL(base).origin) throw Error(`unexpected request to ${url.origin}`);
    if (url.pathname === '/_tendril/log/page') return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === 'acct:owner' ? 'owner' : null });
    if (url.pathname === '/_tendril/log/attest') {
      const { deviceHex } = await new Request(url, init).json();
      return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    const res = await handler(new Request(url, init));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = /** @type {{ result?: { logId?: string } } | null} */ (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())))?.result?.logId ?? logId;
    return res;
  };
  return {
    base, fetchAs,
    open: ({ store = new MemoryBytesStore(), privateLog = false } = {}) =>
      openLogPage({ base, store, imports, topics, privateLog, fetch: fetchAs('acct:owner'), signals: false, syncIntervalMs: 0, builtins }),
  };
}

async function until(what, devices, find, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    assert.ok(Date.now() < deadline, `no ${what}`);
    for (const device of devices) await device.sync();
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test('observations.show and observations.setSource verify cross-page state-tree rows and enforce once-only taker', { timeout: 120_000 }, async () => {
  const pollHost = pageHost('https://poll.test/');
  const boardHost = pageHost('https://board.test/', { imports: boardImports, topics: { board: { module: 'app/board', initialState: {} } } });
  const poll = await pollHost.open();
  const boardStore = new MemoryBytesStore();
  const board = await boardHost.open({ store: boardStore, privateLog: true });
  try {
    for (const choice of ['yes', 'no', 'yes']) {
      const op = await poll.app.submit({ updates: [{ topic: 'ballots', command: 'vote', input: { choice } }] });
      assert.equal((await op.materialized()).outcome, 'accepted');
    }
    await poll.app.sync();

    const source = pageOwnerExtensions(poll.app, { observations: { exports: [{ name: 'yes', topic: 'ballots', path: ['yes'], to: board.app.logId }] } });
    await source.observationsReady;
    assert.deepEqual((await source.methods['observations.consentOf']('yes')).to, [board.app.logId]);
    assert.deepEqual((await source.methods['observations.exports']()).map(e => [e.name, e.domain, e.projection.kind]), [['yes', 'app', 'json-path']]);

    // Share a signed shown packet for the json-path export
    const shared = await until('shared packet', [poll.app], () => source.methods['observations.share']('yes').catch(() => null));
    assert.deepEqual(shared.result.value, { yes: 2, no: 1 });
    const verdict = await source.methods['observations.verify'](shared.packet);
    assert.deepEqual([verdict.source, verdict.domain, verdict.evidence], [poll.app.logId, 'app', 'shown']);

    // Board registers the poll log as a source for its app domain and verifies a taken shown row
    const target = observationExtensions(board.app, { store: boardStore });
    await target.ready;
    await target.methods['observations.connect']({ name: 'poll', source: poll.app.logId, page: 'https://poll.test', topic: 'ballots', path: ['yes'] });
    await target.methods['observations.receive'](shared.packet);
    const got = await target.methods['observations.get']('poll');
    assert.equal(got.status, 'verified');
    assert.equal(got.evidence, 'shown');
    await assert.rejects(target.methods['outbox.install'](), { code: 'OUTBOX_PRIVATE_PAGE' });

    // Direct Chronolog 0.4.0 shown proof with once-only taker verified by the board's reducer
    const wire = await until('shown proof', [poll.app], () => source.methods['observations.show']('app', [{ path: ['topic', 'ballots', 'yes'], taker: ['topic', 'board'] }], { as: 'poll' }));
    const shown = /** @type {any} */ (decodeLogWire(wire));
    const taken = await (await board.app.submit({ updates: [{ topic: 'board', command: 'take', input: null }], shown })).materialized();
    assert.equal(taken.outcome, 'accepted', taken.rejectionCode);
    assert.deepEqual(await board.app.query('board', null), { yes: 2 });
    const replay = await (await board.app.submit({ updates: [{ topic: 'board', command: 'take', input: null }], shown })).materialized();
    assert.equal(replay.outcome, 'rejected');
    assert.equal(replay.rejectionCode, 'shown:taken');

    await target.close();
    await source.close();
  } finally {
    await Promise.all([board.app.close(), poll.app.close()]);
  }
});

test('the verified-poll template keeps ballots in a private key group and rejects legacy outbox/witness methods', { timeout: 120_000 }, async () => {
  const poll = await import('../../docs/tutorial/templates/verified-poll/domain.mjs');
  const host = pageHost('https://template.test/');
  const opened = await openLogPage({
    base: host.base, store: new MemoryBytesStore(), imports: poll.imports, topics: poll.topics, groups: poll.groups,
    privateLog: false, fetch: host.fetchAs('acct:owner'), signals: false, syncIntervalMs: 0, builtins, definition: poll.definition,
  });
  try {
    const write = async (topic, command, input) => (await (await opened.app.submit({ updates: [{ topic, command, input: { command, arguments: input } }] })).materialized()).outcome;
    assert.equal(await write('poll', 'ask', { question: 'Lunch?', options: ['Pizza', 'Soup', 'Pizza'] }), 'accepted');
    assert.equal(await write('poll', 'ask', { question: 'Again?', options: ['A', 'B'] }), 'rejected');
    assert.equal(await write('ballots', 'vote', { choice: 'Pizza' }), 'accepted');
    assert.equal(await write('ballots', 'vote', { choice: 'Soup' }), 'accepted');
    await opened.app.sync();
    const ballots = opened.app.session.domainOfTopic('ballots');
    assert.notEqual(ballots, opened.app.session.domainOfTopic('poll'));
    assert.notEqual(domainLabel(present(opened.app.genesis.domains.find(d => d.domain === ballots))), 'public');

    const extensions = pageOwnerExtensions(opened.app, { observations: poll.observations });
    await extensions.observationsReady;
    await assert.rejects(extensions.methods['outbox.send']('tally', 'self'), { code: 'OUTBOX_REMOVED' });
    await assert.rejects(extensions.methods['observations.witnesses']('tally'), { code: 'OBSERVATION_WITNESSES_REMOVED' });
    await extensions.close();
  } finally {
    await opened.app.close();
  }
});
