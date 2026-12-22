// A shared GUI save the log refuses as stale (`wm:gui_stale`: someone else's checkpoint landed
// first) merges with theirs (shared-gui.mjs `save`). When the person typed on while it was in
// flight, the window's newer snapshot (app-timeline.mjs `beforeRecovery`) is what merges: it rests
// on the same parent checkpoint. Only a real conflict keeps the edit in Apps -> Resume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryIndexedDB } from './helpers/memory-indexeddb.mjs';

globalThis.indexedDB = /** @type {any} */ (memoryIndexedDB());
const { sharedGui } = await import('../../docs/tutorial/templates/desktop/shared-gui.mjs');
const { appSaves, encode } = await import('../../docs/tutorial/templates/desktop/app-saves.mjs');
await import('../../docs/tutorial/templates/desktop/shared-points.mjs');

const app = { id: 'notes', build: 'notes-b1', title: 'Notes' };
const json = value => new TextEncoder().encode(JSON.stringify(value));
const parse = bytes => JSON.parse(new TextDecoder().decode(bytes));
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let pages = 0;

// One shared window on a log that orders saves: a save on a head that moved is refused as stale
async function desktop(initial = { cells: { a: 'x = 1', b: 'y = 2', c: 'z = 3' } }) {
  const page = 'stale-merge-' + ++pages;
  const blobs = new Map();
  const log = [];
  const submitted = [];
  const session = {
    content: {
      unpublished: 0,
      async put(bytes) { const ref = 'blob-' + blobs.size; blobs.set(ref, bytes.slice()); return ref; },
      async get(ref) { return blobs.get(ref); },
    },
    async submit({ updates: [{ input }] }) {
      const point = input.arguments.point;
      const accepted = input.arguments.base === (log.at(-1)?.id ?? null);
      if (accepted) log.push(point);
      submitted.push({ point, accepted });
      const outcome = accepted ? { outcome: 'accepted' } : { outcome: 'rejected', rejectionCode: 'wm:gui_stale' };
      return { materialized: async () => outcome, finalized: async () => outcome, inspect: async () => ({ materialized: outcome }) };
    },
  };
  // A checkpoint someone else's save put on the log
  async function land(id, value, parent) {
    const bytes = json(value);
    const { blob, digest, gzip } = await encode(bytes);
    const content = await session.content.put(new Uint8Array(await blob.arrayBuffer()));
    log.push({ id, file: id, tabId: 'tab-bob', label: id, parent, path: '/', action: { kind: 'snapshot', summary: id },
      digest, length: bytes.length, size: blob.size, gzip, content });
  }
  const win = () => ({ id: 'gui-notes', kind: 'gui', appName: app.id, build: app.build, title: app.title, epoch: 1, points: structuredClone(log) });
  const statuses = [];
  const validated = [];
  let timeline, handle;
  const mounted = new Promise(resolve => {
    timeline = (_body, options) => {
      const controller = {
        async validateCheckpoint(bytes, route) { validated.push({ bytes, route }); return 'observed-' + validated.length; },
        async advance() { return true; },
        async flush() {}, settling: () => false, render() {}, destroy() {}, async applySave() {},
      };
      resolve(options);
      return controller;
    };
  });
  const gui = sharedGui({
    os: null, session, tabId: 'tab-ada', canWrite: () => true,
    refresh: async () => handle?.update(win()),
    setSeat: async () => {}, open: async () => {}, focus() {}, page, resumeRecovery() {},
    loadApp: async () => app, mountTimeline: timeline, pictures: false, contentVisibility: 'public',
  });
  await land('base', initial, null);
  handle = gui.mount({ textContent: '' }, win(), next => statuses.push(next));
  const { saves, branch } = await mounted;
  return { saves, branch, land, log, submitted, statuses, validated, deviceSaves: appSaves(page) };
}

// Ada saves her first keystrokes on `base`; Bob's checkpoint lands first, so the log refuses hers
async function staleSave(bob, newer) {
  const desk = await desktop();
  await desk.land('bob', { cells: { a: 'x = 1', b: 'y = 2', c: 'z = 3', ...bob } }, 'base');
  const action = { kind: 'snapshot', summary: 'Ada edits a', scope: 'Cell a', observed: 'ada-1', verdict: 'saved', command: null };
  let asked = 0;
  const result = desk.saves.save(desk.branch, json({ cells: { a: 'x = 10', b: 'y = 2', c: 'z = 3' } }), 'Ada edits a', 'base', '/', action, false, {
    beforeRecovery: async () => { asked++; return newer ? { bytes: json(newer), label: 'Ada edits a and b', action: { observed: 'ada-2', scope: 'Cells a, b' } } : undefined; },
  });
  return { ...desk, result: await result.then(value => ({ value }), error => ({ error })), asked: () => asked };
}
const kept = statuses => statuses.some(status => status?.text === 'Edit kept in Apps → Resume');

test('a stale save with newer typing merges that snapshot with a concurrent edit, keeps nothing in recovery and reopens with both edits', async () => {
  const desk = await staleSave({ c: 'z = 30' }, { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 3' } });
  assert.equal(desk.result.error, undefined, 'the newer snapshot merges instead of going to recovery');
  const { saved, reopen, notice } = desk.result.value;
  assert.equal(notice, 'Independent edits merged.');
  assert.deepEqual(parse(reopen), { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 30' } }, 'the merge keeps the typing after the stale save');
  const merge = desk.log.at(-1);
  assert.equal(saved.head, merge.id);
  assert.equal(merge.parent, 'bob');
  assert.deepEqual(merge.action, { kind: 'merge', summary: 'Merged · Ada edits a and b', scope: 'Cells a, b', verdict: 'saved',
    basis: 'base', reconcile: 'json', observed: 'observed-1' }, 'the merge is named for the newer snapshot');
  assert.equal(desk.validated.length, 1, 'one validation of the merged bytes');
  assert.deepEqual(desk.validated[0].bytes, reopen);
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false, true]);
  assert.equal(kept(desk.statuses), false);
  await tick(); await tick(); await tick();
  assert.deepEqual(await desk.deviceSaves.list(), [], 'the settled merge leaves no recovery copy');
});

test('a stale save with newer typing that conflicts with the concurrent edit keeps the newer snapshot in recovery', async () => {
  // Bob changed b, and so did Ada after her first save: her first keystrokes alone would merge
  const desk = await staleSave({ b: 'y = 99' }, { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 3' } });
  assert.match(desk.result.error?.message ?? '', /^Concurrent edit · .* Your edit is saved on this device\.$/u);
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false], 'nothing merged is saved');
  assert.equal(desk.validated.length, 0);
  assert.ok(kept(desk.statuses), 'the edit is kept in Apps → Resume');
  const [copy, ...others] = await desk.deviceSaves.list();
  assert.equal(others.length, 0);
  assert.equal(copy.recovery.pending, undefined, 'the recovery copy is offered back');
  assert.equal(copy.entries.at(-1).label, 'Ada edits a and b', 'the recovery copy is the newer snapshot');
  assert.deepEqual(parse(await desk.deviceSaves.load(copy, copy.entries.at(-1), app)), { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 3' } });
});

test('a stale save with no newer typing merges its own bytes as before', async () => {
  const desk = await staleSave({ c: 'z = 30' }, null);
  assert.equal(desk.asked(), 1);
  const { reopen, notice } = desk.result.value;
  assert.equal(notice, 'Independent edits merged.');
  assert.deepEqual(parse(reopen), { cells: { a: 'x = 10', b: 'y = 2', c: 'z = 30' } });
  assert.deepEqual(desk.log.at(-1).action, { kind: 'merge', summary: 'Merged · Ada edits a', scope: 'Cell a', verdict: 'saved',
    basis: 'base', reconcile: 'json', observed: 'observed-1' });
  assert.equal(kept(desk.statuses), false);
});

// The Notebook's checkpoints (the ipynb format lens): each cell is its own unit of change
const { fromIpynb, ipynbLens } = await import('../../docs/tutorial/shared/helpers/ipynb-lens.mjs');
const { canonicalText } = await import('../../docs/tutorial/shared/helpers/format-lens.mjs');
const notebook = fromIpynb({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [
  { id: 'load', cell_type: 'code', metadata: {}, outputs: [], execution_count: null, source: 'import csv\nrows = load("sales.csv")\n' },
  { id: 'total', cell_type: 'code', metadata: {}, outputs: [], execution_count: null, source: 'sum(rows)' },
] });
const sourceOf = (doc, id, source) => ipynbLens.document({ ...doc, cells: doc.cells.map(cell => cell.id === id ? { ...cell, source } : cell) });
const cellsOf = bytes => parse(bytes).cells.map(({ id, source, conflict }) => ({ id, source, ...(conflict && { conflict }) }));

// Ada's save of `ada` on the notebook, refused because Bob's `bob` landed first
async function notebookStaleSave(bob, ada) {
  const desk = await desktop(JSON.parse(canonicalText(notebook)));
  await desk.land('bob', JSON.parse(canonicalText(bob)), 'base');
  const action = { kind: 'snapshot', summary: 'Edited cell 1', scope: 'Jupyter notebook', observed: 'ada-1', verdict: 'saved', command: null };
  const result = await desk.saves.save(desk.branch, json(JSON.parse(canonicalText(ada))), 'Edited cell 1', 'base', '/', action, false, {
    beforeRecovery: async () => undefined,
  }).then(value => ({ value }), error => ({ error }));
  return { ...desk, result };
}

test('a stale notebook save that edited another line of the same cell merges line by line and keeps nothing in recovery', async () => {
  const desk = await notebookStaleSave(sourceOf(notebook, 'load', 'import csv\nrows = load("sales-2026.csv")\n'),
    sourceOf(notebook, 'load', 'import csv, statistics\nrows = load("sales.csv")\n'));
  assert.equal(desk.result.error, undefined, 'the edit merges instead of going to recovery');
  const { reopen, notice } = desk.result.value;
  assert.equal(notice, 'Independent edits merged.');
  assert.deepEqual(cellsOf(reopen), [{ id: 'load', source: 'import csv, statistics\nrows = load("sales-2026.csv")\n' }, { id: 'total', source: 'sum(rows)' }],
    'both lines of the cell are kept');
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false, true]);
  assert.equal(kept(desk.statuses), false);
});

test('a stale notebook save that changed the same line of a cell keeps both versions in the notebook, not in recovery', async () => {
  const desk = await notebookStaleSave(sourceOf(notebook, 'total', 'len(rows)'), sourceOf(notebook, 'total', 'max(rows)'));
  assert.equal(desk.result.error, undefined, 'a same-line edit is merged, not sent to recovery');
  const { reopen, notice } = desk.result.value;
  assert.equal(notice, 'Edits merged · where both changed the same place, both versions are kept.', 'the notice says both versions are kept');
  const [load, total, mine, ...rest] = cellsOf(reopen);
  assert.deepEqual([load.id, total, rest], ['load', { id: 'total', source: 'len(rows)' }, []]);
  assert.deepEqual(mine.conflict, { of: 'total' }, 'Ada\'s version sits beside the shared one, marked');
  assert.equal(mine.source, 'max(rows)');
  assert.equal(desk.validated.length, 1);
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false, true]);
  assert.equal(kept(desk.statuses), false, 'nothing is kept in Apps → Resume');
  await tick(); await tick(); await tick();
  assert.deepEqual(await desk.deviceSaves.list(), [], 'the settled merge leaves no recovery copy');
});
