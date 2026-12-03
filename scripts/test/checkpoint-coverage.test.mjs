// The checkpoint writer's after-the-fact check: an export is uploaded only when its header covers
// exactly the folded (held) envelope ids. Real Chronolog sessions and bundles.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createApplicationSession, createLogGenesis, defineApplication, defineCommand, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createCheckpointWriter } from '../../session/checkpoint-writer.mjs';

const NOTES = `export default {
  reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload], events: [] }; },
  query(state) { return Array.isArray(state) ? state : []; },
};`;
const definition = defineApplication({ id: 'checkpoint-coverage', version: '1', commands: {
  add: defineCommand({ description: 'Add a note', input: { type: 'string' }, prepare: text => [{ topic: 'notes', input: text }] }),
}, queries: {} });

async function writerFor(t, exportBundle) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const genesis = await createLogGenesis({
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, imports: { 'app/notes': NOTES }, topics: { notes: { module: 'app/notes' } },
  });
  const session = await createApplicationSession({ device, genesis: genesis.genesisBytes, casNodes: genesis.casNodes, definition, epochKeys: new Map([[0, genesis.epoch0Key]]) });
  t.after(() => session.close());
  for (let i = 0; i < 20; i++) await (await session.command('add', `note ${i}`)).materialized();
  const own = session.exportMaterializedSnapshot.bind(session);
  session.exportMaterializedSnapshot = () => exportBundle(own);
  const uploads = [], events = [];
  // A write ends in exactly one of these; the export it waits for can take a while under load.
  const TERMINAL = new Set(['stored', 'skipped', 'rejected', 'suppressed', 'due']);
  let settle = null;
  let now = 0;
  const timers = [];
  const writer = createCheckpointWriter({
    session,
    kind: 'agent', random: () => 0, counters: () => ({}), now: () => now,
    setTimer: (fn, ms) => { timers.push({ at: now + ms, fn }); return timers.length; }, clearTimer: () => {},
    upload: async bytes => { uploads.push(bytes.byteLength); return { stored: true, opCount: 20 }; },
    onEvent: event => {
      events.push(event.type === 'skipped' ? `skipped:${event.reason}` : event.type);
      if (TERMINAL.has(event.type)) settle?.();
    },
  });
  t.after(() => writer.close());
  const writeOnce = async ({ closedDuringWrite = false } = {}) => {
    const settled = new Promise(resolve => { settle = resolve; });
    writer.observe({ snapshotOps: -1 });
    await writer.evaluate();
    assert.ok(timers.length > 0, `the writer scheduled no write: ${events.join()}`);
    for (const timer of timers.splice(0)) { now = Math.max(now, timer.at); timer.fn(); }
    // Closing cancels the write without an outcome event. In that case wait for
    // the in-flight write to finish, so the no-upload assertion observes its end.
    const completed = closedDuringWrite ? (async () => {
      while (writer.pendingWork.writing) await setImmediate();
    })() : settled;
    // Wait for completion, not a fixed delay.
    let timeout;
    await Promise.race([completed, new Promise((_, reject) => { timeout = setTimeout(() => reject(Error(`no write outcome: ${events.join()}`)), 60_000); })])
      .finally(() => clearTimeout(timeout));
  };
  return { session, own, writer, uploads, events, writeOnce };
}

test('an export that covers exactly the held envelopes is uploaded', async t => {
  const { uploads, events, writeOnce } = await writerFor(t, own => own());
  await writeOnce();
  assert.equal(uploads.length, 1, events.join());
});

test('a stale export does not suppress a corrected export of the same held envelopes', async t => {
  let stale = null;
  const world = await writerFor(t, async own => stale ?? own());
  stale = await world.own();
  await (await world.session.command('add', 'newer than the bundle')).materialized();
  await world.writeOnce();
  assert.deepEqual(world.uploads, []);
  assert.ok(world.events.includes('skipped:coverage'), world.events.join());
  stale = null;
  await world.writeOnce();
  assert.equal(world.uploads.length, 1, 'coverage failure does not advance the operation mark or attempt timestamp');
});

test('closing during coverage inspection prevents an upload', async t => {
  const world = await writerFor(t, own => own());
  const factIds = world.session.factIds.bind(world.session);
  let checked = false;
  world.session.factIds = scope => {
    const ids = factIds(scope);
    return {
      size: ids.size,
      has(id) { checked = true; world.writer.close(); return ids.has(id); },
    };
  };
  await world.writeOnce({ closedDuringWrite: true });
  assert.equal(checked, true, 'the real signed bundle reaches its membership check');
  assert.deepEqual(world.uploads, [], 'the coverage await cannot outlive the writer');
});
