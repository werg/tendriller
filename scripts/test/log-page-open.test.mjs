// How `openLogPage` (session/log-page.mjs) returns: a device that kept the page's log opens from
// its own store with no round trip to the log service (AGENTS.md rule 8) and catches up in the
// background; a new device syncs before it returns; housekeeping that fails is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { onTimeline } from '../../session/timeline.mjs';
import { BASE, imports, openLogPage, pageHost, topics, handKeys } from './helpers/log-page-host.mjs';

/** A fetch that holds every log service request (all but the host's `log/page` answer) while `held`. */
function gate(fetcher) {
  let release, held = true, released = new Promise(resolve => { release = resolve; });
  const requests = [];
  const fetch = async (input, init) => {
    const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
    if (path.startsWith('/_tendril/log/') && path !== '/_tendril/log/page') {
      requests.push(path);
      if (held) await released;
    }
    return fetcher(input, init);
  };
  return { fetch, requests, open: () => { held = false; release(); } };
}

const settle = (promise, ms) => Promise.race([promise.then(() => 'opened'), new Promise(resolve => setTimeout(() => resolve('waiting'), ms))]);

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
  assert.deepEqual(again.app.topic('notes').map(n => n.text), ['kept'], 'it shows what it kept at once');
  assert.ok(again.app.isAdministrator());
  // Its catch-up sync is in flight, held at the service, until the service answers
  assert.ok(held.requests.length > 0, 'the catch-up sync was started');
  held.open();
  assert.deepEqual(await again.background, { failures: [] });
  assert.deepEqual(again.app.topic('notes').map(n => n.text), ['kept', 'later']);
  for (const s of [again, second]) await s.app.close();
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

test('housekeeping that fails after a warm open is reported, not thrown or dropped', { timeout: 120_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const ownerStore = new MemoryBytesStore();
  const definition = { id: 'notes', version: '1', commands: {}, queries: {} };
  const first = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0, stateDefinition: async () => {} , definition });
  assert.deepEqual(await first.background, { failures: [] });
  await first.app.close();
  // The log service is down (every RPC answers 503) and the host refuses the app's definition
  const owner = host.fetchAs('acct:owner');
  const down = async (input, init) => {
    const path = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url).pathname;
    if (path.startsWith('/_tendril/log/') && path !== '/_tendril/log/page') return Response.json({ error: 'LOG_SERVICE_UNAVAILABLE: down' }, { status: 503 });
    return owner(input, init);
  };
  const marks = [];
  const stop = onTimeline(entry => { if (entry.name === 'log-page:background-failed') marks.push(entry.detail); });
  try {
    const again = await openLogPage({ base: BASE, store: ownerStore, imports, topics, fetch: down, builtins, syncIntervalMs: 0, definition,
      stateDefinition: async () => { throw Object.assign(Error('Stating the application definition failed (403)'), { code: 'PAGE_DEFINITION_REFUSED' }); } });
    assert.equal(again.created, false);
    const { failures } = await again.background;
    assert.deepEqual(failures.map(f => f.step).sort(), ['definition', 'sync']);
    assert.equal(failures.find(f => f.step === 'definition').code, 'PAGE_DEFINITION_REFUSED');
    assert.deepEqual(marks.map(m => m.step).sort(), ['definition', 'sync']);
    await again.app.close();
  } finally { stop(); }
});
