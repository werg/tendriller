// A window's device saves (app-saves.mjs) take the shared saves' signature (shared-gui.mjs): the
// History bar (app-timeline.mjs) saves a private app's step as `save(..., action, false, { preview })`,
// and a shared window's recovery copy hands over bytes it already encoded as `{ packed }`. The
// device copy once took `packed` where the timeline passes `false`, so no private step was ever kept.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryIndexedDB } from './helpers/memory-indexeddb.mjs';
import { fake } from './helpers/fake.mjs';

globalThis.indexedDB = fake((memoryIndexedDB()));
const { appSaves, encode } = await import('../../docs/tutorial/templates/desktop/app-saves.mjs');

const bytes = new TextEncoder().encode(JSON.stringify({ tiles: [1, 2, 3, 4] }));
const branch = { id: 'fifteen-1', app: 'fifteen', title: 'Fifteen', entries: [] };

test('a private app\'s step saves as the History bar asks, and a shared window\'s recovery copy keeps the bytes it encoded', async () => {
  const saves = appSaves('page-a');
  // app-timeline.mjs capture(): the shared saves' signature, with no inverse and a window picture
  const saved = await saves.save(branch, bytes, 'Move 1', null, '/', { summary: 'Move 1', verdict: 'saved' }, false);
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.head, saved.entries[0].id);
  assert.equal(saved.entries[0].length, bytes.length);
  assert.ok(saved.entries[0].size > 0);
  assert.deepEqual(new Uint8Array(await saves.load(saved, saved.entries[0], { id: 'fifteen' })), bytes);

  // shared-gui.mjs: a recovery copy of bytes already encoded for the shared save
  const packed = await encode(bytes);
  const held = await saves.save({ id: 'recovery-w1', app: 'fifteen', entries: [], recovery: {} }, bytes, 'Edit', null, '/', { kind: 'snapshot', summary: 'Recovery', verdict: 'saved' }, false, { packed });
  assert.equal(held.entries[0].digest, packed.digest);
  assert.equal(held.entries[0].size, packed.blob.size);
});

test('a step saved over a copy another tab moved on is refused, and the copy keeps its steps', async () => {
  const saves = appSaves('page-b');
  const first = await saves.save(branch, bytes, 'Move 1', null, '/', { summary: 'Move 1', verdict: 'saved' }, false);
  const second = await saves.save(first, new TextEncoder().encode('{"tiles":[2,1]}'), 'Move 2', first.head, '/', { summary: 'Move 2', verdict: 'saved' }, false);
  assert.equal(second.entries.length, 2);
  await assert.rejects(saves.save(first, bytes, 'Stale', first.head, '/', { summary: 'Stale', verdict: 'saved' }, false),
    /This copy changed in another tab/u);
  const [kept] = await saves.list();
  assert.deepEqual(kept.entries.map(entry => entry.label), ['Move 1', 'Move 2']);
});

test('in-flight pending recovery copies awaiting finality never block further shared edits', async () => {
  const saves = appSaves('page-pending-cap');
  const packed = await encode(bytes);
  // Simulate 12 consecutive shared saves accepted into the log and awaiting finality (pending)
  for (let i = 0; i < 12; i++) {
    const held = await saves.save(
      { id: `recovery-p-${i}`, app: 'excalidraw', entries: [], recovery: { window: 'win-1' } },
      bytes, `Stroke ${i}`, null, '/', { kind: 'snapshot', summary: 'Recovery', verdict: 'saved' }, false, { packed },
    );
    await saves.pending(held, `gui.op-${i}`);
  }
  // A 13th edit must still succeed cleanly
  const next = await saves.save(
    { id: 'recovery-p-12', app: 'excalidraw', entries: [], recovery: { window: 'win-1' } },
    bytes, 'Stroke 12', null, '/', { kind: 'snapshot', summary: 'Recovery', verdict: 'saved' }, false, { packed },
  );
  assert.equal(next.entries.length, 1);
});
