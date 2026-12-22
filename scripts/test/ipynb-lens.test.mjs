import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalText, commutation, connectLens, mergeKeyedDocument, mergeText } from '../../docs/tutorial/shared/helpers/format-lens.mjs';
import {
  connectNotebook, describeNotebookChange, fromIpynb, ipynbLens as lens, ipynbText, sourceStamp, toIpynb,
} from '../../docs/tutorial/shared/helpers/ipynb-lens.mjs';
import { reconcileGuiCheckpoint } from '../../docs/tutorial/shared/helpers/gui-reconcile.mjs';
import { fake } from './helpers/fake.mjs';

// A notebook as Jupyter writes it: multiline strings as line lists, keys in any order.
const file = {
  nbformat: 4, nbformat_minor: 5,
  metadata: { kernelspec: { name: 'python3', display_name: 'Python 3 (ipykernel)', language: 'python' } },
  cells: [
    { cell_type: 'markdown', id: 'intro', metadata: {}, source: ['# Explore\n', 'Sales by region.'] },
    { cell_type: 'code', id: 'load', metadata: {}, execution_count: null, outputs: [],
      source: ['import csv\n', 'rows = list(csv.DictReader(open("/mnt/shared/sales.csv")))'] },
    { cell_type: 'code', id: 'total', metadata: {}, execution_count: null, outputs: [], source: 'sum(int(r["revenue"]) for r in rows)' },
  ],
};
/** @typedef {import('../../docs/tutorial/shared/helpers/ipynb-lens.mjs').NotebookDocument & { merge?: unknown }} Doc the document, with its merge rules */
/** The canonical document of a notebook. @param {unknown} scene */
const notebookOf = scene => /** @type {Doc} */ (fake(lens.document(/** @type {Parameters<typeof lens.document>[0]} */ (scene))));
const base = () => /** @type {Doc} */ (fromIpynb(file));
const cell = (doc, id) => doc.cells.find(item => item.id === id);
const edit = (doc, id, change) => notebookOf({ ...doc, cells: doc.cells.map(item => item.id === id ? { ...item, ...change } : item) });
const kernel = (step, extra = {}) => ({ pid: 'nb-win-1-a', window: 'win-1', incarnation: 1, step,
  checkpointRoot: 'cas:sha256-' + String(step).padStart(64, '0'), count: step, implementation: 'python', python: '3.13.17', ...extra });
// A run names its record in the kernel's process tree (pid and request: who ran it is read there,
// never from the document), when it ran, and which source it executed (run.of).
const ran = (doc, id, count, text, step = count, by = 'Ada', at = 1765700000000 + step) => notebookOf({
  ...edit(doc, id, { execution_count: count, outputs: [{ output_type: 'execute_result', execution_count: count, data: { 'text/plain': text }, metadata: {} }],
    run: { pid: 'nb-w-1', request: 'r-' + by + '-' + step, at, of: sourceStamp(cell(doc, id).source) } }),
  kernel: kernel(step),
});
const bytes = doc => new TextEncoder().encode(canonicalText(doc));
const decode = data => JSON.parse(new TextDecoder().decode(data));
const reconcile = (a, b, c) => reconcileGuiCheckpoint(bytes(a), bytes(b), bytes(c));

test('a notebook has one canonical spelling, keyed by cell id', () => {
  const doc = base();
  assert.deepEqual(lens.keyed, { cells: { key: 'id', order: 'order', text: ['source'], keep: 'conflict',
    derived: { from: 'source', fields: ['execution_count', 'outputs', 'run'], stamp: 'run.of', latest: 'run.at' } } });
  assert.deepEqual(doc.merge, { kernel: { latest: 'step' }, metadata: 'keys' });
  assert.deepEqual(doc.cells.map(item => item.order), ['a0', 'a1', 'a2'], 'a file without order keys is placed in page order');
  assert.deepEqual(Object.keys(doc), ['cells', 'kernel', 'keyed', 'merge', 'metadata', 'nbformat', 'nbformat_minor', 'type', 'version']);
  assert.equal(cell(doc, 'intro').source, '# Explore\nSales by region.', 'line lists join into one string');
  assert.deepEqual(Object.keys(cell(doc, 'load')), ['cell_type', 'execution_count', 'id', 'metadata', 'order', 'outputs', 'source']);
  const shuffled = fromIpynb(JSON.stringify({ ...file, cells: file.cells.map(item => Object.fromEntries(Object.entries(item).reverse())) }));
  assert.equal(canonicalText(shuffled), canonicalText(doc));
  assert.equal(canonicalText(fromIpynb(doc)), canonicalText(doc), 'reading a document again changes nothing');
  // Notebooks before nbformat 4.5 have no ids: positions and sources name them, the same each time.
  const old = fromIpynb({ ...file, nbformat_minor: 4, cells: file.cells.map(({ id, ...rest }) => rest) });
  assert.deepEqual(old.cells.map(item => item.id), fromIpynb({ ...file, cells: file.cells.map(({ id, ...rest }) => rest) }).cells.map(item => item.id));
  assert.ok(old.cells.every(item => /^cell-[a-z0-9]+$/u.test(item.id)));
  assert.throws(() => fromIpynb({ cells: [] }), /not an nbformat 4 notebook/u);
});

test('export writes nbformat 4.5 with the kernel record under metadata.chronolog', () => {
  const doc = ran(base(), 'total', 1, '20600');
  const notebook = /** @type {{ nbformat_minor: number, metadata: { chronolog: { kernel: unknown }, kernelspec: { display_name: string } }, cells: { id: string, metadata: { chronolog: unknown } }[] }} */ (toIpynb(doc));
  assert.deepEqual(Object.keys(notebook), ['cells', 'metadata', 'nbformat', 'nbformat_minor']);
  assert.equal(notebook.nbformat_minor, 5);
  assert.deepEqual(notebook.metadata.chronolog.kernel, kernel(1));
  const total = notebook.cells.find(item => item.id === 'total');
  assert.deepEqual(Object.keys(total), ['cell_type', 'execution_count', 'id', 'metadata', 'outputs', 'source'], 'nbformat cells have no extra keys');
  assert.deepEqual(total.metadata.chronolog, { order: 'a2', run: cell(doc, 'total').run }, 'order and run go under the cell\'s metadata.chronolog');
  assert.equal(notebook.metadata.kernelspec.display_name, 'Python 3 (ipykernel)', 'the file keeps its own kernelspec');
  assert.equal(canonicalText(fromIpynb(ipynbText(doc))), canonicalText(doc), 'an exported file reads back as the same document');
});

test('history labels name cells by position: ran, edited, added, deleted, moved', () => {
  const doc = base();
  assert.equal(describeNotebookChange(null, doc), 'Opened notebook');
  assert.equal(describeNotebookChange(doc, ran(doc, 'total', 1, '20600')), 'Ran cell 3');
  assert.equal(describeNotebookChange(doc, edit(doc, 'load', { source: 'rows = []' })), 'Edited cell 2');
  assert.equal(describeNotebookChange(doc, ran(edit(doc, 'total', { source: 'len(rows)' }), 'total', 1, '6')), 'Edited and ran cell 3');
  const added = notebookOf({ ...doc, cells: [...doc.cells, { id: 'plot', cell_type: 'code', source: '', outputs: [], execution_count: null, metadata: {} }] });
  assert.equal(describeNotebookChange(doc, added), 'Added cell 4');
  assert.equal(describeNotebookChange(doc, notebookOf({ ...doc, cells: doc.cells.filter(item => item.id !== 'load') })), 'Deleted cell 2');
  const [intro, load, total] = doc.cells;
  assert.equal(describeNotebookChange(doc, notebookOf({ ...doc, cells: [intro, total, load] })), 'Moved cell 2', 'a new order key alone is a move');
  const both = ran(edit(doc, 'intro', { source: '# Sales' }), 'load', 1, '');
  assert.equal(describeNotebookChange(doc, both), 'Ran cell 2, edited cell 1');
  assert.equal(describeNotebookChange(doc, edit(doc, 'load', { cell_type: 'markdown' })), 'Changed the type of cell 2');
  const forked = notebookOf({ ...doc, kernel: kernel(3, { pid: 'nb-win-2-b', window: 'win-2', forkedFrom: { pid: 'nb-win-1-a', step: 3 } }) });
  assert.equal(describeNotebookChange(notebookOf({ ...doc, kernel: kernel(3) }), forked), 'Forked the kernel');
});

// Cell edits as the Notebook makes them: a new cell has no order key, a moved cell loses its own.
const insert = (doc, after, item) => {
  const cells = [...doc.cells];
  cells.splice(after === null ? 0 : cells.findIndex(entry => entry.id === after) + 1, 0, item);
  return notebookOf({ ...doc, cells });
};
const text = (id, source) => ({ id, cell_type: 'markdown', source, metadata: {} });
const remove = (doc, id) => notebookOf({ ...doc, cells: doc.cells.filter(item => item.id !== id) });
const move = (doc, id, to) => {
  const cells = doc.cells.filter(item => item.id !== id);
  const { order, ...moved } = cell(doc, id);
  cells.splice(to, 0, moved);
  return notebookOf({ ...doc, cells });
};
const ids = doc => doc.cells.map(item => item.id);
const spelled = bytes => new TextDecoder().decode(bytes);
// The merge both ways round: no conflict, the same bytes, and a document the lens reads back unchanged.
async function both(base, a, b) {
  const one = await reconcile(base, a, b), two = await reconcile(base, b, a);
  assert.deepEqual(one.conflicts ?? [], [], 'the merge refuses nothing');
  assert.equal(spelled(one.bytes), spelled(two.bytes), 'either argument order gives the same bytes');
  assert.equal(one.decision, two.decision);
  const value = decode(one.bytes);
  assert.equal(canonicalText(notebookOf(value)), spelled(one.bytes), 'the merged notebook is a canonical document');
  return { decision: one.decision, value };
}

test('merge: edits, runs and adds in different cells always merge, the same for either argument order', async () => {
  const doc = base();
  const mine = insert(edit(doc, 'intro', { source: '# Explore sales' }), 'intro', text('mine', 'Mine'));
  const theirs = insert(ran(doc, 'total', 1, '20600'), 'total', text('theirs', 'Theirs'));
  const { decision, value } = await both(doc, mine, theirs);
  assert.equal(decision, 'disjoint');
  assert.deepEqual(ids(value), ['intro', 'mine', 'load', 'total', 'theirs']);
  assert.equal(cell(value, 'intro').source, '# Explore sales');
  assert.equal(cell(value, 'total').outputs[0].data['text/plain'], '20600');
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
  const value = decode(one.bytes);
  const other = value.cells.find(item => item.conflict);
  assert.deepEqual(other?.conflict, { of: 'load' }, 'my version sits beside it, marked');
  assert.equal(one.decision, 'kept');
  assert.equal(spelled((await reconcile(doc, mine, theirs)).bytes), spelled(one.bytes), 'the same inputs give the same bytes');
  assert.equal(canonicalText(notebookOf(value)), spelled(one.bytes));
  assert.deepEqual(ids(value), ['intro', 'load', other.id, 'total'], 'right after the shared version');
  const shared = cell(value, 'load');
  assert.equal(shared.source, 'rows = load("b")', 'the shared copy keeps its place');
  assert.equal(shared.conflict, undefined);
  assert.match(other.id, /^load-[0-9a-z]{11}$/u);
  assert.equal(other.source, 'rows = load("a")');
  assert.equal(other.outputs[0].data['text/plain'], 'a', 'my version keeps the outputs of its run');
  assert.equal(other.run.of, sourceStamp(other.source));
  assert.deepEqual(shared.outputs, [], 'the shared version keeps its own (no) outputs');
  assert.equal(commutation(doc, mine, theirs).decision, 'conflict');
  // Both changing a cell's type to different types is the same kind of clash
  const types = await reconcile(doc, edit(doc, 'load', { cell_type: 'markdown' }), edit(doc, 'load', { cell_type: 'raw' }));
  assert.equal(types.decision, 'kept');
  assert.deepEqual(decode(types.bytes).cells.map(item => item.cell_type), ['markdown', 'raw', 'markdown', 'code']);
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
  assert.equal(total.outputs[0].data['text/plain'], '20600', 'the run is not lost');
  assert.notEqual(total.run.of, sourceStamp(total.source), 'and it reads as stale');
  assert.equal(total.run.request, 'r-Ada-1', 'still naming the run that printed it');
  assert.equal(total.run.of, sourceStamp(cell(doc, 'total').source));
  // Both ran the same cell: the later run and the later kernel step
  const runs = await both(doc, ran(doc, 'total', 1, '20600', 1, 'Ada'), ran(doc, 'total', 2, '20601', 2, 'Bob'));
  assert.equal(cell(runs.value, 'total').outputs[0].data['text/plain'], '20601', 'the later run');
  assert.deepEqual(cell(runs.value, 'total').run, cell(ran(doc, 'total', 2, '20601', 2, 'Bob'), 'total').run, 'with the reference to its run, whole');
  assert.deepEqual(runs.value.kernel, kernel(2), 'the later kernel step');
  // Runs of different cells: both outputs, the later kernel step
  const cells = await both(doc, ran(doc, 'load', 1, '', 1), ran(doc, 'total', 2, '20600', 2));
  assert.equal(cell(cells.value, 'load').execution_count, 1);
  assert.equal(cell(cells.value, 'total').outputs[0].data['text/plain'], '20600');
  assert.deepEqual([cell(cells.value, 'load').run.request, cell(cells.value, 'total').run.request], ['r-Ada-1', 'r-Ada-2'],
    'merged cells keep the references to their runs');
  assert.deepEqual(cells.value.kernel, kernel(2));
  // A run of the merged source beats a later run of the old one
  const edited = ran(edit(doc, 'total', { source: 'len(rows)' }), 'total', 1, '6', 1);
  const fresh = await both(doc, edited, ran(doc, 'total', 2, '20600', 2, 'Bob'));
  assert.equal(cell(fresh.value, 'total').outputs[0].data['text/plain'], '6', 'a run of the merged source beats a later run of the old one');
  assert.equal(cell(fresh.value, 'total').run.of, sourceStamp('len(rows)'));
  // The merge needs no lens code: the description travels in the document
  const direct = mergeKeyedDocument(doc, ran(doc, 'load', 1, '', 1), ran(doc, 'total', 2, '20600', 2));
  assert.equal(canonicalText(direct.value), canonicalText(cells.value));
});

test('the notebook adapter saves labeled checkpoints and sends runs to the window kernel', async () => {
  let registered, changes = 0, shown = base();
  const requests = [];
  const bridge = {
    register(api) { registered = api; },
    changed() { changes++; },
    kernel: async request => { requests.push(request); return { reply: { status: 'ok' } }; },
  };
  let notify;
  const view = connectNotebook({
    serialize: () => shown,
    load(doc) { shown = doc; },
    subscribe(callback) { notify = callback; },
  }, bridge);
  assert.equal(registered.mode, 'project');
  const first = decode(registered.save());
  assert.equal(registered.label(), 'Opened notebook');
  shown = ran(first, 'total', 1, '20600');
  notify();
  assert.equal(changes, 1);
  registered.save();
  assert.equal(registered.label(), 'Ran cell 3');
  await registered.restore(bytes(first));
  assert.equal(canonicalText(shown), canonicalText(first));
  assert.deepEqual(await view.kernel({ op: 'execute', cell: 'total', source: '1' }), { reply: { status: 'ok' } });
  assert.equal(requests.length, 1);
  await assert.rejects(connectNotebook({ serialize: () => shown, load() {}, subscribe() {} }, { register() {}, changed() {} })
    .kernel({}), /no kernel/u);
  assert.equal(typeof connectLens, 'function');
  assert.equal(registered.preview, undefined, 'an app that draws no picture offers none');
});

test('the notebook adapter offers the app\'s save picture to the bridge', async () => {
  let registered;
  const picture = { bytes: new Uint8Array([1]), mediaType: 'image/webp' };
  connectNotebook({ serialize: base, load() {}, subscribe() {}, preview: async () => picture },
    { register(api) { registered = api; }, changed() {} });
  assert.equal(await registered.preview(), picture);
});

test('the notebook adapter reveals a linked cell and asks the Desktop for a cell link', () => {
  let registered;
  const links = [], revealed = [];
  const view = connectNotebook({ serialize: base, load() {}, subscribe() {}, reveal: cell => { revealed.push(cell); return cell === 'total'; } },
    { register(api) { registered = api; }, changed() {}, link: cell => links.push(cell) });
  assert.equal(registered.reveal('total'), true);
  assert.equal(registered.reveal(9), false);
  assert.deepEqual(revealed, ['total', 9]);
  view.link('total');
  assert.deepEqual(links, ['total']);
  const bare = connectNotebook({ serialize: base, load() {}, subscribe() {} }, { register(api) { registered = api; }, changed() {} });
  assert.equal(registered.reveal, undefined, 'an app that cannot reveal offers nothing');
  assert.equal(bare.link, undefined, 'a Desktop without links offers none');
});
