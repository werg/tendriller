// Network access approved by the person who started the program (docs/tutorial/templates/desktop/
// egress-approval.mjs): remembered sites, the question queue, writes that always ask, revoke, the
// page session as the gateway's app, the journal kept across reloads, and one real gateway
// (@chronolog/wasm-os/http) releasing this owner's request and nobody else's.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEgressGateway } from '@chronolog/wasm-os/http';
import {
  approvalMemory, approvalText, createApprover, egressApp, mountEgress, programLabel, storageJournal,
} from '../../docs/tutorial/templates/desktop/egress-approval.mjs';
import { fake } from './helpers/fake.mjs';

const memoryStorage = () => {
  const rows = new Map();
  return { getItem: k => (rows.has(k) ? rows.get(k) : null), setItem: (k, v) => rows.set(k, String(v)), removeItem: k => rows.delete(k), rows };
};
const PYPI = 'https://pypi.org';

test('Allow once asks again; Always allow remembers the site; Don’t allow refuses', async () => {
  const storage = memoryStorage();
  const memory = approvalMemory(storage, { now: () => 1000 });
  const asked = [];
  const answers = ['once', 'always', 'deny'];
  const approve = createApprover({ memory, ask: async request => { asked.push(request); return answers.shift(); } });
  assert.equal(await approve({ origin: PYPI, method: 'GET', program: 'pip (Python)', pid: 'pip-1', url: PYPI + '/simple/x/' }), 'once');
  assert.equal(await approve({ origin: PYPI, method: 'GET', program: 'pip (Python)' }), 'origin', 'Always allow answers origin');
  assert.equal(await approve({ origin: PYPI, method: 'GET' }), 'origin', 'a remembered site does not ask');
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[0], { origin: PYPI, method: 'GET', program: 'pip (Python)', pid: 'pip-1', url: PYPI + '/simple/x/', canRemember: true });
  assert.deepEqual(memory.list(), [{ origin: PYPI, program: 'pip (Python)', at: 1000 }]);
  // Another site is asked about, and refused.
  assert.equal(await approve({ origin: 'https://example.org', method: 'GET' }), 'denied');
  // The memory is the profile's: a new page load reads it back.
  assert.equal(approvalMemory(storage).remembered(PYPI), true);
});

test('a request that sends data always asks, even to a remembered site, and cannot be remembered', async () => {
  const memory = approvalMemory(memoryStorage());
  memory.remember(PYPI, 'pip (Python)');
  const asked = [];
  const approve = createApprover({ memory, ask: async request => { asked.push(request); return 'always'; } });
  assert.equal(await approve({ origin: PYPI, method: 'POST' }), 'once', 'Always for a write is only once');
  assert.equal(asked.length, 1, 'a write to a remembered site still asks');
  assert.equal(asked[0].canRemember, false);
  assert.equal(memory.list().length, 1);
  const text = approvalText(asked[0]);
  assert.equal(text.always, null);
  assert.match(text.lead, /send data to pypi\.org \(POST\)/u);
});

test('revoking a site asks again next time; a dialog that fails or closes refuses', async () => {
  const memory = approvalMemory(memoryStorage());
  let asks = 0;
  const approve = createApprover({ memory, ask: async () => { asks++; return asks === 1 ? 'always' : undefined; } });
  assert.equal(await approve({ origin: PYPI }), 'origin');
  memory.revoke(PYPI);
  assert.equal(memory.remembered(PYPI), false);
  assert.equal(await approve({ origin: PYPI }), 'denied', 'a revoked site is asked again; a closed dialog refuses');
  assert.equal(asks, 2);
  const failing = createApprover({ memory, ask: async () => { throw new Error('no document'); } });
  assert.equal(await failing({ origin: PYPI }), 'denied');
});

test('one question at a time: requests waiting behind an Always allow are answered by it', async () => {
  const memory = approvalMemory(memoryStorage());
  let release;
  let asks = 0;
  const approve = createApprover({ memory, ask: () => { asks++; return new Promise(resolve => { release = resolve; }); } });
  const first = approve({ origin: PYPI, program: 'pip (Python)' });
  const second = approve({ origin: PYPI, program: 'pip (Python)' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asks, 1, 'the second request waits for the first answer');
  release('always');
  assert.deepEqual(await Promise.all([first, second]), ['origin', 'origin']);
  assert.equal(asks, 1);
});

test('programs read as plain words', () => {
  assert.equal(programLabel({ argv: ['/pkg/python3/bin/python3.wasm', '-m', 'pip', 'install', 'numpy'] }), 'pip (Python)');
  assert.equal(programLabel({ argv: ['pip', 'install', 'x'] }), 'pip (Python)');
  assert.equal(programLabel({ argv: ['python3', 'fetch.py'] }), 'Python');
  assert.equal(programLabel({ argv: ['python3', '-m', 'chronolog_kernel'] }), 'the Python notebook');
  assert.equal(programLabel({ argv: ['/pkg/curlish'] }), 'curlish');
  assert.equal(programLabel({ pid: 'p-1' }), 'p-1');
});

test('the journal keeps receipts across a reload and drops the oldest past its size', async () => {
  const storage = memoryStorage();
  let t = 0;
  const journal = storageJournal(storage, { keep: 2, now: () => ++t });
  await journal.set('a', { phase: 'dispatching' });
  await journal.set('b', { phase: 'receipt', receipt: fake({ id: 'r' }) });
  assert.deepEqual(await storageJournal(storage).get('b'), { phase: 'receipt', receipt: { id: 'r' } });
  await journal.set('c', { phase: 'dispatching' });
  assert.equal(await journal.get('a'), null);
  await journal.delete('b');
  assert.equal(await journal.get('b'), null);
  assert.deepEqual(await journal.get('c'), { phase: 'dispatching' });
});

// A page session with one process tree; `submit` records what the gateway delivers.
function fakeSession(procs) {
  const submitted = [], simulated = [], released = [];
  let listener = null;
  return {
    submitted, simulated, released,
    logId: 'log-1', publicKeyHex: 'f'.repeat(64),
    content: { put: async () => ({ hash: '0'.repeat(64) }), get: async () => null },
    async readView() {
      return { query: async (topic, input) => (topic === 'procs' && input.query === 'list' ? { procs } : []), release: () => released.push(1) };
    },
    async submit(submission) { submitted.push(submission); return { materialized: async () => ({ outcome: /** @type {const} */ ('accepted') }) }; },
    onChange(cb) { listener = cb; return () => { listener = null; }; },
    poke: () => listener?.({ changedTopics: ['procs'] }),
  };
}
const waiting = (pid, owner, url) => ({
  pid, owner, status: 'waiting', incarnation: 1, argv: ['/pkg/python3/bin/python3.wasm', '-m', 'pip', 'install', 'x'],
  httpRequest: { format: 'chronolog-http/v2', id: 'r-' + pid, url, method: 'GET' }, waitReason: 'http:r-' + pid,
  pendingContinuation: { stepId: 's-' + pid, incarnation: 1, checkpointRoot: 'cas:sha256-' + '1'.repeat(64) },
});

test('the page session works as the gateway’s app: views are released, simulations are the shared ones', async () => {
  const session = fakeSession({});
  const calls = [];
  const app = egressApp(fake(session), { simulate: async (mode, submission) => { calls.push([mode, submission]); return fake({ states: {} }); } });
  assert.deepEqual(await app.query('procs', { query: 'list', arguments: {} }), { procs: {} });
  assert.equal(session.released.length, 1);
  await app.simulate({ updates: [] });
  assert.deepEqual(calls, [['shared', { updates: [] }]]);
  assert.equal(app.logId, 'log-1');
  assert.equal(app.publicKeyHex, 'f'.repeat(64));
});

test('a real gateway releases this owner’s approved request once, never another person’s', async () => {
  const procs = { mine: waiting('mine', 'acct-me', 'https://pypi.org/simple/x/'), theirs: waiting('theirs', 'acct-them', 'https://pypi.org/simple/y/') };
  const session = fakeSession(procs);
  const fetched = [];
  const asked = [];
  const egress = mountEgress({
    session: fake(session), storage: memoryStorage(), createEgressGateway,
    simulate: async () => fake({ states: {} }),
    ask: async request => { asked.push(request); return 'always'; },
    gatewayOptions: { fetchFn: async url => { fetched.push(url); return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }); } },
  });
  egress.setOwner('acct-me');
  await new Promise(resolve => setTimeout(resolve, 50));
  for (let i = 0; i < 50 && !session.submitted.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  egress.stop();
  assert.deepEqual(fetched, ['https://pypi.org/simple/x/'], 'only my process’s request leaves');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].program, 'pip (Python)');
  assert.equal(asked[0].pid, 'mine');
  assert.equal(session.submitted.length, 1);
  const [delivery] = session.submitted[0].updates;
  assert.equal(session.submitted[0].attest, true);
  assert.equal(session.submitted[0].domain, 'app');
  assert.equal(delivery.input.arguments.pid, 'mine');
  assert.equal(delivery.input.arguments.data.approval, 'origin');
  assert.equal(delivery.input.arguments.data.status, 200);
  assert.equal(egress.memory.remembered('https://pypi.org'), true);
});

test('Retry network (nudge) releases a request that no change announced', async () => {
  const procs = {};
  const session = fakeSession(procs);
  const fetched = [];
  const egress = mountEgress({
    session: fake(session), storage: memoryStorage(), createEgressGateway, simulate: async () => fake({ states: {} }),
    ask: async () => 'once',
    gatewayOptions: { fetchFn: async url => { fetched.push(url); return new Response('x'); } },
  });
  egress.setOwner('acct-me');
  await new Promise(resolve => setTimeout(resolve, 50));
  procs.mine = waiting('mine', 'acct-me', 'https://example.org/data.json');
  assert.deepEqual(fetched, [], 'nothing told the gateway yet');
  assert.equal(egress.nudge().activeCount, 1);
  for (let i = 0; i < 50 && !session.submitted.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  egress.stop();
  assert.deepEqual(fetched, ['https://example.org/data.json']);
});

test('nearest refused case: a denied request is delivered as a refusal and nothing is fetched', async () => {
  const session = fakeSession({ mine: waiting('mine', 'acct-me', 'https://example.org/data.json') });
  const fetched = [];
  const egress = mountEgress({
    session: fake(session), storage: memoryStorage(), createEgressGateway, simulate: async () => fake({ states: {} }),
    ask: async () => 'deny',
    gatewayOptions: { fetchFn: async url => { fetched.push(url); return new Response('x'); } },
  });
  egress.setOwner('acct-me');
  for (let i = 0; i < 50 && !session.submitted.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  egress.stop();
  assert.deepEqual(fetched, []);
  assert.equal(session.submitted[0].updates[0].input.arguments.data.approval, 'denied');
  assert.equal(session.submitted[0].updates[0].input.arguments.data.error, 'denied');
});

test('desktop HTTP listeners follow this owner’s waiting trees independently of duplicate child PIDs', () => {
  const events = [];
  const egress = mountEgress(fake({session:{}, storage:memoryStorage(), procTopic:'proc-tree',
    createEgressGateway: (_, options) => {
      assert.equal(options.watchFiles, false);
      return {start() { events.push('+' + options.procTopic); }, stop() { events.push('-' + options.procTopic); }};
    }}));
  const waiting = (/** @type {string} */ owner) => /** @type {Parameters<typeof egress.setTrees>[0][string]} */ (fake({child:{pid:'child', owner, httpRequest:{id:'r'}, status:'waiting'}}));
  const trees = {'proc-tree/a':waiting('me'), 'proc-tree/b':waiting('other')};
  egress.setTrees(trees);
  egress.setOwner('me');
  egress.setTrees(trees);
  egress.setOwner('other');
  egress.setTrees({});
  egress.stop();
  assert.deepEqual(events, ['+proc-tree/a','-proc-tree/a','+proc-tree/b','-proc-tree/b']);
});

test('desktop HTTP listeners match device-key processes when signed in with an account id', () => {
  const started = [];
  const deviceKey = 'ab'.repeat(32);
  const egress = mountEgress(fake({
    session: {},
    storage: memoryStorage(),
    procTopic: 'proc-tree',
    deviceKey,
    createEgressGateway: (_, options) => ({
      start() { started.push({ topic: options.procTopic, owner: options.owner }); },
      stop() {},
    }),
  }));
  egress.setOwner('acc_signed_in_user');
  egress.setTrees({
    'proc-tree/npm-1': {
      'npm-1': { pid: 'npm-1', owner: deviceKey, ownerKey: deviceKey, httpRequest: { id: 'req1', url: 'https://registry.npmjs.org/lodash' }, status: 'waiting' },
    },
  });
  egress.stop();
  assert.deepEqual(started, [{ topic: 'proc-tree/npm-1', owner: deviceKey }]);
});
