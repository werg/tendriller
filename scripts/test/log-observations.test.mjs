// Verified observations between pages (session/log-observations.mjs, docs/INFORMATION_SHARING.md):
// a public poll page exports its tally and delivers it through its own log's outbox; a board page
// follows the poll page's log as any visitor can, verifies the delivery on its own device and shows
// the result. A packet shared as text verifies anywhere; a changed one does not. A private page has
// no public outbox. Each page has its own log service; nothing passes between them but what one
// page's service serves to anyone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import { pageOwnerExtensions } from '../../session/log-admission.mjs';
import { observationExtensions, observationPageUrl } from '../../session/log-observations.mjs';

const imports = { 'app/poll': `export default {
  reduce(state, tx) {
    const v = tx.payload;
    if (v === null || typeof v !== 'object' || typeof v.choice !== 'string') return { ok: false, code: 'poll:invalid' };
    return { ok: true, state: { votes: [...((state && state.votes) || []), v.choice] } };
  },
  query(state, input) {
    const tally = {};
    for (const c of (state && state.votes) || []) tally[c] = (tally[c] || 0) + 1;
    return input && input.kind === 'tally' ? tally : state;
  },
};` };
const topics = { ballots: { module: 'app/poll', initialState: {} } };
const TALLY = { name: 'tally', topic: 'ballots', query: { kind: 'tally' } };
const builtins = createBuiltinRuntime();

/** One page's host: its own log service under `<base>_tendril/log/*` and its `page` route. */
function pageHost(base) {
  const identity = createLogIdentity({ accountId: 'page-sequencer' });
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ service, call: (method, args) => service[method](...args) }, { prefix: '/_tendril/log' });
  let logId = null;
  const fetchAs = account => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.origin !== new URL(base).origin) throw Error(`unexpected request to ${url.origin}`);
    if (url.pathname === '/_tendril/log/page') return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === 'acct:owner' ? 'owner' : null });
    const res = await handler(new Request(url, init));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  return {
    base, fetchAs,
    open: ({ store = new MemoryBytesStore(), privateLog = false } = {}) =>
      openLogPage({ base, store, imports, topics, privateLog, fetch: fetchAs('acct:owner'), signals: false, syncIntervalMs: 0, builtins }),
  };
}

async function vote(app, choice) {
  const op = await app.submit({ updates: [{ topic: 'ballots', command: 'vote', input: { choice } }] });
  assert.equal((await op.materialized()).outcome, 'accepted');
  await app.sync();
}

test('a page address is https (or loopback http), without its query or fragment', () => {
  assert.equal(observationPageUrl('https://poll.test/x?y#z'), 'https://poll.test/x/');
  assert.equal(observationPageUrl('http://localhost:8787'), 'http://localhost:8787/');
  assert.throws(() => observationPageUrl('http://poll.test/'), { code: 'OBSERVATION_PAGE_INVALID' });
  assert.throws(() => observationPageUrl('poll'), { code: 'OBSERVATION_PAGE_INVALID' });
});

test('a poll page delivers its verified tally to a board page through its own log; the board follows, verifies and keeps it', { timeout: 300_000 }, async () => {
  const pollHost = pageHost('https://poll.test/'), boardHost = pageHost('https://board.test/');
  // A follower reads the source page as a visitor: no account, credentials omitted
  const anyone = { 'https://poll.test': pollHost.fetchAs(null), 'https://board.test': boardHost.fetchAs(null) };
  const seen = [];
  const visitorFetch = (input, init = {}) => { seen.push(init.credentials); return anyone[new URL(String(input instanceof URL ? input.href : input.url ?? input)).origin](input, init); };

  const poll = await pollHost.open();
  await vote(poll.app, 'yes');
  await vote(poll.app, 'no');
  await vote(poll.app, 'yes');
  const boardStore = new MemoryBytesStore();
  const board = await boardHost.open({ store: boardStore, privateLog: true });
  // The poll page's declaration: an export of the tally for the board page, and an outbox (its
  // administrator installs it and writes the consent, signed, on the poll's log)
  const source = pageOwnerExtensions(poll.app, { observations: { exports: [{ ...TALLY, to: board.app.logId }], outbox: true } });
  await source.observationsReady;
  assert.deepEqual((await source.methods['observations.consentOf']('tally')).to, [board.app.logId]);
  assert.deepEqual((await source.methods['observations.exports']()).map(e => [e.name, e.domain, e.projection.kind]), [['tally', 'app', 'query']]);

  // A packet as text: anyone verifies it with nothing else; a changed result is refused
  const shared = await source.methods['observations.share']('tally');
  assert.deepEqual(shared.result, { present: true, value: { yes: 2, no: 1 } });
  const verdict = await source.methods['observations.verify'](shared.packet);
  assert.deepEqual([verdict.source, verdict.domain, verdict.evidence, verdict.result.value], [poll.app.logId, 'app', 'replay', { yes: 2, no: 1 }]);
  assert.deepEqual(verdict.consent.to, [board.app.logId]);
  // Only the pages the consent names keep it as evidence: the poll page itself is not one of them
  await assert.rejects(source.methods['observations.receive'](shared.packet), /PAGE_OBSERVATION_NOT_CONSENTED/u);
  const forged = JSON.parse(shared.packet);
  forged.certificate.result = { present: true, value: { yes: 3, no: 0 } };
  await assert.rejects(source.methods['observations.verify'](JSON.stringify(forged)), /PAGE_OBSERVATION_STATEMENT_MISMATCH/u);

  // No delivery without consent: withdrawn, the outbox refuses it; consented again, it delivers
  await source.methods['observations.withdrawConsent']('tally');
  await assert.rejects(source.methods['outbox.send']('tally', board.app.logId), /NOT_CONSENTED/u);
  await source.methods['observations.consent']('tally', [board.app.logId]);
  await assert.rejects(source.methods['outbox.send']('tally', 'c'.repeat(64)), /NOT_CONSENTED/u);
  const sent = await source.methods['outbox.send']('tally', board.app.logId);
  assert.deepEqual((await source.methods['outbox.deliveries'](board.app.logId)).map(d => d.name), ['tally']);

  const target = observationExtensions(board.app, { store: boardStore, fetch: visitorFetch, followIntervalMs: 0 });
  let changes = 0;
  target.subscribe(message => { if (message.topic === 'observations') changes++; });
  const connection = await target.methods['observations.connect']({ name: 'poll', source: poll.app.logId, page: 'https://poll.test', topic: 'ballots', query: { kind: 'tally' } });
  assert.equal(connection.page, 'https://poll.test/');
  const got = await target.methods['observations.get']('poll');
  assert.deepEqual([got.status, got.evidence, got.result.value, got.rejected], ['verified', 'replay', { yes: 2, no: 1 }, []]);
  assert.ok(changes > 0);
  assert.ok(seen.length > 0 && seen.every(c => c === 'omit'));

  // A new ballot and a new delivery: the next poll takes it
  await vote(poll.app, 'no');
  await source.methods['outbox.send']('tally', board.app.logId);
  assert.equal((await target.methods['observations.follow']('poll')).delivered, 1);
  assert.deepEqual((await target.methods['observations.get']('poll')).result.value, { yes: 2, no: 2 });
  // A connection that expects another projection is not satisfied by it
  await target.methods['observations.connect']({ name: 'raw', source: poll.app.logId, topic: 'ballots', path: [] });
  assert.equal((await target.methods['observations.get']('raw')).status, 'pending');

  // A private page has no public domain for an outbox
  await assert.rejects(target.methods['outbox.install'](), { code: 'OUTBOX_PRIVATE_PAGE' });
  await target.close();
  await board.app.close();

  // The board reopens: its evidence is verified again and it follows the poll page again
  const reopened = await boardHost.open({ store: boardStore, privateLog: true });
  const again = observationExtensions(reopened.app, { store: boardStore, fetch: visitorFetch, followIntervalMs: 0 });
  await again.ready;
  const connections = await again.methods['observations.connections']();
  assert.deepEqual(connections.map(c => [c.name, c.page, c.following]), [['poll', 'https://poll.test/', true], ['raw', null, false]]);
  assert.deepEqual((await again.methods['observations.get']('poll')).result.value, { yes: 2, no: 2 });
  await again.methods['observations.disconnect']('poll');
  assert.deepEqual((await again.methods['observations.connections']()).map(c => c.name), ['raw']);
  await again.close();
  await source.close();
  await Promise.all([reopened.app.close(), poll.app.close()]);
});

test('the verified-poll template: ballots in a key group, the tally a proved export consented to anyone, never shared without a proof', { timeout: 300_000 }, async () => {
  const poll = await import('../../docs/tutorial/templates/verified-poll/domain.mjs');
  const host = pageHost('https://template.test/');
  const opened = await openLogPage({ base: host.base, store: new MemoryBytesStore(), imports: poll.imports, topics: poll.topics, groups: poll.groups, privateLog: false,
    fetch: host.fetchAs('acct:owner'), signals: false, syncIntervalMs: 0, builtins, definition: poll.definition });
  const write = async (topic, command, input) => (await (await opened.app.submit({ updates: [{ topic, command, input: { command, arguments: input } }] })).materialized()).outcome;
  assert.equal(await write('poll', 'ask', { question: 'Lunch?', options: ['Pizza', 'Soup', 'Pizza'] }), 'accepted');
  assert.equal(await write('poll', 'ask', { question: 'Again?', options: ['A', 'B'] }), 'rejected');
  assert.equal(await write('ballots', 'vote', { choice: 'Pizza' }), 'accepted');
  assert.equal(await write('ballots', 'vote', { choice: 'Soup' }), 'accepted');
  await opened.app.sync();
  // Ballots are in the ballots key group: not the page's public domain
  const ballots = opened.app.session.domainOfTopic('ballots');
  assert.notEqual(ballots, opened.app.session.domainOfTopic('poll'));
  assert.notEqual(opened.app.genesis.domains.find(d => d.domain === ballots).label, 'public');
  const extensions = pageOwnerExtensions(opened.app, { observations: poll.observations });
  await extensions.observationsReady;
  const [tally] = await extensions.methods['observations.exports']();
  assert.deepEqual([tally.name, tally.domain, tally.projection.kind, tally.evidence], ['tally', ballots, 'page-sequence', 'proof']);
  // The declaration installed the outbox in the public domain and consented to share the tally with anyone
  assert.ok(opened.app.session.authority.latest().registers.bindings.has('chronolog.outbox'));
  assert.equal((await extensions.methods['observations.consentOf']('tally')).to, '*');
  // A proved export over the ballots' key group is never shared by replay (it would hand over the
  // ballots): refused by name, before anything is replayed. It has no proof until the owner's agent attaches one
  await assert.rejects(extensions.methods['observations.share']('tally', { evidence: 'replay' }), /PAGE_OBSERVATION_REPLAY_REFUSED/u);
  await assert.rejects(extensions.methods['observations.share']('tally'), /PAGE_OBSERVATION_PROOF_UNAVAILABLE/u);
  // The prover's input: both signed ballots of the group domain, for this log and label
  const witnesses = await extensions.methods['observations.witnesses']('tally');
  assert.deepEqual([witnesses.source, witnesses.domain, witnesses.authenticate.batches[0].facts.length], [opened.app.logId, ballots, 2]);
  assert.deepEqual(witnesses.program, poll.TALLY_PROGRAM);
  await extensions.close();
  await opened.app.close();
});
