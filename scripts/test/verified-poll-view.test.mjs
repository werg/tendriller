// The verified-poll page's reads, through the definition session as the page holds it: a named
// query answers `{ applicationId, revision, value }`, and the page must show the value. It showed
// "No question yet" for an asked question (owner and visitors alike) when it read the envelope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { bindApplicationSession } from '@chronolog/peer-session';
import { openLogPage } from '../../session/log-page.mjs';
import * as poll from '../../docs/tutorial/templates/verified-poll/domain.mjs';
import { readBallotCount, readPoll, readVoterCount, tallyLine, verifiedCounts } from '../../docs/tutorial/templates/verified-poll/view.mjs';
import { observationStatusLabel } from '../../docs/tutorial/shared/helpers/verified-observations.mjs';
import { fake } from './helpers/fake.mjs';

test('the verified-poll page reads the asked question and the ballot count through its definition session', { timeout: 120_000 }, async () => {
  const identity = createLogIdentity();
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  let logId = null;
  const fetch = async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.pathname === '/_tendril/log/page') return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: 'acct:owner', role: 'owner' });
    const res = await handler(new Request(url, init));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  const opened = await openLogPage({ base: 'https://poll.test/', store: new MemoryBytesStore(), imports: poll.imports, topics: poll.topics, groups: poll.groups,
    privateLog: false, fetch, signals: false, syncIntervalMs: 0, builtins: createBuiltinRuntime(), definition: poll.definition });
  const session = bindApplicationSession(opened.app, poll.definition);
  try {
    assert.equal(await readPoll(session), null, 'no question before anyone asks');
    assert.equal(await readBallotCount(session), 0);
    await session.command('ask', { question: 'Ship the zk tally?', options: ['Yes', 'No'] }, { operationId: 'ask-1' });
    // The page shows the question its owner asked
    assert.deepEqual(await readPoll(session), { question: 'Ship the zk tally?', options: ['Yes', 'No'] });
    await session.command('vote', { choice: 'Yes' }, { operationId: 'vote-1' });
    assert.equal(await readBallotCount(session), 1);
    assert.equal(await readVoterCount(session), 1, 'an author holding the ballots key votes');
  } finally {
    await opened.app.close();
  }
});

test('a device votes once it can author and fold the ballots: before that, and without the key, it cannot', async () => {
  const status = { canAuthor: false };
  let asked = 0, keyed = false;
  const session = { status, query: async name => { asked++; if (!keyed) throw Object.assign(new Error('no key'), { code: 'GROUP_KEY_MISSING' }); return { value: name === 'count' ? 2 : null }; } };
  assert.equal(await readVoterCount(session), null, 'a device still joining cannot vote');
  assert.equal(asked, 0, 'and is not asked to fold ballots it cannot read');
  status.canAuthor = true;
  assert.equal(await readVoterCount(session), null, 'admitted, but without the ballots key yet');
  keyed = true;
  assert.equal(await readVoterCount(session), 2, 'read again on the status change: it votes');
});

test('the page says by which evidence this device verified the tally, or what it waits for', () => {
  const state = (/** @type {any} `any`: any evidence name */ evidence, extra = {}) => /** @type {typeof fake<NonNullable<Parameters<typeof tallyLine>[0]> & NonNullable<Parameters<typeof observationStatusLabel>[0]>>} */ (fake)({ status: 'verified', evidence, result: { present: true, value: { Pizza: 2, Soup: 1 } }, coverage: { count: 3 }, consent: { quorum: 2 }, ...extra });
  assert.equal(tallyLine(null, 2), 'No verified tally yet: 2 members attest it once they hold the same ballots, or the owner\'s agent proves it (page_observation_prove).');
  assert.equal(tallyLine({ status: 'pending', result: null }, 2), tallyLine(null, 2));
  assert.equal(tallyLine(state('attested'), 5), 'Attested by 2 members: 3 ballots counted (3 signed ballots covered)', 'the quorum the log declares, not the template\'s');
  assert.equal(tallyLine(state('page-proof'), 2), 'Proved: 3 ballots counted (3 signed ballots covered)');
  assert.equal(tallyLine(state('replay', { result: { present: true, value: { Pizza: 1 } }, coverage: { count: 1 } }), 2), 'Replayed from the signed ballots: 1 ballot counted (1 signed ballots covered)');
  assert.equal(observationStatusLabel(state('attested')), 'Attested by 2 members');
  assert.equal(observationStatusLabel(state('attested', { consent: { quorum: 1 } })), 'Attested by 1 member');
  assert.equal(observationStatusLabel(state('page-proof')), 'Verified by proof');
  assert.equal(observationStatusLabel(state('replay')), 'Verified by replay');
});

test('a tally is shown as verified only from a verified state, by the evidence it names, and an attested one is never called verified by replay', () => {
  const state = (/** @type {any} `any`: any status */ status, /** @type {any} `any`: also names the page does not know */ evidence, extra = {}) => /** @type {typeof fake<NonNullable<Parameters<typeof tallyLine>[0]> & NonNullable<Parameters<typeof observationStatusLabel>[0]>>} */ (fake)({ status, evidence, result: { present: true, value: { Pizza: 2, Soup: 1 } }, coverage: { count: 3 }, consent: { quorum: 2 }, ...extra });
  const none = tallyLine(null, 2);
  assert.equal(tallyLine(state('conflict', 'attested'), 2), 'Conflicting tallies: do not rely on any of them.', 'a conflicting result is no tally');
  assert.equal(verifiedCounts(state('conflict', 'attested')), null, 'a conflicting result is no tally to show');
  assert.equal(tallyLine(state('pending', 'attested'), 2), none, 'a pending result is no verified tally');
  assert.equal(tallyLine(state('verified', undefined), 2), none, 'a result of no named evidence is not called proved');
  assert.equal(tallyLine(state('verified', 'something-else'), 2), none);
  assert.deepEqual(verifiedCounts(state('verified', 'page-proof')), { Pizza: 2, Soup: 1 });
  assert.equal(tallyLine(state('behind', 'attested'), 2), 'Attested by 2 members, older than what this device has seen: 3 ballots counted (3 signed ballots covered)');
  assert.equal(observationStatusLabel(state('behind', 'attested')), 'Attested by 2 members, but older than what this device has seen',
    'an attested result is attested, never verified by replay');
  assert.equal(observationStatusLabel(state('incomparable', 'page-proof')), 'Verified by proof, but covers different facts than others seen');
  assert.equal(observationStatusLabel(state('verified', undefined)), 'Verified', 'unnamed evidence is not called a replay');
});
