import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalText, commutation, mergeKeyedDocument, mergeText } from '../../docs/tutorial/shared/helpers/format-lens.ts';
import {
  connectNotebook,
  fromIpynb,
  ipynbLens as lens,
  ipynbText,
  sourceStamp,
  type KernelRecord,
  type NotebookCell,
  type NotebookDocument,
} from '../../docs/tutorial/shared/helpers/ipynb-lens.ts';
import { reconcileGuiCheckpoint } from '../../docs/tutorial/shared/helpers/gui-reconcile.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

interface OutputData {
  data: Record<string, unknown>;
}

interface DocCell extends NotebookCell {
  id: string;
  order: string;
  outputs?: OutputData[];
  run?: { pid?: string; request?: string; at?: number; of?: string };
}

/** The document, with its merge rules. */
type Doc = Omit<NotebookDocument, 'cells'> & {
  cells: DocCell[];
  merge?: unknown;
};

interface NotebookAdapterApi {
  mode: string;
  save: () => Uint8Array;
  label: () => string;
  restore: (data: Uint8Array) => Promise<void>;
}

// A notebook as Jupyter writes it: multiline strings as line lists, keys in any order.
const file = {
  nbformat: 4,
  nbformat_minor: 5,
  metadata: { kernelspec: { name: 'python3', display_name: 'Python 3 (ipykernel)', language: 'python' } },
  cells: [
    { cell_type: 'markdown', id: 'intro', metadata: {}, source: ['# Explore\n', 'Sales by region.'] },
    {
      cell_type: 'code',
      id: 'load',
      metadata: {},
      execution_count: null,
      outputs: [],
      source: ['import csv\n', 'rows = list(csv.DictReader(open("/mnt/shared/sales.csv")))'],
    },
    { cell_type: 'code', id: 'total', metadata: {}, execution_count: null, outputs: [], source: 'sum(int(r["revenue"]) for r in rows)' },
  ],
};

/** The canonical document of a notebook. */
const notebookOf = (scene: unknown): Doc =>
  fake<Doc>(lens.document(scene as Parameters<typeof lens.document>[0]));
const base = (): Doc => fromIpynb(file) as unknown as Doc;
const cell = (doc: Doc, id: string): DocCell => {
  const found = doc.cells.find(item => item.id === id);
  assert.ok(found, `cell ${id} exists`);
  return found;
};
const edit = (doc: Doc, id: string, change: Partial<NotebookCell>): Doc =>
  notebookOf({ ...doc, cells: doc.cells.map(item => (item.id === id ? { ...item, ...change } : item)) });
const kernel = (step: number, extra: Partial<KernelRecord> = {}): KernelRecord => ({
  pid: 'nb-win-1-a',
  window: 'win-1',
  incarnation: 1,
  step,
  checkpointRoot: 'cas:sha256-' + String(step).padStart(64, '0'),
  count: step,
  implementation: 'python',
  python: '3.13.17',
  ...extra,
});
// A run names its record in the kernel's process tree (pid and request: who ran it is read there,
// never from the document), when it ran, and which source it executed (run.of).
const ran = (doc: Doc, id: string, count: number, textValue: string, step = count, by = 'Ada', at = 1765700000000 + step): Doc =>
  notebookOf({
    ...edit(doc, id, {
      execution_count: count,
      outputs: [{ output_type: 'execute_result', execution_count: count, data: { 'text/plain': textValue }, metadata: {} }],
      run: { pid: 'nb-w-1', request: 'r-' + by + '-' + step, at, of: sourceStamp(cell(doc, id).source) },
    }),
    kernel: kernel(step),
  });
const bytes = (doc: Doc): Uint8Array => new TextEncoder().encode(canonicalText(doc));
const decode = (data: Uint8Array): Doc => JSON.parse(new TextDecoder().decode(data)) as Doc;
const reconcile = (a: Doc, b: Doc, c: Doc) => reconcileGuiCheckpoint(bytes(a), bytes(b), bytes(c));

test('a notebook reads, exports and reads back as one document', () => {
  const doc = base();
  assert.equal(cell(doc, 'intro').source, '# Explore\nSales by region.', 'line lists join into one string');
  const shuffled = fromIpynb(JSON.stringify({ ...file, cells: file.cells.map(item => Object.fromEntries(Object.entries(item).reverse())) }));
  assert.equal(canonicalText(shuffled), canonicalText(doc));
  // Notebooks before nbformat 4.5 have no ids: positions and sources name them, the same each time.
  const unnamed = () => fromIpynb({ ...file, nbformat_minor: 4, cells: file.cells.map(({ id: _id, ...rest }) => rest) });
  assert.deepEqual(unnamed().cells.map(item => item.id), unnamed().cells.map(item => item.id));
  const run = ran(doc, 'total', 1, '20600');
  assert.equal(canonicalText(fromIpynb(ipynbText(run))), canonicalText(run), 'an exported file keeps its runs and order');
  assert.throws(() => fromIpynb({ cells: [] }), /not an nbformat 4 notebook/u);
});

// Cell edits as the Notebook makes them: a new cell has no order key, a moved cell loses its own.
const insert = (doc: Doc, after: string | null, item: NotebookCell): Doc => {
  const cells: NotebookCell[] = [...doc.cells];
  cells.splice(after === null ? 0 : cells.findIndex(entry => entry.id === after) + 1, 0, item);
  return notebookOf({ ...doc, cells });
};
const text = (id: string, source: string): NotebookCell => ({ id, cell_type: 'markdown', source, metadata: {} });
const remove = (doc: Doc, id: string): Doc => notebookOf({ ...doc, cells: doc.cells.filter(item => item.id !== id) });
const move = (doc: Doc, id: string, to: number): Doc => {
  const cells: NotebookCell[] = doc.cells.filter(item => item.id !== id);
  const { order: _order, ...moved } = cell(doc, id);
  cells.splice(to, 0, moved);
  return notebookOf({ ...doc, cells });
};
const ids = (doc: Doc): string[] => doc.cells.map(item => item.id);
const spelled = (data: Uint8Array): string => new TextDecoder().decode(data);
// The merge both ways round: no conflict, the same bytes, and a document the lens reads back unchanged.
async function both(baseDoc: Doc, a: Doc, b: Doc): Promise<{ decision: string; value: Doc }> {
  const one = await reconcile(baseDoc, a, b);
  const two = await reconcile(baseDoc, b, a);
  assert.deepEqual(one.conflicts ?? [], [], 'the merge refuses nothing');
  const oneBytes = present(one.bytes);
  const twoBytes = present(two.bytes);
  assert.equal(spelled(oneBytes), spelled(twoBytes), 'either argument order gives the same bytes');
  assert.equal(one.decision, two.decision);
  const value = decode(oneBytes);
  assert.equal(canonicalText(notebookOf(value)), spelled(oneBytes), 'the merged notebook is a canonical document');
  return { decision: present(one.decision), value };
}

test('merge: edits, runs and adds in different cells always merge, the same for either argument order', async () => {
  const doc = base();
  const mine = insert(edit(doc, 'intro', { source: '# Explore sales' }), 'intro', text('mine', 'Mine'));
  const theirs = insert(ran(doc, 'total', 1, '20600'), 'total', text('theirs', 'Theirs'));
  const { decision, value } = await both(doc, mine, theirs);
  assert.equal(decision, 'disjoint');
  assert.deepEqual(ids(value), ['intro', 'mine', 'load', 'total', 'theirs']);
  assert.equal(cell(value, 'intro').source, '# Explore sales');
  assert.equal(cell(value, 'total').outputs?.[0]?.data['text/plain'], '20600');
  assert.deepEqual(value.kernel, kernel(1), 'the run\'s kernel record survives the merge');
  assert.equal(commutation(doc, mine, theirs).decision, 'disjoint');
  // Two cells added at one place both stay, in id order.
  const two = await both(doc, insert(doc, 'intro', text('x', 'X')), insert(doc, 'intro', text('y', 'Y')));
  assert.deepEqual(ids(two.value), ['intro', 'x', 'y', 'load', 'total']);
});

test('merge: two edits to different lines of one cell merge line by line, and within a line character by character', async () => {
  const doc = edit(base(), 'load', { source: 'import csv\npath = "/mnt/shared/sales.csv"\nrows = list(csv.DictReader(open(path)))\n' });
  const mine = edit(doc, 'load', { source: 'import csv, statistics\npath = "/mnt/shared/sales.csv"\nrows = list(csv.DictReader(open(path)))\n' });
  const theirs = edit(doc, 'load', { source: 'import csv\npath = "/mnt/shared/sales.csv"\nrows = list(csv.DictReader(open(path, newline="")))\n' });
  const lines = await both(doc, mine, theirs);
  assert.equal(lines.decision, 'fields', 'a line merge, not a second version');
  assert.equal(cell(lines.value, 'load').source,
    'import csv, statistics\npath = "/mnt/shared/sales.csv"\nrows = list(csv.DictReader(open(path, newline="")))\n');
  assert.ok(!lines.value.cells.some(item => item.conflict), 'no second version');
  assert.deepEqual(mergeText('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n', 'a\nb\nC\nd\ne\n'), { value: 'A\nb\nC\nd\nE\n', conflict: false },
    'edits on separate lines merge however they interleave');
  assert.equal(mergeText('sum(int(r)) for r in rows', 'sum(int(r)) for r in rows / 100', 'sum(float(r)) for r in rows').value,
    'sum(float(r)) for r in rows / 100', 'a line edited in two places merges by character');
  const chars = await both(base(), edit(base(), 'total', { source: 'sum(int(r["revenue"]) for r in rows) / 100' }),
    edit(base(), 'total', { source: 'sum(float(r["revenue"]) for r in rows)' }));
  assert.equal(cell(chars.value, 'total').source, 'sum(float(r["revenue"]) for r in rows) / 100');
  // The text merge itself: lines added at one place both stay in text order; a line deleted on one side and another edited
  assert.deepEqual(mergeText('a = 1\n', 'a = 1\nb = 2\n', 'a = 1\nc = 3\n'), { value: 'a = 1\nb = 2\nc = 3\n', conflict: false },
    'lines added at one place both stay');
  assert.deepEqual(mergeText('a = 1\n', 'a = 1\nc = 3\n', 'a = 1\nb = 2\n'), { value: 'a = 1\nb = 2\nc = 3\n', conflict: false });
  assert.deepEqual(mergeText('a\nb\nc\nd\n', 'a\nc\nd\n', 'a\nb\nc\nD\n'), { value: 'a\nc\nD\n', conflict: false });
  assert.deepEqual(mergeText('x = 1', 'x = 2', 'x = 3'), { value: 'x = 3', conflict: true });
  assert.deepEqual(mergeText('x = 1', 'x = 2', 'x = 3', { ordered: true }), { value: 'x = 2', conflict: false });
});

test('merge: two edits to the same place in one cell keep both versions, the other one beside it and marked', async () => {
  const doc = base();
  const mine = ran(edit(doc, 'load', { source: 'rows = load("a")' }), 'load', 1, 'a', 1);
  const theirs = edit(doc, 'load', { source: 'rows = load("b")' });
  const one = await reconcile(doc, mine, theirs);
  assert.deepEqual(one.conflicts, [], 'nothing goes to recovery');
  const value = decode(present(one.bytes));
  const other = value.cells.find(item => item.conflict);
  assert.ok(other);
  assert.deepEqual(other.conflict, { of: 'load' }, 'my version sits beside it, marked');
  assert.equal(one.decision, 'kept');
  assert.equal(spelled(present((await reconcile(doc, mine, theirs)).bytes)), spelled(present(one.bytes)), 'the same inputs give the same bytes');
  assert.equal(canonicalText(notebookOf(value)), spelled(present(one.bytes)));
  assert.deepEqual(ids(value), ['intro', 'load', other.id, 'total'], 'right after the shared version');
  const shared = cell(value, 'load');
  assert.equal(shared.source, 'rows = load("b")', 'the shared copy keeps its place');
  assert.equal(shared.conflict, undefined);
  assert.match(other.id, /^load-[0-9a-z]{11}$/u);
  assert.equal(other.source, 'rows = load("a")');
  assert.equal(other.outputs?.[0]?.data['text/plain'], 'a', 'my version keeps the outputs of its run');
  assert.equal(other.run?.of, sourceStamp(other.source));
  assert.deepEqual(shared.outputs, [], 'the shared version keeps its own (no) outputs');
  assert.equal(commutation(doc, mine, theirs).decision, 'conflict');
  // Both changing a cell's type to different types is the same kind of clash
  const types = await reconcile(doc, edit(doc, 'load', { cell_type: 'markdown' }), edit(doc, 'load', { cell_type: 'raw' }));
  assert.equal(types.decision, 'kept');
  assert.deepEqual(decode(present(types.bytes)).cells.map(item => item.cell_type), ['markdown', 'raw', 'markdown', 'code']);
});

test('merge: a cell added beside one deleted, and an edit or run against a delete', async () => {
  const doc = base();
  const added = await both(doc, remove(doc, 'load'), insert(doc, 'load', text('plot', 'Plot')));
  assert.deepEqual(ids(added.value), ['intro', 'plot', 'total']);
  // An edit outlives a concurrent delete: nothing typed is lost
  const edited = await both(doc, remove(doc, 'load'), edit(doc, 'load', { source: 'rows = []' }));
  assert.equal(edited.decision, 'kept');
  assert.deepEqual(ids(edited.value), ['intro', 'load', 'total'], 'an edit outlives a concurrent delete');
  assert.equal(cell(edited.value, 'load').source, 'rows = []');
  // A run alone does not: the delete wins, the run's kernel record stays
  const run = await both(doc, remove(doc, 'load'), ran(doc, 'load', 1, '', 1));
  assert.deepEqual(ids(run.value), ['intro', 'total'], 'a run alone does not outlive a delete');
  assert.deepEqual(run.value.kernel, kernel(1));
});

test('merge: a move and an edit of the same cell both apply; two moves of one cell settle the same way on every peer', async () => {
  const doc = base();
  const moved = await both(doc, move(doc, 'total', 0), edit(doc, 'total', { source: 'len(rows)' }));
  assert.deepEqual(ids(moved.value), ['total', 'intro', 'load']);
  assert.equal(cell(moved.value, 'total').source, 'len(rows)');
  const twice = await both(doc, move(doc, 'total', 0), move(doc, 'total', 1));
  assert.deepEqual(ids(twice.value), ['intro', 'total', 'load'], 'the larger order key wins');
  const two = await both(doc, move(doc, 'intro', 2), move(doc, 'total', 0));
  assert.deepEqual(ids(two.value), ['total', 'load', 'intro'], 'moves of different cells both apply');
});

test('merge: runs follow their outputs; a run of a source changed meanwhile is kept and stale, concurrent runs keep the later', async () => {
  const doc = base();
  // Ada ran total while Bob changed it: Bob's source, Ada's outputs, which name the old source
  const stale = await both(doc, ran(doc, 'total', 1, '20600'), edit(doc, 'total', { source: 'len(rows)' }));
  const total = cell(stale.value, 'total');
  assert.equal(total.source, 'len(rows)');
  assert.equal(total.outputs?.[0]?.data['text/plain'], '20600', 'the run is not lost');
  assert.notEqual(total.run?.of, sourceStamp(total.source), 'and it reads as stale');
  assert.equal(total.run?.request, 'r-Ada-1', 'still naming the run that printed it');
  assert.equal(total.run?.of, sourceStamp(cell(doc, 'total').source));
  // Both ran the same cell: the later run and the later kernel step
  const runs = await both(doc, ran(doc, 'total', 1, '20600', 1, 'Ada'), ran(doc, 'total', 2, '20601', 2, 'Bob'));
  assert.equal(cell(runs.value, 'total').outputs?.[0]?.data['text/plain'], '20601', 'the later run');
  assert.deepEqual(cell(runs.value, 'total').run, cell(ran(doc, 'total', 2, '20601', 2, 'Bob'), 'total').run, 'with the reference to its run, whole');
  assert.deepEqual(runs.value.kernel, kernel(2), 'the later kernel step');
  // Runs of different cells: both outputs, the later kernel step
  const cells = await both(doc, ran(doc, 'load', 1, '', 1), ran(doc, 'total', 2, '20600', 2));
  assert.equal(cell(cells.value, 'load').execution_count, 1);
  assert.equal(cell(cells.value, 'total').outputs?.[0]?.data['text/plain'], '20600');
  assert.deepEqual([cell(cells.value, 'load').run?.request, cell(cells.value, 'total').run?.request], ['r-Ada-1', 'r-Ada-2'],
    'merged cells keep the references to their runs');
  assert.deepEqual(cells.value.kernel, kernel(2));
  // A run of the merged source beats a later run of the old one
  const edited = ran(edit(doc, 'total', { source: 'len(rows)' }), 'total', 1, '6', 1);
  const fresh = await both(doc, edited, ran(doc, 'total', 2, '20600', 2, 'Bob'));
  assert.equal(cell(fresh.value, 'total').outputs?.[0]?.data['text/plain'], '6', 'a run of the merged source beats a later run of the old one');
  assert.equal(cell(fresh.value, 'total').run?.of, sourceStamp('len(rows)'));
  // The merge needs no lens code: the description travels in the document
  const direct = mergeKeyedDocument(doc, ran(doc, 'load', 1, '', 1), ran(doc, 'total', 2, '20600', 2));
  assert.equal(canonicalText(direct.value), canonicalText(cells.value));
});

test('the notebook adapter saves labeled checkpoints and sends runs to the window kernel', async () => {
  let registered: NotebookAdapterApi | undefined;
  let changes = 0;
  let shown: Doc = base();
  const requests: unknown[] = [];
  const bridge = {
    register(api: NotebookAdapterApi) { registered = api; },
    changed() { changes++; },
    kernel: async (request: unknown) => { requests.push(request); return { reply: { status: 'ok' } }; },
  };
  let notify: (() => void) | undefined;
  const view = connectNotebook({
    serialize: () => shown,
    load(doc: unknown) { shown = doc as Doc; },
    subscribe(callback: () => void) { notify = callback; },
  }, bridge);
  assert.ok(registered);
  assert.equal(registered.mode, 'project');
  const first = decode(registered.save());
  assert.equal(registered.label(), 'Opened notebook');
  shown = ran(first, 'total', 1, '20600');
  assert.ok(notify);
  notify();
  assert.equal(changes, 1);
  registered.save();
  assert.equal(registered.label(), 'Ran cell 3');
  await registered.restore(bytes(first));
  assert.equal(canonicalText(shown), canonicalText(first));
  assert.deepEqual(await present(view).kernel({ op: 'execute', cell: 'total', source: '1' }), { reply: { status: 'ok' } });
  assert.equal(requests.length, 1);
  await assert.rejects(
    present(connectNotebook({ serialize: () => shown, load() {}, subscribe() {} }, { register() {}, changed() {} })).kernel({}),
    /no kernel/u,
  );
});
