import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { suggestCadence } from '../../docs/tutorial/consumers/listener-cadence.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

/** @typedef {import('@tendriller/tools/workspace').Workspace} Workspace */

const listener = fileURLToPath(new URL('../../docs/tutorial/consumers/scheduled-listener.sh', import.meta.url));
const slot = offset => new Date(Date.now() - offset * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function fixture(t) {
  const cwd = ownedTempDir('tendril-schedule-');
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const file = join(cwd, 'adapter');
  writeFileSync(file, `#!/bin/bash
case $1 in
  fail)
    if [[ $2 == wait ]]; then echo partial-output; exit 1; fi
    echo fallback;;
  block)
    touch entered
    while [[ ! -e release ]]; do sleep 0.05; done
    echo finished;;
  pending)
    until [[ -e input || $2 == check ]]; do sleep 0.05; done
    if [[ -e input && ! -e handled ]]; then cat input; fi;;
  print)
    printf '%s %s\\n' "$2" "$3";;
esac
`);
  const start = (kind, { ago = 0, cadence = 300 } = {}) => new Promise(resolve => {
    execFile('bash', [listener, slot(ago), String(cadence), '--', 'bash', file, kind], { cwd, timeout: 5000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout: stdout.trim(), stderr }));
  });
  const put = (name, value = '') => writeFileSync(join(cwd, name), value);
  const untilFile = async name => {
    for (let i = 0; i < 80 && !existsSync(join(cwd, name)); i++) await delay(25);
    assert(existsSync(join(cwd, name)), name + ' did not appear');
  };
  return { start, put, untilFile };
}

test('recommends initial active cadence and backs off only with supplied empty count', () => {
  assert.deepEqual([0, 2, 3, 6, 9, 999].map(emptyRuns => suggestCadence({ emptyRuns })), [300, 300, 600, 1200, 1800, 1800]);
  assert.equal(suggestCadence({ base: 480, ceiling: 600, emptyRuns: 3 }), 600);
  assert.throws(() => suggestCadence({ base: 301, ceiling: 300 }), RangeError);
});

test('caps the wait at 270s, shortens late starts, skips expired and rejects a future slot', { skip: process.platform !== 'linux' }, async t => {
  const { start } = fixture(t);
  assert.equal((await start('print')).stdout, 'wait 270');
  assert.match((await start('print', { ago: 260 })).stdout, /^wait (1[89]|20)$/);
  assert.equal((await start('print', { ago: 295 })).code, 75);
  assert.equal((await start('print', { ago: -60 })).code, 64);
});

test('holds the lock while waiting, then a later invocation can attach', { skip: process.platform !== 'linux' }, async t => {
  const { start, put, untilFile } = fixture(t);
  const first = start('block');
  try {
    await untilFile('entered');
    assert.equal((await start('print')).code, 75);
  } finally { put('release'); }
  assert.equal((await first).stdout, 'finished');
  assert.equal((await start('print')).stdout, 'wait 270');
});

test('discards partial output on failure and runs one quick fallback', { skip: process.platform !== 'linux' }, async t => {
  const { start } = fixture(t);
  assert.equal((await start('fail')).stdout, 'fallback');
});

test('returns early, replays a discarded result and leaves acknowledgements to the receiver', { skip: process.platform !== 'linux' }, async t => {
  const { start, put } = fixture(t);
  const first = start('pending');
  await delay(100);
  put('input', 'receipt-1');
  assert.equal((await first).stdout, 'receipt-1');
  assert.equal((await start('pending')).stdout, 'receipt-1');
  put('handled');
  assert.equal((await start('pending')).stdout, '');
});

test('owner chat receipts reject outsiders and do not contain private content', async () => {
  const { eligibleOwnerChat } = await import('../../docs/tutorial/consumers/owner-chat-receipts.mjs');
  const owner = { owner_account_id: 'owner', id: 'page' };
  // The page log's members: the log joined each device to an account
  const member = (principalHex, accountId, capabilities = ['read', 'write']) => ({ principalHex, accountId, role: 'writer', capabilities, wrapKey: true });
  const members = [member('owner-key', 'owner'), member('guest-key', 'guest'), member('reader', 'owner', ['read']),
    { principalHex: 'forged', role: 'writer', capabilities: ['read', 'write'], wrapKey: true }];
  const chat = (author, operationId, channel = 'chat') => ({ author, operationId, channel, text: 'private' });
  const feed = { applicationId: 'app', value: { messages: [
    chat('owner-key', '1'), chat('owner-key', '1'), chat('owner-key', '2', 'internal'),
    chat('guest-key', '3'), chat('forged', '4'), chat('reader', '5'),
  ] } };
  const result = eligibleOwnerChat(owner, feed, members);
  assert.equal(result.receipts.size, 1);
  assert.match([...result.receipts][0], /^[a-f0-9]{64}$/);
  assert.notEqual(result.identity, eligibleOwnerChat({ ...owner, id: 'another' }, feed, members).identity);
  assert.throws(() => eligibleOwnerChat({ ...owner, owner_account_id: 'unverified' }, feed, members), /No verified owner device/);
});


const { acknowledge, parseInboxArgs, readOwnerInbox, resolveInbox } = await import('../../docs/tutorial/consumers/owner-chat-inbox.mjs');

function ownerFixture(t) {
  const checkpoint = ownedTempDir('tendril-direct-inbox-');
  t.after(() => rmSync(checkpoint, { force: true, recursive: true }));
  const members = [{ principalHex: 'key', accountId: 'owner', role: 'writer', capabilities: ['read', 'write'], wrapKey: true }];
  const chat = operationId => ({ channel: 'chat', author: 'key', operationId, text: 'not sent' });
  let messages = [chat('old')], id = 'page', nextChange = null, opens = 0, closes = 0, queries = 0, contextOptions;
  let sync = async () => {};
  /** @type {(path: string, signal?: AbortSignal) => Promise<unknown>} */
  let host = async () => ({ id, owner_account_id: 'owner' });
  const session = {
    sync: () => sync(),
    caughtUp: () => sync(),
    async query(topic) { queries++; assert.equal(topic, 'agentFeed'); return { value: { messages } }; },
    members() { return members; },
    async *changes({ signal = undefined } = {}) {
      if (nextChange) { const advance = nextChange; nextChange = null; if (advance()) yield {}; return; }
      await delay(50, null, { signal });
    },
  };
  const workspace = /** @type {typeof fake<Pick<Workspace, 'page' | 'pageContext' | 'pageModule'>>} */ (fake)({
    async page(ref) { return { id: ref === 'example' ? id : ref }; },
    async pageContext(ref, options) {
      assert(ref === 'example' || ref === 'page');
      contextOptions = Object.keys(options).sort();
      return { host: { async request(path, { signal }) { return host(path, signal); } },
        page: { id, applicationId: 'app', slug: ref } };
    },
    async pageModule() {
      return { async openPage() { opens++; return { session, async close() { closes++; } }; } };
    },
  });
  return {
    checkpoint, workspace, run: (mode, extra={}) => readOwnerInbox({ workspace, page: 'example', mode,
      checkpoint, ...extra }),
    add(op) { messages = [...messages, chat(op)]; },
    onChange(fn) { nextChange = fn; },
    changeIdentity() { id = 'replacement'; },
    onSync(fn) { sync = fn; },
    onHost(fn) { host = fn; },
    queries: () => queries,
    opened: () => opens, closed: () => closes, contextOptions: () => contextOptions,
  };
}

test('single native reader baselines old chat, catches a gap, and deduplicates after ack', async t => {
  const f = ownerFixture(t);
  assert.deepEqual(await f.run('init'), { initialized: true });
  assert.deepEqual(f.contextOptions(), ['signal']);
  assert.deepEqual(await f.run('check'), { new: [] });
  f.add('gap');
  const first = await f.run('check');
  assert.match(first.new[0], /^[a-f0-9]{64}$/);
  assert(!JSON.stringify(first).includes('not sent'));
  assert.deepEqual(await f.run('check'), first);
  acknowledge(f.checkpoint, first.new[0]);
  acknowledge(f.checkpoint, first.new[0]);
  assert.deepEqual(await f.run('check'), { new: [] });
  const opens = f.opened();
  f.changeIdentity();
  await assert.rejects(f.run('check'), { code: 'INBOX_IDENTITY_CHANGED' });
  assert.equal(f.opened(), opens, 'must stop before opening replacement identity');
  assert.equal(f.opened(), f.closed());
});

test('native change exits early in the same process, distinct from startup or retry', async t => {
  const f = ownerFixture(t);
  await f.run('init');
  f.onChange(() => { f.add('new-live'); return true; });
  const trace = [];
  const result = await f.run('wait', { waitMs: 2000, trace: value => trace.push(value) });
  assert.equal(result.new.length, 1);
  assert.deepEqual(trace, ['opening', 'host-catch-up', 'listening', 'watch-match']);
  assert.equal(f.opened(), f.closed());
});

test('broken native change stream fails closed and the same reader can retry retained work', async t => {
  const f = ownerFixture(t);
  await f.run('init');
  f.onChange(() => { f.add('after-disconnect'); return false; });
  await assert.rejects(f.run('wait', { waitMs: 2000 }), { code: 'INBOX_CHANGE_STREAM_ENDED' });
  assert.equal((await f.run('check')).new.length, 1);
  assert.equal(f.opened(), f.closed());
});

test('stock adapter exposes relay selection, keeps auto as default, and rejects legacy-like modes', () => {
  assert.deepEqual(parseInboxArgs(['example', 'wait', '270']), { page: 'example', mode: 'wait', arg: '270', waitMs: 270_000 });
  // The removed relay transport option is an unknown argument
  assert.throws(() => parseInboxArgs(['example', '--transport', 'relay', 'check', '0']), { code: 'INBOX_ARGUMENT_INVALID' });
  assert.throws(() => parseInboxArgs(['example', 'wait', '271']), { code: 'INBOX_ARGUMENT_INVALID' });
});


test('slug and canonical page ID share one retained checkpoint', async t => {
  const f = ownerFixture(t);
  const a = await resolveInbox(f.workspace, 'example', f.checkpoint);
  const b = await resolveInbox(f.workspace, 'page', f.checkpoint);
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, await resolveInbox(f.workspace, 'another', f.checkpoint));
  await f.run('init', a);
  f.add('alias');
  const [receipt] = (await f.run('check', b)).new;
  acknowledge(a.checkpoint, receipt);
  assert.deepEqual(await f.run('check', b), { new: [] });
});

test('init and retained checks wait for the host, never baseline an unsynced local projection', async t => {
  const f = ownerFixture(t);
  f.onSync(async () => { throw new Error('host unreachable'); });
  await assert.rejects(f.run('init'), { code: 'INBOX_HOST_NOT_SYNCED' });
  assert.equal(f.queries(), 0);
  assert(!existsSync(join(f.checkpoint, 'checkpoint.json')));
  f.onSync(async () => { f.add('previously-offline'); });
  await f.run('init');
  f.onSync(async () => {});
  assert.deepEqual(await f.run('check'), { new: [] });
  f.onSync(async () => { f.add('since-init'); });
  assert.equal((await f.run('check')).new.length, 1);
});

test('slow host catch-up is bounded, cleans up, and never creates a baseline', async t => {
  const f = ownerFixture(t);
  f.onSync(() => new Promise(() => {}));
  await assert.rejects(f.run('init', { deadline: Date.now() + 1520 }), { code: 'INBOX_TIMEOUT' });
  assert.equal(f.queries(), 0);
  assert.equal(f.opened(), f.closed());
  assert(!existsSync(join(f.checkpoint, 'checkpoint.json')));
});

test('a host that never describes the page is bounded by the deadline', async t => {
  const f = ownerFixture(t);
  f.onHost((_path, signal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))));
  await assert.rejects(f.run('init', { deadline: Date.now() + 1520 }), { code: 'INBOX_TIMEOUT' });
  assert.equal(f.opened(), 0);
  assert(!existsSync(join(f.checkpoint, 'checkpoint.json')));
});

test('an otherwise empty listening window checks retained history again before returning', async t => {
  const f = ownerFixture(t);
  await f.run('init');
  let syncs = 0;
  f.onSync(async () => { if (++syncs === 2) f.add('near-close'); });
  const trace = [];
  assert.equal((await f.run('wait', { waitMs: 8, trace: value => trace.push(value) })).new.length, 1);
  assert.equal(syncs, 2);
  assert.equal(trace.at(-1), 'final-match');
});
