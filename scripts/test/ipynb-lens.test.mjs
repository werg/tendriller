import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalText, commutation, connectLens } from '../../docs/tutorial/shared/helpers/format-lens.mjs';
import {
  connectNotebook, describeNotebookChange, fromIpynb, ipynbLens as lens, ipynbText, toIpynb,
} from '../../docs/tutorial/shared/helpers/ipynb-lens.mjs';
import { reconcileGuiCheckpoint } from '../../docs/tutorial/shared/helpers/gui-reconcile.mjs';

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
const base = () => fromIpynb(file);
const cell = (doc, id) => doc.cells.find(item => item.id === id);
const edit = (doc, id, change) => lens.document({ ...doc, cells: doc.cells.map(item => item.id === id ? { ...item, ...change } : item) });
const kernel = (step, extra = {}) => ({ pid: 'nb-win-1-a', window: 'win-1', incarnation: 1, step,
  checkpointRoot: 'cas:sha256-' + String(step).padStart(64, '0'), count: step, implementation: 'python', python: '3.13.17', ...extra });
const ran = (doc, id, count, text, step = count) => lens.document({
  ...edit(doc, id, { execution_count: count, outputs: [{ output_type: 'execute_result', execution_count: count, data: { 'text/plain': text }, metadata: {} }] }),
  kernel: kernel(step),
});
const bytes = doc => new TextEncoder().encode(canonicalText(doc));
const decode = data => JSON.parse(new TextDecoder().decode(data));
const reconcile = (a, b, c) => reconcileGuiCheckpoint(bytes(a), bytes(b), bytes(c));

test('a notebook has one canonical spelling, keyed by cell id', () => {
  const doc = base();
  assert.deepEqual(lens.keyed, { cells: { key: 'id' } });
  assert.deepEqual(Object.keys(doc), ['cells', 'kernel', 'keyed', 'metadata', 'nbformat', 'nbformat_minor', 'type', 'version']);
  assert.equal(cell(doc, 'intro').source, '# Explore\nSales by region.', 'line lists join into one string');
  assert.deepEqual(Object.keys(cell(doc, 'load')), ['cell_type', 'execution_count', 'id', 'metadata', 'outputs', 'source']);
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
  const notebook = toIpynb(doc);
  assert.deepEqual(Object.keys(notebook), ['cells', 'metadata', 'nbformat', 'nbformat_minor']);
  assert.equal(notebook.nbformat_minor, 5);
  assert.deepEqual(notebook.metadata.chronolog.kernel, kernel(1));
  assert.equal(notebook.metadata.kernelspec.display_name, 'Python 3 (ipykernel)', 'the file keeps its own kernelspec');
  assert.equal(canonicalText(fromIpynb(ipynbText(doc))), canonicalText(doc), 'an exported file reads back as the same document');
});

test('history labels name cells by position: ran, edited, added, deleted, moved', () => {
  const doc = base();
  assert.equal(describeNotebookChange(null, doc), 'Opened notebook');
  assert.equal(describeNotebookChange(doc, ran(doc, 'total', 1, '20600')), 'Ran cell 3');
  assert.equal(describeNotebookChange(doc, edit(doc, 'load', { source: 'rows = []' })), 'Edited cell 2');
  assert.equal(describeNotebookChange(doc, ran(edit(doc, 'total', { source: 'len(rows)' }), 'total', 1, '6')), 'Edited and ran cell 3');
  const added = lens.document({ ...doc, cells: [...doc.cells, { id: 'plot', cell_type: 'code', source: '', outputs: [], execution_count: null, metadata: {} }] });
  assert.equal(describeNotebookChange(doc, added), 'Added cell 4');
  assert.equal(describeNotebookChange(doc, lens.document({ ...doc, cells: doc.cells.filter(item => item.id !== 'load') })), 'Deleted cell 2');
  const [intro, load, total] = doc.cells;
  assert.equal(describeNotebookChange(doc, lens.document({ ...doc, cells: [intro, total, load] })), 'Moved cell 2');
  const both = ran(edit(doc, 'intro', { source: '# Sales' }), 'load', 1, '');
  assert.equal(describeNotebookChange(doc, both), 'Ran cell 2, edited cell 1');
  assert.equal(describeNotebookChange(doc, edit(doc, 'load', { cell_type: 'markdown' })), 'Changed the type of cell 2');
  const forked = lens.document({ ...doc, kernel: kernel(3, { pid: 'nb-win-2-b', window: 'win-2', forkedFrom: { pid: 'nb-win-1-a', step: 3 } }) });
  assert.equal(describeNotebookChange(lens.document({ ...doc, kernel: kernel(3) }), forked), 'Forked the kernel');
});

test('edits to different cells merge; two edits to one cell go to review', async () => {
  const doc = base();
  const mine = edit(doc, 'intro', { source: '# Explore sales' });
  const theirs = ran(doc, 'total', 1, '20600');
  const merged = await reconcile(doc, mine, theirs);
  assert.deepEqual(merged.conflicts ?? [], []);
  assert.equal(merged.decision, 'disjoint');
  const value = decode(merged.bytes);
  assert.equal(cell(value, 'intro').source, '# Explore sales');
  assert.equal(cell(value, 'total').outputs[0].data['text/plain'], '20600');
  assert.deepEqual(value.kernel, kernel(1), 'the run\'s kernel record survives the merge');
  assert.equal(commutation(doc, mine, theirs).decision, 'disjoint');

  const a = edit(doc, 'load', { source: 'rows = load("a")' }), b = edit(doc, 'load', { source: 'rows = load("b")' });
  const clash = await reconcile(doc, a, b);
  assert.equal(clash.bytes, undefined);
  assert.match(clash.conflicts.join(), /cells load · both changed source/u);
  assert.equal(commutation(doc, a, b).decision, 'conflict');

  // Two runs name different kernel states: never merged, the later one is reviewed.
  const runs = await reconcile(doc, ran(doc, 'load', 1, '', 1), ran(doc, 'total', 1, '20600', 2));
  assert.match(runs.conflicts.join(), /kernel · both changed/u);

  // A cell added on each side: both survive, each after its own predecessor.
  const note = (id, after) => {
    const cells = [...doc.cells];
    cells.splice(cells.findIndex(item => item.id === after) + 1, 0, { id, cell_type: 'markdown', source: id, metadata: {} });
    return lens.document({ ...doc, cells });
  };
  const both = decode((await reconcile(doc, note('mine', 'intro'), note('theirs', 'total'))).bytes);
  assert.deepEqual(both.cells.map(item => item.id), ['intro', 'mine', 'load', 'total', 'theirs']);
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
