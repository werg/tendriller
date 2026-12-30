// How `openLogPage` (session/log-page.ts) returns: a device that kept the page's log opens from
// its own store with no round trip to the log service (AGENTS.md rule 8) and catches up in the
// background; a new device syncs before it returns; housekeeping that fails is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LogApplicationSession, LogSession, MemoryBytesStore, createBuiltinRuntime, encodeLogWire } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { onTimeline } from '../../session/timeline.ts';
import type { PageStepFailure } from '../../session/log-page.ts';
import { BASE, imports, openLogPage, pageHost, topics, handKeys, type TestPage } from './helpers/log-page-host.ts';

type NoteItem = { text: string };

/** A fetch that holds every log service request (all but the host's `log/page` answer) while `held`. */
function gate(fetcher: typeof globalThis.fetch): { fetch: typeof globalThis.fetch; requests: string[]; open: () => void } {
  let release!: () => void;
  let held = true;
  const released = new Promise<void>(resolve => { release = resolve; });
  const requests: string[] = [];
  const gatedFetch: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
    if (path.startsWith('/_tendril/log/') && path !== '/_tendril/log/page') {
      requests.push(path);
      if (held) await released;
    }
    return fetcher(input, init);
  };
  return { fetch: gatedFetch, requests, open: () => { held = false; release(); } };
}

const settle = <T>(promise: Promise<T>, ms: number): Promise<'opened' | 'waiting'> =>
  Promise.race([promise.then(() => 'opened' as const), new Promise<'waiting'>(resolve => setTimeout(() => resolve('waiting'), ms))]);

test('a device that kept the page opens without the log service and catches up in the background', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const ownerStore = new MemoryBytesStore();
  const first = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.deepEqual(await first.background, { failures: [] });
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).finalized();
  // Another device of the account writes while the first one is closed
  const second = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await handKeys(first);
  await first.app.close();
  await second.app.sync();
  await (await second.app.write('notes', 'add', { command: 'add', arguments: { text: 'later' } })).finalized();

  const held = gate(host.fetchAs('acct:owner'));
  const opening = openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: held.fetch, builtins, syncIntervalMs: 0 });
  assert.equal(await settle(opening, 10_000), 'opened', 'a warm open never waits on the log service');
  const again = await opening;
  assert.equal(again.created, false);
  assert.equal(again.joined, false);
  assert.deepEqual((again.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept'], 'it shows what it kept at once');
  assert.ok(again.app.isAdministrator());
  // Its catch-up sync is in flight, held at the service, until the service answers. It asks once its
  // request is signed, which the open does not wait for
  for (const until = Date.now() + 10_000; held.requests.length === 0 && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(held.requests.length > 0, 'the catch-up sync was started');
  held.open();
  assert.deepEqual(await again.background, { failures: [] });
  assert.deepEqual((again.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept', 'later']);
  for (const s of [again, second]) await s.app.close();
});

test('a returning visitor without an account opens a public page without the log service', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (store: MemoryBytesStore, fetch: typeof globalThis.fetch) =>
    openLogPage({ base: BASE, store, imports, topics, privateLog: false, fetch, builtins, syncIntervalMs: 0 });
  const owner = await open(new MemoryBytesStore(), host.fetchAs('acct:owner'));
  assert.deepEqual(await owner.background, { failures: [] });
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).finalized();

  // The first visit has nothing to show yet, so it waits for the service
  const visitorStore = new MemoryBytesStore();
  const early = gate(host.fetchAs(null));
  const arriving = open(visitorStore, early.fetch);
  assert.equal(await settle(arriving, 1_500), 'waiting', 'a first visit waits for the log service');
  early.open();
  const visit = await arriving;
  assert.equal(visit.joined, false);
  assert.deepEqual(await visit.background, { failures: [] });
  await visit.app.close();
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'later' } })).finalized();

  const held = gate(host.fetchAs(null));
  const opening = open(visitorStore, held.fetch);
  assert.equal(await settle(opening, 10_000), 'opened', 'a visitor who kept the page never waits on the log service');
  const again = await opening;
  assert.equal(again.joined, false);
  assert.deepEqual((again.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept'], 'it shows what it kept at once');
  held.open();
  assert.deepEqual(await again.background, { failures: [] });
  assert.deepEqual((again.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept', 'later']);
  for (const s of [again, owner]) await s.app.close();
});

test('a first visitor sees the log as its first answer has it, and what came since follows', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const opened = { base: BASE, imports, topics, privateLog: false, builtins };
  const owner = await openLogPage({ ...opened, store: new MemoryBytesStore(), fetch: host.fetchAs('acct:owner'), syncIntervalMs: 0 });
  assert.deepEqual(await owner.background, { failures: [] });
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).finalized();
  // Somebody writes while the first answer is on its way, and the service is slow to say more
  const asVisitor = host.fetchAs(null);
  let goOn!: () => void;
  const more = new Promise<void>(resolve => { goOn = resolve; });
  const slow: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
    if (/\/(?:newsSince|pullAfter)$/u.test(path)) await more;
    const answer = await asVisitor(input, init);
    if (path.endsWith('/boot')) await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'later' } })).finalized();
    return answer;
  };
  // The stream of changes opens with the page: whoever hears it asks at once what it missed before
  class Stream extends EventTarget {
    readyState = 0;
    constructor() { super(); setTimeout(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }, 0); }
    send() { this.dispatchEvent(new MessageEvent('message', { data: encodeLogWire({ ring: 'ring', cursor: 0, signals: [] }) })); }
    close() { this.readyState = 3; }
  }
  const opening = openLogPage({ ...opened, store: new MemoryBytesStore(), fetch: slow, signals: Stream as unknown as typeof WebSocket });
  assert.equal(await settle(opening, 20_000), 'opened', 'the first answer is enough');
  const visit = await opening;
  assert.deepEqual((visit.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept']);
  goOn();
  assert.deepEqual(await visit.background, { failures: [] });
  await visit.app.sync();
  assert.deepEqual((visit.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept', 'later']);
  for (const s of [visit, owner]) await s.app.close();
});

test('a new device syncs and joins before the open returns', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const first = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  const held = gate(host.fetchAs('acct:guest'));
  const opening = openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: held.fetch, builtins, syncIntervalMs: 0 });
  assert.equal(await settle(opening, 1_500), 'waiting', 'a device without the page waits for the log service');
  held.open();
  const guest = await opening;
  assert.equal(guest.joined, true);
  assert.ok(guest.app.isWriter());
  assert.deepEqual(await guest.background, { failures: [] });
  for (const s of [guest, first]) await s.app.close();
});

/** The requests a page's log service gets, by method, and what `answer` makes of each. */
function counted(fetcher: typeof globalThis.fetch, answer: (method: string, send: () => Promise<Response>) => Promise<Response> = (_, send) => send()): { fetch: typeof globalThis.fetch; writes: string[] } {
  const writes: string[] = [];
  return { writes, fetch: (input, init) => {
    const method = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname.split('/').at(-1)!;
    if (['openLog', 'submitEntries', 'submitTogether', 'putContent'].includes(method)) writes.push(method);
    return answer(method, () => fetcher(input, init));
  } };
}
const gathers = 'publishTogether' in LogSession.prototype;
const texts = (page: TestPage): string[] => (page.app.topic('notes') as NoteItem[]).map(n => n.text);

test('a creator that gathers its first writes gives the host all of them in one request', { timeout: 120_000, skip: !gathers && 'this Chronolog sends each write by itself' }, async () => {
  const host = pageHost(), builtins = createBuiltinRuntime(), store = new MemoryBytesStore(), sent = counted(host.fetchAs('acct:owner'));
  const first = await openLogPage({ base: BASE, store, imports, topics, fetch: sent.fetch, builtins, syncIntervalMs: 0, gather: true });
  for (const text of ['one', 'two']) assert.equal((await (await first.app.write('notes', 'add', { command: 'add', arguments: { text } })).materialized()).outcome, 'accepted');
  assert.deepEqual(sent.writes, [], 'nothing went out yet');
  await first.handIn!({ closes: true });
  assert.deepEqual(sent.writes, ['openLog']);
  assert.equal(first.app.session.pendingCount, 0);
  await first.app.close();
  // The device goes on with its page, and the account's next device finds all of it
  const again = await openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.equal(again.created, false);
  assert.deepEqual(await again.background, { failures: [] });
  assert.deepEqual(texts(again), ['one', 'two']);
  const second = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await handKeys(again);
  await second.app.sync();
  assert.deepEqual(texts(second), ['one', 'two']);
  for (const s of [again, second]) await s.app.close();
});

test('a log that goes to the host as it is made waits for its caller, and one the caller refuses never gets there', { timeout: 120_000 }, async () => {
  const host = pageHost(), builtins = createBuiltinRuntime(), sent = counted(host.fetchAs('acct:owner'));
  let atHost = -1;
  const first = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: sent.fetch, builtins, syncIntervalMs: 0, beforeOpen: async () => { atHost = sent.writes.length; } });
  assert.equal(atHost, 0);
  assert.equal(sent.writes[0], 'openLog');
  await first.app.close();
  const none = pageHost(), refused = counted(none.fetchAs('acct:owner'));
  await assert.rejects(openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: refused.fetch, builtins, syncIntervalMs: 0, beforeOpen: async () => { throw new Error('nobody listens'); } }), /nobody listens/);
  assert.deepEqual(refused.writes, []);
});

test('first writes that the host refuses together, or whose answer is lost, still arrive', { timeout: 120_000, skip: !gathers && 'this Chronolog sends each write by itself' }, async () => {
  const builtins = createBuiltinRuntime(), add = (page: TestPage) => page.app.write('notes', 'add', { command: 'add', arguments: { text: 'one' } });
  // Refused: the log opens with its first facts, and each write goes by itself
  let refusals = 0;
  const strict = pageHost(), picky = counted(strict.fetchAs('acct:owner'), (method, send) => method === 'openLog' && refusals++ === 0
    ? Promise.resolve(Response.json({ error: 'FORBIDDEN: not all at once' }, { status: 403 })) : send());
  const refused = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: picky.fetch, builtins, syncIntervalMs: 0, gather: true });
  await add(refused);
  await refused.handIn!();
  assert.equal(picky.writes.filter(method => method === 'openLog').length, 2);
  assert.equal(refused.app.session.pendingCount, 0);
  await refused.app.close();
  // Not reached: the hand-in fails, and once more in the same session sends all of it
  let cut = true;
  const away = counted(pageHost().fetchAs('acct:owner'), (method, send) => cut && method === 'openLog' ? Promise.reject(new TypeError('fetch failed')) : send());
  const twice = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: away.fetch, builtins, syncIntervalMs: 0, gather: true });
  await add(twice);
  await assert.rejects(twice.handIn!({ closes: true }), /fetch failed/);
  cut = false;
  await twice.handIn!({ closes: true });
  assert.equal(twice.app.session.pendingCount, 0);
  await twice.app.close();
  // Taken, but the answer is lost: the hand-in fails, and the next open finds the log and what was written
  let lose = true;
  const host = pageHost(), store = new MemoryBytesStore(), flaky = counted(host.fetchAs('acct:owner'), async (method, send) => {
    const answer = await send();
    if (method === 'openLog' && lose) throw new TypeError('fetch failed');
    return answer;
  });
  const lost = await openLogPage({ base: BASE, store, imports, topics, fetch: flaky.fetch, builtins, syncIntervalMs: 0, gather: true });
  await add(lost);
  await assert.rejects(lost.handIn!({ closes: true }), /fetch failed/);
  await lost.app.close();
  lose = false;
  const again = await openLogPage({ base: BASE, store, imports, topics, fetch: flaky.fetch, builtins, syncIntervalMs: 0, gather: true });
  assert.equal(again.created, false);
  assert.deepEqual(await again.background, { failures: [] });
  assert.deepEqual(texts(again), ['one'], 'there once');
  await again.app.close();
});

test('a new device gets in though the answer to any one question on the way is lost', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const first = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await (await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).finalized();
  await handKeys(first);
  // The service did what it was asked; only its answer got lost, as on a phone that changed networks
  await Promise.all(['page', 'attest', 'selfAdmit'].map(async route => {
    const asGuest = host.fetchAs(`acct:guest-${route.toLowerCase()}`);
    const seen: number[] = [];
    const lossy: typeof globalThis.fetch = async (input, init) => {
      const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
      if (path !== `/_tendril/log/${route}`) return asGuest(input, init);
      seen.push(Date.now());
      const answer = await asGuest(input, init);
      return seen.length > 1 ? answer : new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    };
    const guest = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: lossy, builtins, syncIntervalMs: 0 });
    assert.ok(guest.app.isWriter(), route);
    await guest.background;
    assert.ok(seen.length > 1, `${route} was asked again (asked ${seen.length} times)`);
    await guest.app.close();
  }));
  await first.app.close();
});

test('a device whose join reached the service too late to count for the others joins again and gets its key', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const settlement = { quietMs: 500, intervalMs: 20 }; // as a page's host closes the time (PAGE_HOST_SETTLEMENT)
  const first = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, settlement });
  await first.background;
  const asGuest = host.fetchAs('acct:guest');
  let joins = 0;
  const slow: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
    if (path === '/_tendril/log/selfAdmit' && joins++ === 0) {
      // While the join is on its way somebody writes, and the service closes the time it is dated at
      await first.app.write('notes', 'add', { command: 'add', arguments: { text: 'meanwhile' } });
      await new Promise(resolve => setTimeout(resolve, 3_500));
    }
    return asGuest(input, init);
  };
  const guest = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: slow, builtins, settlement });
  assert.ok(guest.app.isWriter(), 'the service took the join');
  const seen = () => first.app.session.authority.latest().registers.wrapKeys.has(guest.app.identity.id);
  const texts = () => ((guest.app.topic('notes') ?? []) as NoteItem[]).map(n => n.text);
  await handKeys(first);
  assert.deepEqual([seen(), texts()], [false, []], 'and nobody else counted it, so nobody gives the device a key');
  for (const until = Date.now() + 40_000; texts().length === 0 && Date.now() < until;) {
    await handKeys(first);
    await guest.app.sync();
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  assert.deepEqual([seen(), texts(), joins], [true, ['meanwhile'], 2]);
  for (const s of [guest, first]) await s.app.close();
});

test('housekeeping that fails after a warm open is reported, not thrown or dropped', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const ownerStore = new MemoryBytesStore();
  const definition = { id: 'notes', version: '1', commands: {}, queries: {} };
  const first = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, stateDefinition: async () => {}, definition });
  assert.deepEqual(await first.background, { failures: [] });
  await first.app.close();
  // The log service is down (every RPC answers 503) and the host refuses the app's definition
  const owner = host.fetchAs('acct:owner');
  const down: typeof globalThis.fetch = async (input, init) => {
    const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
    if (path.startsWith('/_tendril/log/') && path !== '/_tendril/log/page') return Response.json({ error: 'LOG_SERVICE_UNAVAILABLE: down' }, { status: 503 });
    return owner(input, init);
  };
  const marks: { step?: string }[] = [];
  const stop = onTimeline(entry => { if (entry.name === 'log-page:background-failed') marks.push(entry.detail as { step?: string }); });
  try {
    const again = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: down, builtins, syncIntervalMs: 0, definition,
      stateDefinition: async () => { throw Object.assign(Error('Stating the application definition failed (403)'), { code: 'PAGE_DEFINITION_REFUSED' }); } });
    assert.equal(again.created, false);
    const { failures } = await again.background as { failures: PageStepFailure[] };
    assert.deepEqual(failures.map(f => f.step).sort(), ['definition', 'sync']);
    assert.equal(failures.find(f => f.step === 'definition')?.code, 'PAGE_DEFINITION_REFUSED');
    assert.deepEqual(marks.map(m => m.step).sort(), ['definition', 'sync']);
    await again.app.close();
  } finally { stop(); }
});

/** Counts the application sessions opened while `run` runs. */
async function countingSessions<T>(run: () => Promise<T>): Promise<{ result: T; opened: () => number }> {
  const open = LogApplicationSession.open;
  let opened = 0;
  LogApplicationSession.open = function (this: typeof LogApplicationSession, ...args: Parameters<typeof open>) {
    opened += 1;
    return open.apply(this, args);
  };
  try { return { result: await run(), opened: () => opened }; } finally { LogApplicationSession.open = open; }
}

/** A write's outcome, or `stalled` when its fold never ends (a disposed sandbox stalls every fold). */
const writeOutcome = (page: TestPage, text: string): Promise<{ outcome: string; rejectionCode?: string }> => Promise.race([
  page.background.then(() => page.app.write('notes', 'add', { command: 'add', arguments: { text } })).then((op: { materialized(): Promise<{ outcome: string; rejectionCode?: string }> }) => op.materialized()),
  new Promise<{ outcome: string }>(resolve => setTimeout(() => resolve({ outcome: 'stalled' }), 30_000).unref()),
]);

test('a warm open the host answers for another account opens one session, signed in as that account', { timeout: 120_000 }, async () => {
  // The device kept the page as its owner; the host now names another account (a sign-in on this
  // device). The session it opened from what it kept is the page's: only its account changes
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const store = new MemoryBytesStore();
  const owner = await openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.deepEqual(await owner.background, { failures: [] });
  assert.equal(owner.accountId, 'acct:owner');
  assert.equal(owner.app.genesis.creatorAccountId, 'acct:owner', 'the page\'s creator owns it as its account');
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'kept' } })).finalized();
  await owner.app.close();
  const sandbox = new QuickJsSandbox({ builtins });
  const { result: guest, opened } = await countingSessions(() =>
    openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:guest'), builtins, sandbox, syncIntervalMs: 0 }));
  try {
    assert.equal(opened(), 1, 'one session per page open');
    assert.equal(guest.accountId, 'acct:guest', 'the page is open as the account the host names');
    assert.equal(guest.app.identity, guest.identity, 'the session holds the device keys the open returns');
    const done = await writeOutcome(guest, 'after sign-in');
    assert.equal(done.outcome, 'accepted', `the page folds with its sandbox (${done.rejectionCode ?? ''})`);
    assert.deepEqual((guest.app.topic('notes') as NoteItem[]).map(n => n.text), ['kept', 'after sign-in']);
  } finally {
    await guest.app.close();
  }
});

test('a warm open of a log the page replaced opens the page\'s log and keeps its one sandbox alive', { timeout: 120_000 }, async () => {
  // The device kept one log; the page's host now names another (the page was reset). The session
  // opened from what it kept is closed, and its close must not dispose the sandbox the page goes on using
  const builtins = createBuiltinRuntime();
  const store = new MemoryBytesStore();
  const before = pageHost();
  const old = await openLogPage({ base: BASE, store, imports, topics, fetch: before.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  assert.deepEqual(await old.background, { failures: [] });
  await old.app.close();
  const host = pageHost();
  const other = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
  await other.app.close();
  const sandbox = new QuickJsSandbox({ builtins });
  const page = await openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, sandbox, syncIntervalMs: 0 });
  try {
    assert.equal(page.app.logId, host.logId);
    assert.notEqual(page.app.logId, old.app.logId);
    const done = await writeOutcome(page, 'on the new log');
    assert.equal(done.outcome, 'accepted', `the page folds with its sandbox (${done.rejectionCode ?? ''})`);
    assert.deepEqual((page.app.topic('notes') as NoteItem[]).map(n => n.text), ['on the new log']);
  } finally {
    await page.app.close();
  }
});
