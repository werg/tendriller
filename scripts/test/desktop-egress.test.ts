// Network access approved by the person who started the program (docs/tutorial/templates/desktop/
// egress-approval.ts): remembered sites, the question queue, Always allow for writes, revoke, and one real gateway
// (@chronolog/wasm-os/http) releasing this owner's request and nobody else's.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createDriveWatch } from '@chronolog/wasm-os/drive-watch';
import { createEgressGateway, memoryHttpJournal, readHttpBody } from '@chronolog/wasm-os/http';
import { createOutside } from '@chronolog/wasm-os/outside';
import { keepSecret, memoryVault } from '@chronolog/wasm-os/vault';
import {
  approvalMemory, approvalText, askTendril, createApprover, keyOrigin, mountEgress,
  type ApprovalRequest, type Session, type Store,
} from '../../docs/tutorial/templates/desktop/egress-approval.ts';
import { importWasmOsModule } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { fake } from './helpers/fake.ts';

interface MemoryStorage extends Store {
  rows: Map<string, string>;
}

const memoryStorage = (): MemoryStorage => {
  const rows = new Map<string, string>();
  return {
    getItem: k => (rows.has(k) ? (rows.get(k) ?? null) : null),
    setItem: (k, v) => { rows.set(k, String(v)); },
    removeItem: k => { rows.delete(k); },
    rows,
  };
};
const PYPI = 'https://pypi.org';
/** What the Desktop takes from the OS package, with the keys of a new device. */
const osParts = () => ({ createEgressGateway, createOutside, createDriveWatch, device: { vault: memoryVault(), journal: memoryHttpJournal() } });
/** Servers that only say when they start and stop. */
const recorded = (say: (event: string, topic: string, owner: string) => void) => {
  const make = (kind: string) => (_: unknown, options?: { procTopic?: string; owner?: string }) => ({
    start() { say(`+${kind}`, options?.procTopic ?? '', options?.owner ?? ''); }, stop() { say(`-${kind}`, options?.procTopic ?? '', options?.owner ?? ''); },
  });
  return { createEgressGateway: make('gateway'), createOutside: make('outside'), createDriveWatch: make('watch'), device: osParts().device };
};

interface FakeSubmission {
  domain?: string;
  updates: Array<{
    input: {
      arguments: {
        pid: string;
        answers?: Array<{
          id: number;
          approval?: string;
          via?: string;
          signer?: string | null;
          parts: Array<{ head?: { status: number; headers?: [string, string][]; url?: string }; data?: string; end?: boolean; error?: string; message?: string }>;
        }>;
      };
    };
  }>;
}

interface WaitingProc {
  pid: string;
  owner: string;
  status: string;
  incarnation: number;
  argv: string[];
  waitReason: string;
  pendingContinuation: { stepId: string; incarnation: number; checkpointRoot: string };
  exchanges?: readonly { id: number; digest: string; method: string; url: string; headers: [string, string][]; body: null; n: number; got: number; taken: number }[];
}

test('Allow once asks again; Always allow remembers the site; Don’t allow refuses', async () => {
  const storage = memoryStorage();
  const memory = approvalMemory(storage, { now: () => 1000 });
  const asked: ApprovalRequest[] = [];
  const answers: Array<'once' | 'always' | 'deny'> = ['once', 'always', 'deny'];
  const approve = createApprover({ memory, ask: async request => { asked.push(request); return answers.shift() ?? ''; } });
  assert.equal(await approve({ origin: PYPI, method: 'GET', program: 'pip (Python)', pid: 'pip-1', url: PYPI + '/simple/x/' }), 'once');
  assert.equal(await approve({ origin: PYPI, method: 'GET', program: 'pip (Python)' }), 'origin', 'Always allow answers origin');
  assert.equal(await approve({ origin: PYPI, method: 'GET' }), 'origin', 'a remembered site does not ask');
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[0], { origin: PYPI, method: 'GET', program: 'pip (Python)', pid: 'pip-1', url: PYPI + '/simple/x/', urls: [PYPI + '/simple/x/'], canRemember: true });
  assert.deepEqual(memory.list(), [{ origin: PYPI, program: 'pip (Python)', at: 1000 }]);
  // Another site is asked about, and refused.
  assert.equal(await approve({ origin: 'https://example.org', method: 'GET' }), 'denied');
  // The memory is the profile's: a new page load reads it back.
  assert.equal(approvalMemory(storage).remembered(PYPI), true);
});

test('all sites: the page’s setting and this device’s own answer without a question; a key new to a site is asked about', async () => {
  const storage = memoryStorage(), memory = approvalMemory(storage);
  const asked: string[] = [];
  const answers = ['any', 'deny'];
  // What the OS package answers: the page lets everybody use pypi.org, and `any` leaves out this device's own network
  const allows = async (origin: string, any: boolean) => origin === PYPI || (any && origin !== 'https://localhost');
  const approve = createApprover({ memory, allows, ask: async request => { asked.push(request.origin); return answers.shift() ?? 'deny'; } });
  assert.equal(await approve({ origin: PYPI }), 'origin', 'the page allows it');
  assert.deepEqual(asked, []);
  assert.equal(await approve({ origin: 'https://example.org' }), 'origin', 'Allow all sites');
  assert.equal(await approve({ origin: 'https://example.com', method: 'POST' }), 'origin');
  assert.deepEqual(asked, ['https://example.org'], 'no question after that');
  assert.equal(approvalMemory(storage).any(), true, 'kept for the next page load');
  const key = { label: 'NPM_TOKEN', elsewhere: true } as NonNullable<ApprovalRequest['secrets']>[number];
  assert.equal(await approve({ origin: 'https://example.net', secrets: [key] }), 'denied');
  assert.equal(await approve({ origin: 'https://localhost' }), 'denied');
  memory.setAny(false);
  assert.equal(await approve({ origin: 'https://example.com' }), 'denied', 'taken back');
  assert.deepEqual(asked, ['https://example.org', 'https://example.net', 'https://localhost', 'https://example.com']);
});

test('Always allow remembers a site for later requests, including ones that send data', async () => {
  const memory = approvalMemory(memoryStorage(), { now: () => 1000 });
  const asked: ApprovalRequest[] = [];
  const answers: Array<'always' | 'deny'> = ['always', 'deny', 'always'];
  const approve = createApprover({ memory, ask: async request => { asked.push(request); return answers.shift() ?? ''; } });
  assert.equal(await approve({ origin: PYPI, method: 'POST', program: 'Python', pid: 'py-1', url: PYPI + '/upload' }), 'origin');
  assert.equal(asked.length, 1, 'the first write asks');
  assert.deepEqual(asked[0], { origin: PYPI, method: 'POST', program: 'Python', pid: 'py-1', url: PYPI + '/upload', urls: [PYPI + '/upload'], canRemember: true });
  assert.equal(approvalText(asked[0]).always, 'Always allow pypi.org');
  assert.match(approvalText(asked[0]).lead, /send data to pypi\.org \(POST\)/u);
  assert.deepEqual(memory.list(), [{ origin: PYPI, program: 'Python', at: 1000 }]);
  assert.equal(await approve({ origin: PYPI, method: 'POST' }), 'origin', 'a remembered site does not ask for a write');
  assert.equal(await approve({ origin: PYPI, method: 'GET' }), 'origin', 'a remembered site does not ask for a download');
  assert.equal(asked.length, 1);
  // Another site's write is asked about, and refused.
  assert.equal(await approve({ origin: 'https://example.org', method: 'PUT' }), 'denied');
  assert.equal(asked.length, 2);
  assert.equal(memory.remembered('https://example.org'), false);
  memory.revoke(PYPI);
  assert.equal(await approve({ origin: PYPI, method: 'DELETE' }), 'origin', 'a revoked site is asked again');
  assert.equal(asked.length, 3);
});

test('one answer for many addresses: the question counts and names every one of them', async () => {
  const urls = ['a', 'b', 'c'].map(name => `${PYPI}/simple/${name}/`);
  const asked: ApprovalRequest[] = [];
  const approve = createApprover({ memory: approvalMemory(memoryStorage()), ask: async request => { asked.push(request); return 'once'; } });
  assert.equal(await approve({ origin: PYPI, program: 'pip (Python)', url: urls[0], urls }), 'once');
  const text = approvalText(asked[0]);
  assert.match(text.lead, /download 3 files from/u);
  assert.match(text.note, /these 3 requests/u);
  assert.deepEqual([text.detail, ...(text.more?.urls ?? [])], urls);
  // One address: as before, with nothing to unfold
  await approve({ origin: PYPI, url: urls[0] });
  assert.equal(approvalText(asked[1]).more, null);
  assert.match(approvalText(asked[1]).note, /this one request/u);
});

test('revoking a site asks again next time; a dialog that fails or closes refuses', async () => {
  const memory = approvalMemory(memoryStorage());
  let asks = 0;
  const approve = createApprover({ memory, ask: async () => { asks++; return asks === 1 ? 'always' : ''; } });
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
  let release: ((value: 'always') => void) | undefined;
  let asks = 0;
  const approve = createApprover({ memory, ask: () => { asks++; return new Promise(resolve => { release = resolve; }); } });
  const first = approve({ origin: PYPI, program: 'pip (Python)' });
  const second = approve({ origin: PYPI, program: 'pip (Python)' });
  const third = approve({ origin: PYPI, method: 'POST', program: 'pip (Python)' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asks, 1, 'the later requests wait for the first answer');
  release?.('always');
  assert.deepEqual(await Promise.all([first, second, third]), ['origin', 'origin', 'origin']);
  assert.equal(asks, 1);
});

// A page session with one process tree; `submit` records what the gateway delivers.
function fakeSession(procs: Record<string, WaitingProc>) {
  const submitted: FakeSubmission[] = [];
  const simulated: unknown[] = [];
  const released: number[] = [];
  let listener: ((event: { changedTopics: string[] }) => void) | null = null;
  return {
    submitted, simulated, released,
    logId: 'log-1', publicKeyHex: 'f'.repeat(64) as NonNullable<Session['publicKeyHex']>,
    content: { put: async () => ({ hash: '0'.repeat(64) }), get: async () => null },
    async readView() {
      return {
        query: async (topic: string, input: { query?: string }) => (topic === 'procs' && input.query === 'list' ? { procs } : []),
        release: () => { released.push(1); },
      };
    },
    async submit(submission: FakeSubmission) {
      submitted.push(submission);
      for (const u of submission.updates) {
        const p = procs[u.input.arguments.pid];
        if (p) p.exchanges = [];
      }
      return { materialized: async () => ({ outcome: 'accepted' as const }) };
    },
    onChange(cb: (event: { changedTopics: string[] }) => void) { listener = cb; return () => { listener = null; }; },
    poke: () => listener?.({ changedTopics: ['procs'] }),
  };
}
const waiting = (pid: string, owner: string, url: string): WaitingProc => ({
  pid, owner, status: 'waiting', incarnation: 1, argv: ['/pkg/python3/bin/python3.wasm', '-m', 'pip', 'install', 'x'],
  waitReason: 'input',
  exchanges: [{ id: 1, digest: '1'.repeat(64), method: 'GET', url, headers: [], body: null, n: 0, got: 0, taken: 0 }],
  pendingContinuation: { stepId: 's-' + pid, incarnation: 1, checkpointRoot: 'cas:sha256-' + '1'.repeat(64) },
});

test('a real /dev/http server releases this owner’s approved request once, never another person’s', async () => {
  const procs: Record<string, WaitingProc> = {
    mine: waiting('mine', 'acct-me', 'https://pypi.org/simple/x/'),
    theirs: waiting('theirs', 'acct-them', 'https://pypi.org/simple/y/'),
  };
  const session = fakeSession(procs);
  const fetched: string[] = [];
  const asked: ApprovalRequest[] = [];
  const egress = mountEgress({
    session: session as unknown as Parameters<typeof mountEgress>[0]['session'], storage: memoryStorage(), ...osParts(),
    simulate: async () => fake({ states: {} }),
    ask: async request => { asked.push(request); return 'always'; },
    gatewayOptions: { fetchFn: async url => { fetched.push(String(url)); return new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } }); } },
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
  assert.equal(delivery.input.arguments.pid, 'mine');
  const [ans] = delivery.input.arguments.answers ?? [];
  assert.equal(ans?.approval, 'origin');
  assert.equal(ans?.parts[0]?.head?.status, 200);
  assert.equal(egress.memory.remembered('https://pypi.org'), true);
});

test('Retry network (nudge) releases a request that no change announced', async () => {
  const procs: Record<string, WaitingProc> = {};
  const session = fakeSession(procs);
  const fetched: string[] = [];
  const egress = mountEgress({
    session: session as unknown as Parameters<typeof mountEgress>[0]['session'], storage: memoryStorage(), ...osParts(), simulate: async () => fake({ states: {} }),
    ask: async () => 'once',
    gatewayOptions: { fetchFn: async url => { fetched.push(String(url)); return new Response('x'); } },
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
  const fetched: string[] = [];
  const egress = mountEgress({
    session: session as unknown as Parameters<typeof mountEgress>[0]['session'], storage: memoryStorage(), ...osParts(), simulate: async () => fake({ states: {} }),
    ask: async () => 'deny',
    gatewayOptions: { fetchFn: async url => { fetched.push(String(url)); return new Response('x'); } },
  });
  egress.setOwner('acct-me');
  for (let i = 0; i < 50 && !session.submitted.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  egress.stop();
  assert.deepEqual(fetched, []);
  const [ans] = session.submitted[0].updates[0].input.arguments.answers ?? [];
  assert.equal(ans?.approval, 'denied');
  assert.equal(ans?.parts[0]?.error, 'denied');
});

test('desktop HTTP listeners follow this owner’s waiting trees independently of duplicate child PIDs', () => {
  const events: string[] = [];
  const egress = mountEgress(fake({
    session: {}, storage: memoryStorage(), procTopic: 'proc-tree', ...recorded((event, topic) => { events.push(`${event} ${topic}`); }),
  }));
  const makeWaiting = (owner: string): NonNullable<Parameters<typeof egress.setTrees>[0]>[string] =>
    fake({ child: { pid: 'child', owner, exchanges: [{ id: 1 }], status: 'waiting' } });
  const trees = { 'proc-tree/a': makeWaiting('me'), 'proc-tree/b': makeWaiting('other') };
  egress.setTrees(trees);
  egress.setOwner('me');
  egress.setTrees(trees);
  egress.setOwner('other');
  egress.setTrees({});
  egress.stop();
  assert.deepEqual(events, ['+outside proc-tree/a', '-outside proc-tree/a', '+outside proc-tree/b', '-outside proc-tree/b']);
});

test('tendril asks one question at a time, and none for a program that gave up', async () => {
  const shown: { said: string; close: (value: string) => void }[] = [];
  const doc = fake<Document>({ createElement: () => ({}) });
  const ask = askTendril({ doc, openDialog: ({ body = [] }: { body?: (string | Node)[] } = {}) => fake({
    closed: new Promise<string>(close => { shown.push({ said: (body[1] as Node).textContent ?? '', close }); }),
  }) });
  const gone = new AbortController();
  const asked = ['one', 'two', 'three'].map((line, at) => ask({ words: [line], line, about: '', program: 'sh', signal: at === 1 ? gone.signal : null }));
  await new Promise(setImmediate);
  assert.deepEqual(shown.map(({ said }) => said), ['one']);
  gone.abort();
  shown[0]!.close('allow');
  await new Promise(setImmediate);
  assert.deepEqual(shown.map(({ said }) => said), ['one', 'three']);
  shown[1]!.close('');
  assert.deepEqual(await Promise.all(asked), [true, false, false]);
});

test('a program that streams answers or watches files is served from its first request until it ends', () => {
  const events: string[] = [];
  const egress = mountEgress(fake({
    session: {}, storage: memoryStorage(), procTopic: 'proc-tree', ...recorded((event, topic) => { events.push(`${event} ${topic}`); }),
  }));
  egress.setOwner('me');
  const say = (proc: object) => egress.setTrees({ 'proc-tree/n': fake({ n: { pid: 'n', owner: 'me', status: 'waiting', ...proc } }) });
  say({});
  assert.deepEqual(events, [], 'nobody asked for anything');
  say({ exchanges: [{ id: 1 }] });
  say({ status: 'runnable' });
  say({ watching: { drive: null, paths: ['/mnt/a'] } });
  assert.deepEqual(events.splice(0), ['+outside proc-tree/n', '+watch proc-tree/n'], 'between two requests it goes on');
  say({ status: 'exited' });
  assert.deepEqual(events, ['-outside proc-tree/n', '-watch proc-tree/n']);
  egress.setTrees({ 'proc-tree/o': fake({ o: { pid: 'o', owner: 'other', status: 'waiting', exchanges: [{ id: 1 }] } }) });
  assert.equal(events.length, 2, 'another person’s program is theirs to serve');
  egress.setTrees({ 'proc-tree/o': fake({ o: { pid: 'o', owner: 'other', status: 'waiting', exchanges: [{ id: 1 }, { id: 2, account: 'me', device: 'mine' }] } }) });
  assert.deepEqual(events.slice(2), ['+outside proc-tree/o'], 'what this person typed in a terminal of somebody else is theirs');
  egress.setTrees({ 'proc-tree/mine': fake({ p: { pid: 'p', owner: 'me', status: 'waiting', exchanges: [{ id: 1, account: 'other', device: 'theirs' }] } }) });
  assert.deepEqual(events.slice(3), ['-outside proc-tree/o'], 'and what somebody else typed in this person’s is not');
  egress.stop();
});

test('desktop HTTP listeners match device-key processes when signed in with an account id', () => {
  const started: Array<{ topic: string; owner: string }> = [];
  const deviceKey = 'ab'.repeat(32);
  const egress = mountEgress(fake({
    session: {}, storage: memoryStorage(), procTopic: 'proc-tree', deviceKey,
    ...recorded((event, topic, owner) => { if (event === '+outside') started.push({ topic, owner }); }),
  }));
  egress.setOwner('acc_signed_in_user');
  egress.setTrees({
    'proc-tree/npm-1': {
      'npm-1': { pid: 'npm-1', owner: deviceKey, ownerKey: deviceKey, exchanges: [{ id: 1, digest: '0'.repeat(64), method: 'GET', url: 'https://registry.npmjs.org/lodash', headers: [], body: null, n: 0, got: 0, taken: 0 }], status: 'waiting' },
    },
  });
  egress.stop();
  assert.deepEqual(started, [{ topic: 'proc-tree/npm-1', owner: 'acc_signed_in_user' }]);
});

test('what Node asks through /dev/http is asked here, and the key goes only where the person let it', async () => {
  const parts = osParts();
  const secret = await keepSecret(parts.device.vault, 'sk-test-0123456789abcdef', [], 'OPENAI_API_KEY');
  const exchange = { id: 1, digest: 'd'.repeat(64), method: 'GET', url: 'https://api.example.com/v1/models', headers: [['authorization', `Bearer ${secret.placeholder}`]], body: null, n: 0, got: 0, taken: 0 };
  const session = fakeSession(fake({ node: { pid: 'node', owner: 'acct-me', incarnation: 1, argv: ['/pkg/node/bin/node'], status: 'waiting', exchanges: [exchange] } }));
  const sent: Array<string | null> = [];
  const asked: ApprovalRequest[] = [];
  const storage = memoryStorage();
  approvalMemory(storage).remember('https://api.example.com');
  const egress = mountEgress({
    session: session as unknown as Session, storage, ...parts, simulate: async () => fake({ states: {} }),
    ask: async request => { asked.push(request); return 'once'; },
    gatewayOptions: { fetchFn: async (_, init) => { sent.push(new Headers(init?.headers).get('authorization')); return new Response('[]'); } },
  });
  egress.setOwner('acct-me');
  for (let i = 0; i < 50 && !session.submitted.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  egress.stop();
  assert.deepEqual(sent, ['Bearer sk-test-0123456789abcdef']);
  assert.deepEqual(asked.map(({ origin, program, secrets }) => ({ origin, program, secrets })),
    [{ origin: 'https://api.example.com', program: 'node', secrets: [{ label: 'OPENAI_API_KEY', elsewhere: true }] }], 'a remembered site is asked about before it gets a key');
  assert.match(approvalText(asked[0]).keys ?? '', /OPENAI_API_KEY.*has not had this before/u);
  assert.ok(!JSON.stringify(session.submitted).includes('sk-test'), 'the log never sees the key');
  assert.deepEqual((await parts.device.vault.all())[0].origins, ['https://api.example.com']);
});

test('a key that lies open in the page is said so once for a remembered site', async () => {
  const memory = approvalMemory(memoryStorage());
  const asked: ApprovalRequest[] = [];
  const approve = createApprover({ memory, ask: async request => { asked.push(request); return 'always'; } });
  assert.equal(await approve({ origin: PYPI }), 'origin');
  assert.equal(approvalText(asked[0]).exposed, null);
  assert.equal(await approve({ origin: PYPI, exposed: ['authorization'] }), 'origin');
  assert.match(approvalText(asked[1]).exposed ?? '', /everyone in this page can read \(authorization\)/u);
  assert.equal(await approve({ origin: PYPI, exposed: ['authorization'] }), 'origin');
  assert.equal(asked.length, 2, 'the third request needs no question');
});

test('a key is kept for a site, never for something that is none', () => {
  assert.equal(keyOrigin(' api.openai.com '), 'https://api.openai.com');
  assert.equal(keyOrigin('https://api.example.com/v1/'), 'https://api.example.com');
  for (const typed of ['', 'http://api.example.com', 'https://me:pw@example.com', 'not a site']) assert.equal(keyOrigin(typed), null, typed);
});

// A long answer is kept beside its receipt (over 4 KB): on a private page it is sealed like everything else there
for (const isPrivate of [true, false]) {
  test(`a long web answer is ${isPrivate ? 'sealed on a private page' : 'open on a public one'}, and the page reads it`, { timeout: 120_000 }, async t => {
    const { createLog, createLogIdentity, generateEpochKey, groupEpoch, LogApplicationSession, LogService } = await import('@chronolog/peer-session');
    const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
    const { createOs } = await importWasmOsModule('os.mjs');
    // Every byte the service is given to store
    const stored: Buffer[] = [];
    const store = new Proxy(new MemoryBytesStore(), {
      get(target, name) {
        const value = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const keep = (arg: unknown): void => {
            if (arg instanceof Uint8Array) stored.push(Buffer.from(arg));
            else if (Array.isArray(arg)) arg.forEach(keep);
            else if (arg && typeof arg === 'object') Object.values(arg).forEach(keep);
          };
          args.forEach(keep);
          return value.apply(target, args);
        };
      },
    });
    const host = new LogService({ identity: createLogIdentity(), store });
    const identity = createLogIdentity();
    const group = 'a7'.repeat(32);
    const key = generateEpochKey();
    const genesis = await createLog(host, {
      creator: identity,
      ...(isPrivate ? { initialGroups: [groupEpoch(group, key)] } : {}),
      settings: { '/': { readers: isPrivate ? { group } : 'public' } },
    });
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    if (isPrivate) app.session.setGroupKey(group, key);
    await app.sync();
    await createOs(app, { name: 'desktop', packages: {} });

    const gateways = {
      desktop: (fetchFn: typeof fetch) => {
        const egress = mountEgress({
          session: fake(app), storage: memoryStorage(), ...osParts(), ask: async () => 'once',
          simulate: async (_, submission) => fake(await app.simulate(fake(submission))), gatewayOptions: { fetchFn },
        });
        egress.setOwner('acct-me');
        return egress;
      },
    };
    for (const [name, start] of Object.entries(gateways)) {
      // Random, so that it is stored as it is and not compressed
      const body = crypto.getRandomValues(new Uint8Array(8192));
      const part = Buffer.from(body.subarray(100, 164));
      await app.write('vfs', 'writeFile', {
        command: 'writeFile',
        arguments: {
          path: `/.chronolog/requests/${name}.json`,
          text: JSON.stringify({ format: 'chronolog-http/v2', id: name, url: 'https://example.org/long.txt', method: 'GET' }),
          expectedVersion: 0, onConflict: 'reject',
        },
      });
      const gateway = start(async () => new Response(body, { headers: { 'content-type': 'application/octet-stream' } }));
      const answer = async (): Promise<{ text?: string } | null> =>
        (await app.query('vfs', { query: 'readRange', arguments: { path: `/.chronolog/responses/${name}.json`, encoding: 'utf8' } }).catch(() => null)) as { text?: string } | null;
      for (let i = 0; i < 200 && !(await answer())?.text; i++) await new Promise(resolve => setTimeout(resolve, 50));
      gateway.stop();
      const receipt = JSON.parse((await answer())?.text ?? 'null') as { status?: number; bodyRef?: string } | null;
      assert.equal(receipt?.status, 200, `${name}: ${JSON.stringify(receipt)}`);
      assert.ok(receipt?.bodyRef, 'too long for the receipt itself');
      assert.deepEqual(Buffer.from(await readHttpBody(fake(app), fake(receipt))), Buffer.from(body), 'the page reads it');
      await app.sync();
      assert.equal(stored.some(bytes => bytes.includes(part)), !isPrivate, `${name}: ${isPrivate ? 'the service never gets it in the clear' : 'the check finds an open one'}`);
    }
  });
}
