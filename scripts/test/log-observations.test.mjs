// Verified observations between pages (session/log-observations.mjs, docs/INFORMATION_SHARING.md):
// a public poll page exports its tally and delivers it through its own log's outbox; a board page
// follows the poll page's log as any visitor can, verifies the delivery on its own device and shows
// the result. A packet shared as text verifies anywhere; a changed one does not. A private page has
// no public outbox. Each page has its own log service; nothing passes between them but what one
// page's service serves to anyone. A private poll's tally is attested at once by its members (the
// log declares the quorum) and delivered once it holds; a public result is delivered as a replay,
// unless it is declared a proved export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { decodePageObservationPacket } from '@chronolog/peer-session/proofs';
import { signMLDSA65Sync } from '@chronolog/peer-session/signing';
import { accountSubject } from '../../session/log-grants.mjs';
import { openLogPage } from '../../session/log-page.mjs';
import { pageOwnerExtensions } from '../../session/log-admission.mjs';
import { observationExtensions, observationPageUrl } from '../../session/log-observations.mjs';
import { tallyLine } from '../../docs/tutorial/templates/verified-poll/view.mjs';
import { observationStatusLabel } from '../../docs/tutorial/shared/helpers/verified-observations.mjs';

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
  const identity = createLogIdentity();
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler(/** @type {any} */ ({ service, call: (method, args) => service[method](...args) }), { prefix: '/_tendril/log' });
  let logId = null;
  const fetchAs = account => async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.origin !== new URL(base).origin) throw Error(`unexpected request to ${url.origin}`);
    if (url.pathname === '/_tendril/log/page') return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: account, role: account === 'acct:owner' ? 'owner' : null });
    if (url.pathname === '/_tendril/log/attest') {
      // The host's sign-in attestation, which a second device of an account joins with
      const { deviceHex } = await new Request(url, init).json();
      return Response.json(service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }));
    }
    const res = await handler(new Request(url, init));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  return {
    base, fetchAs,
    /** @returns {Promise<import('./helpers/log-page-host.mjs').TestPage>} */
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
  const /** @type {any} */ board = await boardHost.open({ store: boardStore, privateLog: true });
  // The poll page's declaration: an export of the tally for the board page, and an outbox (its
  // administrator installs it and writes the consent, signed, on the poll's log)
  const /** @type {any} */ source = pageOwnerExtensions(poll.app, { observations: { exports: [{ ...TALLY, to: board.app.logId }], outbox: true } });
  await source.observationsReady;
  assert.deepEqual((await source.methods['observations.consentOf']('tally')).to, [board.app.logId]);
  assert.deepEqual((await source.methods['observations.exports']()).map(e => [e.name, e.domain, e.projection.kind]), [['tally', 'app', 'query']]);

  // A packet as text: anyone verifies it with nothing else; a changed result is refused
  const /** @type {any} */ shared = await source.methods['observations.share']('tally');
  assert.deepEqual(shared.result, { present: true, value: { yes: 2, no: 1 } });
  const /** @type {any} */ verdict = await source.methods['observations.verify'](shared.packet);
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
  await source.methods['outbox.send']('tally', board.app.logId);
  assert.deepEqual((await source.methods['outbox.deliveries'](board.app.logId)).map(d => d.name), ['tally']);

  const /** @type {any} */ target = observationExtensions(board.app, { store: boardStore, fetch: visitorFetch, followIntervalMs: 0 });
  let changes = 0;
  target.subscribe(message => { if (message.topic === 'observations') changes++; });
  const /** @type {any} */ connection = await target.methods['observations.connect']({ name: 'poll', source: poll.app.logId, page: 'https://poll.test', topic: 'ballots', query: { kind: 'tally' } });
  assert.equal(connection.page, 'https://poll.test/');
  const /** @type {any} */ got = await target.methods['observations.get']('poll');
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
  const /** @type {any} */ again = observationExtensions(reopened.app, { store: boardStore, fetch: visitorFetch, followIntervalMs: 0 });
  await again.ready;
  const /** @type {any} */ connections = await again.methods['observations.connections']();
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
  const /** @type {any} */ opened = await openLogPage({ base: host.base, store: new MemoryBytesStore(), imports: poll.imports, topics: poll.topics, groups: poll.groups, privateLog: false,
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
  const /** @type {any} */ extensions = pageOwnerExtensions(opened.app, { observations: poll.observations });
  await extensions.observationsReady;
  const [tally] = await extensions.methods['observations.exports']();
  assert.deepEqual([tally.name, tally.domain, tally.projection.kind, tally.evidence], ['tally', ballots, 'page-sequence', 'proof']);
  // The declaration installed the outbox in the public domain and consented to share the tally with anyone
  assert.ok(opened.app.session.authority.latest().registers.bindings.has('chronolog.outbox'));
  const /** @type {any} */ consent = await extensions.methods['observations.consentOf']('tally');
  assert.deepEqual([consent.to, consent.quorum], ['*', poll.TALLY_QUORUM]);
  assert.equal(extensions.access['observations.attest'], 'read');
  // A proved export over the ballots' key group is never shared by replay (it would hand over the
  // ballots): refused by name, before anything is replayed. It has no proof until the owner's agent attaches one
  await assert.rejects(extensions.methods['observations.share']('tally', { evidence: 'replay' }), /PAGE_OBSERVATION_REPLAY_REFUSED/u);
  await assert.rejects(extensions.methods['outbox.send']('tally', 'self', { evidence: 'replay' }), /PAGE_OUTBOX_PRIVATE_REPLAY/u);
  await assert.rejects(extensions.methods['observations.share']('tally'), /PAGE_OBSERVATION_PROOF_UNAVAILABLE/u);
  // The prover's input: both signed ballots of the group domain, for this log and label
  const /** @type {any} */ witnesses = await extensions.methods['observations.witnesses']('tally');
  assert.deepEqual([witnesses.source, witnesses.domain, witnesses.authenticate.batches[0].facts.length], [opened.app.logId, ballots, 2]);
  assert.deepEqual(witnesses.program, poll.TALLY_PROGRAM);
  await extensions.close();
  await opened.app.close();
});

// A poll page of the verified-poll template on its own log service: `groups` keeps the ballots in a
// key group (the template's) or leaves them in the public domain (`{}`)
const openPoll = (poll, host, { account = 'acct:owner', groups = poll.groups } = {}) => openLogPage(/** @type {any} */ ({ base: host.base, store: new MemoryBytesStore(), imports: poll.imports, topics: poll.topics, groups,
  privateLog: false, fetch: host.fetchAs(account), signals: false, syncIntervalMs: 0, watermarkLagMs: 10, builtins, definition: poll.definition }));
const writeAs = async (app, topic, command, input) => (await (await app.submit({ updates: [{ topic, command, input: { command, arguments: input } }] })).materialized()).outcome;
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
const tallyDeliveries = async app => (await app.outbox.deliveries(app.logId)).filter(d => d.name === 'tally');
/** Sync the devices until `find()` answers (a delivery arrives through the log), or fail after `ms`. */
async function until(what, devices, find, ms = 120_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    assert.ok(Date.now() < deadline, `no ${what}`);
    for (const device of devices) await device.sync();
    await settle(100);
  }
}

test('the verified-poll tally is attested at once: one member short of the quorum delivers nothing; with the second member device the quorum holds and one device delivers it attested', { timeout: 300_000 }, async () => {
  const poll = await import('../../docs/tutorial/templates/verified-poll/domain.mjs');
  const host = pageHost('https://attested.test/');
  const /** @type {any} */ first = await openPoll(poll, host);
  assert.equal(await writeAs(first.app, 'poll', 'ask', { question: 'Lunch?', options: ['Pizza', 'Soup'] }), 'accepted');
  assert.equal(await writeAs(first.app, 'ballots', 'vote', { choice: 'Pizza' }), 'accepted');
  await first.app.sync();
  let /** @type {any} */ a = pageOwnerExtensions(first.app, { observations: poll.observations });
  await a.observationsReady;
  // The log declares the quorum in its signed consent
  assert.equal((await a.methods['observations.consentOf']('tally')).quorum, poll.TALLY_QUORUM);
  // A member attests the tally it holds: one of two. Neither shared nor delivered
  const { statement } = await a.methods['observations.attest']('tally');
  assert.equal((await first.app.query('chronolog.outbox', { attestations: 'tally', statement })).length, 1);
  await assert.rejects(a.methods['observations.share']('tally', { evidence: 'attested' }).then(shared => a.methods['observations.verify'](shared.packet)), /quorum_not_met/u);
  await assert.rejects(a.methods['outbox.send']('tally', 'self', { evidence: 'attested' }), /quorum_not_met/u);
  // The device's own run (once per window after a change) finds the same, and delivers nothing
  await settle(2_500);
  await a.close();
  assert.deepEqual(await tallyDeliveries(first.app), []);

  // A second device of the account: a member of the ballots group once it holds the key
  const second = await openPoll(poll, host);
  await first.app.sync(); await first.app.sync();
  await second.app.sync();
  assert.equal(await writeAs(second.app, 'ballots', 'vote', { choice: 'Soup' }), 'accepted');
  a = pageOwnerExtensions(first.app, { observations: poll.observations });
  const /** @type {any} */ b = pageOwnerExtensions(second.app, { observations: poll.observations });
  await Promise.all([a.observationsReady, b.observationsReady]);
  // Neither device is asked to attest: each does after the change, and once both signed the same tally one delivers it
  await until('attested delivery', [first.app, second.app], async () => (await tallyDeliveries(first.app))[0]);
  const /** @type {any} */ shared = await a.methods['observations.share']('tally', { evidence: 'attested' });
  const /** @type {any} */ verdict = await b.methods['observations.verify'](shared.packet);
  assert.deepEqual([verdict.evidence, verdict.result.value, verdict.coverage.count, verdict.consent.quorum], ['attested', { Pizza: 1, Soup: 1 }, 2, poll.TALLY_QUORUM]);
  // The page follows its own outbox as a visitor does, verifies the delivery on this device and says how
  const follower = observationExtensions(first.app, { fetch: host.fetchAs(null), followIntervalMs: 0 });
  await follower.methods['observations.connect']({ name: 'verified-tally', source: first.app.logId, page: host.base, domain: null, projection: poll.TALLY_PROJECTION });
  const /** @type {any} */ seen = await follower.methods['observations.get']('verified-tally');
  assert.deepEqual([seen.status, seen.evidence, seen.result.value], ['verified', 'attested', { Pizza: 1, Soup: 1 }]);
  assert.equal(observationStatusLabel(seen), 'Attested by 2 members');
  assert.equal(tallyLine(seen, poll.TALLY_QUORUM), 'Attested by 2 members: 2 ballots counted (2 signed ballots covered)');
  // The devices settle on one delivery: it calls for no further one while nothing changes
  await settle(2_000);
  const settled = (await tallyDeliveries(first.app)).at(-1).certificate;
  await settle(2_000);
  await first.app.sync(); await second.app.sync();
  assert.equal((await tallyDeliveries(first.app)).at(-1).certificate, settled);
  await follower.close(); await a.close(); await b.close();
  await first.app.close(); await second.app.close();
});

test('a non-member\'s attestation does not count: a writer outside the ballots group signs the members\' statement, and the quorum is refused', { timeout: 300_000 }, async () => {
  const poll = await import('../../docs/tutorial/templates/verified-poll/domain.mjs');
  const host = pageHost('https://non-member.test/');
  // The ballots group names the owner's account alone; a friend is a page writer, outside it
  const groups = { ballots: { members: ['account:owner'], topics: ['ballots'] } };
  const /** @type {any} */ first = await openPoll(poll, host, { groups });
  assert.equal(await writeAs(first.app, 'poll', 'ask', { question: 'Lunch?', options: ['Pizza', 'Soup'] }), 'accepted');
  assert.equal(await writeAs(first.app, 'ballots', 'vote', { choice: 'Pizza' }), 'accepted');
  await first.app.sync();
  const /** @type {any} */ a = observationExtensions(first.app, { declared: /** @type {any} */ (poll.observations), attestWindowMs: 50 });
  await a.ready;
  assert.equal((await first.app.session.submitAuthority([{ relation: 'grant', subject: accountSubject('acct:friend'), role: 'writer', target: 'page' }])).ok, true);
  const friend = await openPoll(poll, host, { account: 'acct:friend', groups });
  assert.equal(friend.app.can('write'), true);
  await first.app.sync(); await friend.app.sync();
  // The member attests; the friend holds no ballots key (it has no ballot to state a tally of), but
  // it can sign the statement once it is public and post that in the outbox, which accepts any
  // writer's attestation
  const { statement: digest } = await a.methods['observations.attest']('tally');
  const /** @type {any} */ packet = decodePageObservationPacket((await a.methods['observations.share']('tally', { evidence: 'attested' })).packet);
  const /** @type {any} */ outsider = observationExtensions(friend.app, { declared: /** @type {any} */ (poll.observations), attestWindowMs: 50 });
  await outsider.ready;
  await assert.rejects(outsider.methods['observations.attest']('tally'), /PAGE_OBSERVATION_PROOF_EMPTY/u);
  const statementRef = packet.certificate.page.statementRef;
  const statement = packet.nodes.find(node => `cas:sha256-${node.hash}` === statementRef).bytes;
  const message = new Uint8Array([...new TextEncoder().encode('chronolog/attest/v1'), ...statement]);
  const signature = Buffer.from(signMLDSA65Sync(friend.identity.signingSeed, message)).toString('base64');
  const posted = await friend.app.submit({ updates: [{ topic: 'chronolog.outbox', command: 'attest', input: { name: 'tally', statement: digest, signature } }] });
  assert.equal((await posted.materialized()).outcome, 'accepted');
  await friend.app.sync(); await first.app.sync();
  // Two signatures of the one statement, one member's: the quorum of two is not reached
  assert.equal((await first.app.query('chronolog.outbox', { attestations: 'tally', statement: digest })).length, 2);
  const /** @type {any} */ shared = await a.methods['observations.share']('tally', { evidence: 'attested' });
  // The certificate leaves the outsider's signature out, so it can neither count nor spoil the members' set
  const /** @type {any} */ attested = decodePageObservationPacket(shared.packet);
  const signers = Buffer.from(attested.nodes.find(node => `cas:sha256-${node.hash}` === attested.certificate.page.attestationsRef).bytes);
  assert.ok(signers.includes(Buffer.from(first.identity.publicKeyHex, 'hex')), 'the member signs');
  assert.ok(!signers.includes(Buffer.from(friend.identity.publicKeyHex, 'hex')), 'the non-member does not');
  await assert.rejects(a.methods['observations.verify'](shared.packet), /quorum_not_met/u);
  await assert.rejects(a.methods['outbox.send']('tally', 'self', { evidence: 'attested' }), /quorum_not_met/u);
  await settle(500);
  await a.close(); await outsider.close();
  assert.deepEqual(await tallyDeliveries(first.app), []);
  await first.app.close(); await friend.app.close();
});

test('a public poll: ballots in the public domain, an export not declared proved is delivered to the page itself as a replay anyone checks from the signed ballots', { timeout: 300_000 }, async () => {
  const poll = await import('../../docs/tutorial/templates/verified-poll/domain.mjs');
  const host = pageHost('https://public-poll.test/');
  const opened = await openPoll(poll, host, { groups: {} });
  assert.equal(await writeAs(opened.app, 'poll', 'ask', { question: 'Lunch?', options: ['Pizza', 'Soup'] }), 'accepted');
  assert.equal(await writeAs(opened.app, 'ballots', 'vote', { choice: 'Soup' }), 'accepted');
  await opened.app.sync();
  assert.equal(opened.app.genesis.domains.find(d => d.domain === opened.app.session.domainOfTopic('ballots')).privacy.content, 'public');
  // The template's tally, but not declared a proved export
  const { evidence: proved, ...declared } = poll.observations.exports[0];
  assert.equal(proved, 'proof');
  const store = new MemoryBytesStore();
  const options = { declared: { ...poll.observations, exports: [declared] }, store, attestWindowMs: 50 };
  const extensions = observationExtensions(opened.app, /** @type {any} */ (options));
  await extensions.ready;
  const delivered = await until('replay delivery', [opened.app], async () => (await tallyDeliveries(opened.app))[0]);
  // The outbox is in this very domain, so the delivery is a fact the replay covers: it calls for
  // no further delivery while nothing else changes
  await settle(600);
  assert.equal((await tallyDeliveries(opened.app)).at(-1).certificate, delivered.certificate);
  const /** @type {any} */ shared = await extensions.methods['observations.share']('tally', { evidence: 'replay' });
  const /** @type {any} */ verdict = await extensions.methods['observations.verify'](shared.packet);
  assert.deepEqual([verdict.evidence, verdict.result.value], ['replay', { Soup: 1 }]);
  assert.equal(observationStatusLabel({ status: 'verified', evidence: verdict.evidence }), 'Verified by replay');
  // A new ballot: a new replay is delivered
  assert.equal(await writeAs(opened.app, 'ballots', 'vote', { choice: 'Pizza' }), 'accepted');
  await until('new replay delivery', [opened.app], async () => (await tallyDeliveries(opened.app)).at(-1).certificate !== delivered.certificate);
  await settle(600);
  const renewed = (await tallyDeliveries(opened.app)).at(-1).certificate;
  await settle(600);
  assert.equal((await tallyDeliveries(opened.app)).at(-1).certificate, renewed);
  // The device opens the page again: what it delivered is not delivered twice
  await extensions.close();
  const reopened = observationExtensions(opened.app, /** @type {any} */ (options));
  await reopened.ready;
  await settle(600);
  await reopened.close();
  assert.equal((await tallyDeliveries(opened.app)).at(-1).certificate, renewed);
  await opened.app.close();
});

test('a public poll whose tally is declared a proved export is still refused as a replay, by name, and the device delivers nothing for it', { timeout: 300_000 }, async () => {
  const poll = await import('../../docs/tutorial/templates/verified-poll/domain.mjs');
  const host = pageHost('https://public-proved.test/');
  const opened = await openPoll(poll, host, { groups: {} });
  assert.equal(await writeAs(opened.app, 'poll', 'ask', { question: 'Lunch?', options: ['Pizza', 'Soup'] }), 'accepted');
  assert.equal(await writeAs(opened.app, 'ballots', 'vote', { choice: 'Soup' }), 'accepted');
  await opened.app.sync();
  assert.equal(opened.app.genesis.domains.find(d => d.domain === opened.app.session.domainOfTopic('ballots')).privacy.content, 'public');
  const /** @type {any} */ extensions = observationExtensions(opened.app, { declared: /** @type {any} */ (poll.observations), attestWindowMs: 50 });
  await extensions.ready;
  const [tally] = await extensions.methods['observations.exports']();
  assert.equal(tally.evidence, 'proof');
  await assert.rejects(extensions.methods['observations.share']('tally', { evidence: 'replay' }), /PAGE_OBSERVATION_REPLAY_REFUSED/u);
  await assert.rejects(extensions.methods['outbox.send']('tally', 'self', { evidence: 'replay' }), /PAGE_OBSERVATION_REPLAY_REFUSED/u);
  // Nothing to attest over a public domain, and no proof yet: the run after the change delivers nothing
  await settle(500);
  await extensions.close();
  assert.deepEqual(await tallyDeliveries(opened.app), []);
  await opened.app.close();
});
