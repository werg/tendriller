// The verified-poll page's reads, through the definition session as the page holds it: a named
// query answers `{ applicationId, revision, value }`, and the page must show the value. It showed
// "No question yet" for an asked question (owner and visitors alike) when it read the envelope.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogService, MemoryBytesStore, createLogIdentity, createLogServiceHandler, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { bindApplicationSession } from '@chronolog/peer-session';
import { openLogPage } from '../../session/log-page.mjs';
import * as poll from '../../docs/tutorial/templates/verified-poll/domain.mjs';
import { readBallotCount, readPoll, readVoterCount } from '../../docs/tutorial/templates/verified-poll/view.mjs';

test('the verified-poll page reads the asked question and the ballot count through its definition session', { timeout: 120_000 }, async () => {
  const identity = createLogIdentity({ accountId: 'page-sequencer' });
  const service = new LogService({ identity, store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ service, call: (method, args) => service[method](...args) }, { prefix: '/_tendril/log' });
  let logId = null;
  const fetch = async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (url.pathname === '/_tendril/log/page') return Response.json({ logId, issuerPublicKeyHex: identity.publicKeyHex, anchorKeyHex: identity.publicKeyHex, finality: 'host', accountId: 'acct:owner', role: 'owner' });
    const res = await handler(new Request(url, init));
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
    return res;
  };
  const opened = await openLogPage({ base: 'https://poll.test/', store: new MemoryBytesStore(), imports: poll.imports, topics: poll.topics, groups: poll.groups,
    privateLog: false, fetch, webSocket: false, syncIntervalMs: 0, watermarkLagMs: 10, builtins: createBuiltinRuntime(), definition: poll.definition });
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
