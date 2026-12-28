// A shared GUI save the log refuses as stale (`wm:gui_stale`: someone else's checkpoint landed
// first) merges with theirs (shared-gui.ts `save`). When the person typed on while it was in
// flight, the window's newer snapshot (app-timeline.ts `beforeRecovery`) is what merges: it rests
// on the same parent checkpoint. Only a real conflict keeps the edit in Apps -> Resume.
import test from 'node:test';
import assert from 'node:assert/strict';
import { memoryIndexedDB } from './helpers/memory-indexeddb.ts';
import { fake } from './helpers/fake.ts';

globalThis.indexedDB = fake<IDBFactory>(memoryIndexedDB() as unknown as Parameters<typeof fake<IDBFactory>>[0]);
const { sharedGui } = await import('../../docs/tutorial/templates/desktop/shared-gui.ts');
const { appSaves, encode } = await import('../../docs/tutorial/templates/desktop/app-saves.ts');
await import('../../docs/tutorial/templates/desktop/shared-points.ts');

type SharedGuiOptions = Parameters<typeof sharedGui>[0];
type SharedGuiSession = SharedGuiOptions['session'];

interface PointRecord {
  id: string;
  file: string;
  tabId: string;
  label: string;
  parent: string | null;
  path: string;
  action: Record<string, unknown>;
  digest: string;
  length: number;
  size: number;
  gzip: boolean;
  content: { id: string; bytes: number };
}

const app = { id: 'notes', build: 'notes-b1', title: 'Notes' };
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const parse = (bytes: Uint8Array): Record<string, unknown> => JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
let pages = 0;

// One shared window on a log that orders saves: a save on a head that moved is refused as stale
async function desktop(initial: Record<string, unknown> = { cells: { a: 'x = 1', b: 'y = 2', c: 'z = 3' } }, { unsettled = false, seats, identity }: { unsettled?: boolean; seats?: ({ author: string } | null)[]; identity?: { id: string; publicKey: string } } = {}) {
  const page = 'stale-merge-' + ++pages;
  const blobs = new Map<string, Uint8Array>();
  const log: PointRecord[] = [];
  const submitted: { point: PointRecord; accepted: boolean; outcome: { outcome: 'accepted' | 'rejected'; rejectionCode?: string } }[] = [];
  const session = {
    ...(identity && { identity }),
    content: {
      unpublished: 0,
      async put(bytes: Uint8Array) {
        const ref = { id: 'blob-' + blobs.size, bytes: bytes.length };
        blobs.set(ref.id, bytes.slice());
        return ref;
      },
      async get(ref: { id: string }) { return blobs.get(ref.id); },
    },
    async submit({ updates: [{ input }] }: { updates: readonly { input: { arguments: { point: PointRecord; base: string | null } } }[] }) {
      const point = input.arguments.point;
      const accepted = input.arguments.base === (log.at(-1)?.id ?? null);
      if (accepted) log.push(point);
      // `unsettled`: the save has folded here and the log has not ordered it yet, so a test may still refuse it
      const outcome: { outcome: 'accepted' | 'rejected'; rejectionCode?: string } = accepted
        ? { outcome: 'accepted' }
        : { outcome: 'rejected', rejectionCode: 'wm:gui_stale' };
      submitted.push({ point, accepted, outcome });
      return {
        materialized: async () => ({ ...outcome }),
        finalized: () => (unsettled ? new Promise(() => {}) : Promise.resolve(outcome)),
        inspect: async () => ({ materialized: outcome }),
      };
    },
  };
  // A checkpoint someone else's save put on the log
  async function land(id: string, value: Record<string, unknown>, parent: string | null) {
    const bytes = json(value);
    const { blob, digest, gzip } = await encode(bytes);
    const content = await session.content.put(new Uint8Array(await blob.arrayBuffer()));
    log.push({
      id,
      file: id,
      tabId: 'tab-bob',
      label: id,
      parent,
      path: '/',
      action: { kind: 'snapshot', summary: id },
      digest,
      length: bytes.length,
      size: blob.size,
      gzip,
      content,
    });
  }
  const win = () => ({ id: 'gui-notes', kind: 'gui', appName: app.id, build: app.build, title: app.title, epoch: 1, points: structuredClone(log), ...(seats && { seats }) }) as unknown as Parameters<ReturnType<typeof sharedGui>['mount']>[1] & { appName: string; build: string; points: typeof log };
  const statuses: ({ text?: string } | null | undefined)[] = [];
  const validated: { bytes: Uint8Array; route: unknown }[] = [];
  const shown: { reopen: Uint8Array }[] = [];
  let timeline!: SharedGuiOptions['mountTimeline'];
  let handle: ReturnType<ReturnType<typeof sharedGui>['mount']> | undefined;
  const mounted = new Promise<{ saves: Record<string, (...args: unknown[]) => Promise<unknown>>; branch: unknown }>(resolve => {
    timeline = (_body, options) => {
      const controller = {
        async validateCheckpoint(bytes: Uint8Array, route: unknown) { validated.push({ bytes, route }); return 'observed-' + validated.length; },
        async advance() { return true; },
        async flush() {},
        settling: () => false,
        render() {},
        destroy() {},
        seatsChanged() {},
        async mergeRecovery() { return null; },
        async reveal() {},
        kernelStatus() {},
        async applySave(save: { reopen?: Uint8Array }) { if (save.reopen) shown.push({ reopen: save.reopen }); },
      };
      resolve(options as unknown as { saves: Record<string, (...args: unknown[]) => Promise<unknown>>; branch: unknown });
      return controller;
    };
  });
  const gui = sharedGui({
    os: null as unknown as SharedGuiOptions['os'],
    session: fake<SharedGuiSession>(session as unknown as Parameters<typeof fake<SharedGuiSession>>[0]),
    tabId: 'tab-ada',
    canWrite: () => true,
    refresh: async () => handle?.update(win()),
    setSeat: async () => {},
    open: async () => {},
    focus() {},
    page,
    resumeRecovery() {},
    loadApp: async () => app,
    mountTimeline: timeline,
    pictures: false,
    contentVisibility: 'public',
  });
  await land('base', initial, null);
  handle = gui.mount(fake<HTMLElement>({ textContent: '' }), win(), next => statuses.push(next));
  const { saves, branch } = await mounted;
  return { options: await mounted, saves, branch, land, log, submitted, statuses, validated, shown, deviceSaves: appSaves(page), update: () => handle?.update(win()) };
}

interface SaveResult {
  saved: { head: string };
  reopen: Uint8Array;
  notice: string;
}

// Ada saves her first keystrokes on `base`; Bob's checkpoint lands first, so the log refuses hers
async function staleSave(bob: Record<string, unknown>, newer: Record<string, unknown> | null) {
  const desk = await desktop();
  await desk.land('bob', { cells: { a: 'x = 1', b: 'y = 2', c: 'z = 3', ...bob } }, 'base');
  const action = { kind: 'snapshot', summary: 'Ada edits a', scope: 'Cell a', observed: 'ada-1', verdict: 'saved', command: null };
  let asked = 0;
  const result = desk.saves.save(desk.branch, json({ cells: { a: 'x = 10', b: 'y = 2', c: 'z = 3' } }), 'Ada edits a', 'base', '/', action, false, {
    beforeRecovery: async () => { asked++; return newer ? { bytes: json(newer), label: 'Ada edits a and b', action: { observed: 'ada-2', scope: 'Cells a, b' } } : undefined; },
  }) as Promise<SaveResult>;
  return { ...desk, result: await result.then(value => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error })), asked: () => asked };
}
const kept = (statuses: ({ text?: string } | null | undefined)[]) => statuses.some(status => status?.text === 'Edit kept in Apps → Resume');

test('a stale save with newer typing merges that snapshot with a concurrent edit, keeps nothing in recovery and reopens with both edits', async () => {
  const desk = await staleSave({ c: 'z = 30' }, { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 3' } });
  assert.equal(desk.result.error, undefined, 'the newer snapshot merges instead of going to recovery');
  const { saved, reopen, notice } = desk.result.value!;
  assert.equal(notice, 'Independent edits merged.');
  assert.deepEqual(parse(reopen), { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 30' } }, 'the merge keeps the typing after the stale save');
  const merge = desk.log.at(-1)!;
  assert.equal(saved.head, merge.id);
  assert.equal(merge.parent, 'bob');
  assert.deepEqual(merge.action, {
    kind: 'merge',
    summary: 'Merged · Ada edits a and b',
    scope: 'Cells a, b',
    verdict: 'saved',
    basis: 'base',
    reconcile: 'json',
    observed: 'observed-1',
  }, 'the merge is named for the newer snapshot');
  assert.equal(desk.validated.length, 1, 'one validation of the merged bytes');
  assert.deepEqual(desk.validated[0].bytes, reopen);
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false, true]);
  assert.equal(kept(desk.statuses), false);
  await tick();
  await tick();
  await tick();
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
  assert.equal(copy.recovery?.pending, undefined, 'the recovery copy is offered back');
  assert.equal(copy.entries.at(-1)?.label, 'Ada edits a and b', 'the recovery copy is the newer snapshot');
  assert.deepEqual(parse(await desk.deviceSaves.load(copy, copy.entries.at(-1)!, app)), { cells: { a: 'x = 10', b: 'y = 20', c: 'z = 3' } });
});

test('a stale save with no newer typing merges its own bytes as before', async () => {
  const desk = await staleSave({ c: 'z = 30' }, null);
  assert.equal(desk.asked(), 1);
  const { reopen, notice } = desk.result.value!;
  assert.equal(notice, 'Independent edits merged.');
  assert.deepEqual(parse(reopen), { cells: { a: 'x = 10', b: 'y = 2', c: 'z = 30' } });
  assert.deepEqual(desk.log.at(-1)?.action, {
    kind: 'merge',
    summary: 'Merged · Ada edits a',
    scope: 'Cell a',
    verdict: 'saved',
    basis: 'base',
    reconcile: 'json',
    observed: 'observed-1',
  });
  assert.equal(kept(desk.statuses), false);
});

// The Notebook's checkpoints (the ipynb format lens): each cell is its own unit of change
const { fromIpynb, ipynbLens } = await import('../../docs/tutorial/shared/helpers/ipynb-lens.ts');
const { canonicalText } = await import('../../docs/tutorial/shared/helpers/format-lens.ts');
const notebook = fromIpynb({
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
  cells: [
    { id: 'load', cell_type: 'code', metadata: {}, outputs: [], execution_count: null, source: 'import csv\nrows = load("sales.csv")\n' },
    { id: 'total', cell_type: 'code', metadata: {}, outputs: [], execution_count: null, source: 'sum(rows)' },
  ],
});
const sourceOf = (doc: typeof notebook, id: string, source: string) =>
  ipynbLens.document({ ...doc, cells: doc.cells.map(cell => (cell.id === id ? { ...cell, source } : cell)) });
const cellsOf = (bytes: Uint8Array) =>
  (parse(bytes).cells as { id: string; source: string; conflict?: { of: string } }[]).map(({ id, source, conflict }) => ({ id, source, ...(conflict && { conflict }) }));

// Ada's save of `ada` on the notebook, refused because Bob's `bob` landed first
async function notebookStaleSave(bob: ReturnType<typeof sourceOf>, ada: ReturnType<typeof sourceOf>) {
  const desk = await desktop(JSON.parse(canonicalText(notebook)) as Record<string, unknown>);
  await desk.land('bob', JSON.parse(canonicalText(bob)) as Record<string, unknown>, 'base');
  const action = { kind: 'snapshot', summary: 'Edited cell 1', scope: 'Jupyter notebook', observed: 'ada-1', verdict: 'saved', command: null };
  const result = await (desk.saves.save(desk.branch, json(JSON.parse(canonicalText(ada))), 'Edited cell 1', 'base', '/', action, false, {
    beforeRecovery: async () => undefined,
  }) as Promise<SaveResult>).then(value => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
  return { ...desk, result };
}

test('a stale notebook save that edited another line of the same cell merges line by line and keeps nothing in recovery', async () => {
  const desk = await notebookStaleSave(
    sourceOf(notebook, 'load', 'import csv\nrows = load("sales-2026.csv")\n'),
    sourceOf(notebook, 'load', 'import csv, statistics\nrows = load("sales.csv")\n'),
  );
  assert.equal(desk.result.error, undefined, 'the edit merges instead of going to recovery');
  const { reopen, notice } = desk.result.value!;
  assert.equal(notice, 'Independent edits merged.');
  assert.deepEqual(
    cellsOf(reopen),
    [{ id: 'load', source: 'import csv, statistics\nrows = load("sales-2026.csv")\n' }, { id: 'total', source: 'sum(rows)' }],
    'both lines of the cell are kept',
  );
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false, true]);
  assert.equal(kept(desk.statuses), false);
});

test('a stale notebook save that changed the same line of a cell keeps both versions in the notebook, not in recovery', async () => {
  const desk = await notebookStaleSave(sourceOf(notebook, 'total', 'len(rows)'), sourceOf(notebook, 'total', 'max(rows)'));
  assert.equal(desk.result.error, undefined, 'a same-line edit is merged, not sent to recovery');
  const { reopen, notice } = desk.result.value!;
  assert.equal(notice, 'Edits merged · where both changed the same place, both versions are kept.', 'the notice says both versions are kept');
  const [load, total, mine, ...rest] = cellsOf(reopen);
  assert.deepEqual([load.id, total, rest], ['load', { id: 'total', source: 'len(rows)' }, []]);
  assert.deepEqual(mine.conflict, { of: 'total' }, "Ada's version sits beside the shared one, marked");
  assert.equal(mine.source, 'max(rows)');
  assert.equal(desk.validated.length, 1);
  assert.deepEqual(desk.submitted.map(save => save.accepted), [false, true]);
  assert.equal(kept(desk.statuses), false, 'nothing is kept in Apps → Resume');
  await tick();
  await tick();
  await tick();
  assert.deepEqual(await desk.deviceSaves.list(), [], 'the settled merge leaves no recovery copy');
});

// Two peers save on `base` and both fold at home as accepted; the log then orders one first
async function savedOnBase(bob: Record<string, unknown>) {
  const desk = await desktop(undefined, { unsettled: true });
  const action = { kind: 'snapshot', summary: 'Ada edits a', scope: 'Cell a', observed: 'ada-1', verdict: 'saved', command: null };
  await desk.saves.save(desk.branch, json({ cells: { a: 'x = 10', b: 'y = 2', c: 'z = 3' } }), 'Ada edits a', 'base', '/', action);
  const theirs = { cells: { a: 'x = 1', b: 'y = 2', c: 'z = 3', ...bob } };
  return {
    ...desk,
    async adaFirst() { await desk.land('bob', theirs, desk.log.at(-1)!.id); desk.update(); },
    async bobFirst() {
      desk.log.splice(1);
      Object.assign(desk.submitted[0].outcome, { outcome: 'rejected', rejectionCode: 'wm:gui_stale' });
      await desk.land('bob', theirs, 'base');
      desk.update();
    },
  };
}
const until = async (done: () => unknown) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
};

test('a save the log orders first stands as it was: a later checkpoint from a peer merges nothing', async () => {
  const desk = await savedOnBase({ c: 'z = 30' });
  await desk.adaFirst();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(desk.submitted.length, 1, 'nothing is saved again');
  assert.equal(desk.shown.length, 0);
  assert.equal(kept(desk.statuses), false);
});

test("a save superseded by a peer's earlier order is merged into theirs", async () => {
  const desk = await savedOnBase({ c: 'z = 30' });
  await desk.bobFirst();
  await until(() => desk.shown.length);
  assert.equal(desk.shown.length, 1, 'the window reopens with the merge');
  assert.deepEqual(parse(desk.shown[0].reopen), { cells: { a: 'x = 10', b: 'y = 2', c: 'z = 30' } }, 'both edits');
  assert.equal(desk.log.at(-1)?.parent, 'bob');
  assert.equal(kept(desk.statuses), false);
});

test("a superseded save that conflicts with the peer's edit is kept in Apps → Resume, never dropped", async () => {
  const desk = await savedOnBase({ a: 'x = 99' });
  await desk.bobFirst();
  await until(() => kept(desk.statuses));
  assert.ok(kept(desk.statuses), 'the person is told the edit is kept');
  assert.equal(desk.submitted.length, 1, 'nothing overwrites their edit');
  const [copy, ...others] = await desk.deviceSaves.list();
  assert.equal(others.length, 0);
  assert.equal(copy.recovery?.pending, undefined, 'the copy is offered back');
  assert.deepEqual(parse(await desk.deviceSaves.load(copy, copy.entries.at(-1)!, app)), { cells: { a: 'x = 10', b: 'y = 2', c: 'z = 3' } });
});

test('a turn-based window tells its app which side is this browser\'s: seats name principals, not signing keys', async () => {
  // A page session's identity: its principal, and the signing key the principal is a hash of
  const identity = { id: 'a'.repeat(64), publicKey: 'b'.repeat(3904) };
  const desk = await desktop({ cells: {} }, { identity, seats: [{ author: identity.id }, { author: 'c'.repeat(64) }] });
  const { seats } = desk.options as unknown as { seats: () => { mine: boolean; held: boolean }[] };
  assert.deepEqual(seats().map(seat => [seat.held, seat.mine]), [[true, true], [true, false]]);
});
