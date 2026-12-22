import assert from 'node:assert/strict';
import { present } from './helpers/present.mjs';
import test from 'node:test';
import {
  canonicalText, commutation, connectLens, describeChange, keyedDelta, mergeKeyedDocument, orderKeyBetween, validOrderKey,
} from '../../docs/tutorial/shared/helpers/format-lens.mjs';
import { excalidrawLens as lens } from '../../docs/tutorial/shared/helpers/excalidraw-lens.mjs';
import { reconcileGuiCheckpoint } from '../../docs/tutorial/shared/helpers/gui-reconcile.mjs';
import { fake } from './helpers/fake.mjs';

// Elements as Excalidraw 0.18 writes them (getSceneElements / .excalidraw files).
function shape(type, id, index, extra = {}) {
  return {
    id, type, x: 100, y: 100, width: 160, height: 70, angle: 0, strokeColor: '#1e1e1e',
    backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1,
    opacity: 100, groupIds: [], frameId: null, index, roundness: { type: 3 }, seed: 1337, version: 3,
    versionNonce: 1001, isDeleted: false, boundElements: null, updated: 1765700000000, link: null, locked: false,
    ...extra,
  };
}
function label(id, index, containerId, text) {
  return shape('text', id, index, {
    text, originalText: text, containerId, fontSize: 20, fontFamily: 5, textAlign: 'center',
    verticalAlign: 'middle', autoResize: true, lineHeight: 1.25, roundness: null, width: 90, height: 25,
  });
}
function arrow(id, index, from, to) {
  return shape('arrow', id, index, {
    points: [[0, 0], [200, 0]], lastCommittedPoint: null, startArrowhead: null, endArrowhead: 'arrow',
    startBinding: { elementId: from, focus: 0, gap: 4 }, endBinding: { elementId: to, focus: 0, gap: 4 },
    elbowed: false, roundness: { type: 2 }, height: 0, width: 200,
  });
}
/** @typedef {{ id: string, x: number, y: number, index: string, version: number, versionNonce: number,
 *   backgroundColor: string, strokeColor: string, strokeWidth: number, boundElements: { id: string, type: string }[] }} Element an element's fields these tests read */
/** @typedef {Record<string, unknown> & { elements: Element[], appState: Record<string, unknown> }} Drawing */
/** The canonical document of a scene, typed as a drawing. @param {unknown} scene a scene, with or without per-window state */
const drawing = scene => /** @type {Drawing} */ (lens.document(/** @type {Parameters<typeof lens.document>[0]} */ (scene)));
const base = () => drawing({
  elements: [
    shape('rectangle', 'web', 'a0', { boundElements: [{ id: 'web-label', type: 'text' }, { id: 'web-api', type: 'arrow' }] }),
    label('web-label', 'a1', 'web', 'Browser'),
    shape('rectangle', 'api', 'a2', { x: 400, boundElements: [{ id: 'api-label', type: 'text' }, { id: 'web-api', type: 'arrow' }] }),
    label('api-label', 'a3', 'api', 'Page worker'),
    shape('diamond', 'db', 'a4', { y: 300, boundElements: [{ id: 'db-label', type: 'text' }] }),
    label('db-label', 'a5', 'db', 'Database'),
    arrow('web-api', 'a6', 'web', 'api'),
  ],
  appState: { viewBackgroundColor: '#ffffff', gridModeEnabled: false, selectedElementIds: { web: true },
    scrollX: 40, zoom: { value: 1.5 }, openMenu: 'canvas' },
  files: {},
});
const edit = (/** @type {Drawing} */ doc, /** @type {string} */ id, /** @type {object} */ change) => drawing({ ...doc, elements: doc.elements.map(element => element.id === id
  ? { ...element, ...change, version: element.version + 1, versionNonce: element.versionNonce + 7 } : element) });
const add = (/** @type {Drawing} */ doc, /** @type {object[]} */ ...elements) => drawing({ ...doc, elements: [...doc.elements, ...elements] });
const remove = (/** @type {Drawing} */ doc, /** @type {string[]} */ ...ids) => drawing({ ...doc, elements: doc.elements.filter(element => !ids.includes(element.id)) });
const byId = (/** @type {Drawing} */ doc, /** @type {string} */ id) => doc.elements.find(element => element.id === id);
const bytes = doc => new TextEncoder().encode(canonicalText(doc));
const parse = data => JSON.parse(new TextDecoder().decode(data));

test('a scene has one canonical spelling without per-window state', () => {
  const doc = base();
  assert.deepEqual(Object.keys(doc), ['appState', 'elements', 'files', 'keyed', 'type', 'version']);
  assert.deepEqual(doc.appState, { gridModeEnabled: false, viewBackgroundColor: '#ffffff' });
  assert.deepEqual(Object.keys(doc.elements[0]).slice(0, 4), ['angle', 'backgroundColor', 'boundElements', 'fillStyle']);
  const shuffled = drawing({
    elements: [...base().elements].reverse().map(element => /** @type {Record<string, unknown>} */ (Object.fromEntries(Object.entries(element).reverse())))
      .concat({ ...shape('ellipse', 'gone', 'a9'), isDeleted: true }),
    appState: { zoom: { value: 3 }, viewBackgroundColor: '#ffffff', gridModeEnabled: false },
    files: { orphan: { id: 'orphan', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA', created: 1, lastRetrieved: 9 } },
  });
  assert.equal(canonicalText(shuffled), canonicalText(doc));
  assert.equal(canonicalText(lens.document(lens.parse(canonicalText(doc)))), canonicalText(doc));
  assert.throws(() => lens.parse(JSON.stringify({ ...doc, type: 'tldraw' })), /not a drawing/);
  assert.throws(() => lens.parse(JSON.stringify({ ...doc, keyed: { elements: { key: 'name' } } })), /not a drawing/);
  assert.throws(() => lens.parse(JSON.stringify({ ...doc, elements: [doc.elements[0], doc.elements[0]] })), /Invalid elements/);
  const image = shape('image', 'photo', 'a7', { fileId: 'f1', status: 'saved', scale: [1, 1], crop: null });
  const pictured = drawing({ ...doc, elements: [...doc.elements, image],
    files: { f1: { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA', created: 5, lastRetrieved: 6 } } });
  assert.deepEqual(pictured.files, [{ created: 5, dataURL: 'data:image/png;base64,AA', id: 'f1', mimeType: 'image/png' }]);
});

test('fractional order keys sort between their neighbours', () => {
  assert.equal(orderKeyBetween(null, null), 'a0');
  assert.equal(orderKeyBetween('a0', null), 'a1');
  assert.equal(orderKeyBetween('a0', 'a1'), 'a0V');
  assert.equal(orderKeyBetween(null, 'a0'), 'Zz');
  assert.equal(orderKeyBetween('az', null), 'b00');
  for (const [a, b] of [['a0', 'a0V'], ['a0V', 'a1'], ['Zz', 'a0'], ['a5', 'a6']]) {
    const key = orderKeyBetween(a, b);
    assert.ok(a < key && key < b && validOrderKey(key), `${a} < ${key} < ${b}`);
  }
  assert.equal(validOrderKey('a10'), false);
  assert.equal(validOrderKey('b0'), false);
  assert.throws(() => orderKeyBetween('a1', 'a0'), /out of order/);
});

test('two peers adding different shapes at the same place both land, in a valid order', async () => {
  const original = base();
  const mine = add(original, shape('rectangle', 'cache', 'a7', { x: 700 }), label('cache-label', 'a8', 'cache', 'Cache'));
  const theirs = add(original, shape('ellipse', 'queue', 'a7', { y: 500 }));
  const merged = mergeKeyedDocument(original, mine, theirs);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.decision, 'disjoint');
  const ids = /** @type {Drawing} */ (merged.value).elements.map(element => element.id);
  assert.deepEqual(ids, ['web', 'web-label', 'api', 'api-label', 'db', 'db-label', 'web-api', 'queue', 'cache', 'cache-label']);
  const keys = /** @type {Drawing} */ (merged.value).elements.map(element => element.index);
  assert.ok(keys.every((key, i) => !i || keys[i - 1] < key), keys.join(' '));
  assert.deepEqual(byId(/** @type {Drawing} */ (merged.value), 'queue'), byId(theirs, 'queue'), 'the shared copy keeps its exact element');
  assert.equal(present(byId(/** @type {Drawing} */ (merged.value), 'cache')).index, 'a7V');
  assert.equal(present(byId(/** @type {Drawing} */ (merged.value), 'cache')).version, 4, 'a moved element gets a new version');
  assert.equal(present(byId(/** @type {Drawing} */ (merged.value), 'cache-label')).index, 'a8');
  assert.deepEqual(commutation(original, mine, theirs).decision, 'disjoint');

  const result = await reconcileGuiCheckpoint(bytes(original), bytes(mine), bytes(theirs));
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.decision, 'disjoint');
  assert.deepEqual(parse(result.bytes), merged.value);
  // Either order of the same two edits gives the same items.
  const other = mergeKeyedDocument(original, theirs, mine);
  assert.deepEqual(/** @type {Drawing} */ (other.value).elements.map(element => element.id).sort(), [...ids].sort());
});

test('edits to one shape merge by field and keep a same-field edit for review', async () => {
  const original = base();
  const moved = edit(original, 'db', { x: 140, y: 340 });
  const painted = edit(original, 'db', { backgroundColor: '#a5d8ff' });
  const merged = mergeKeyedDocument(original, moved, painted);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.decision, 'fields');
  const db = byId(/** @type {Drawing} */ (merged.value), 'db');
  assert.deepEqual([db.x, db.y, db.backgroundColor, db.version], [140, 340, '#a5d8ff', 5]);
  assert.notEqual(db.versionNonce, present(byId(painted, 'db')).versionNonce);
  assert.deepEqual(commutation(original, moved, painted), {
    decision: 'commute', overlap: ['elements db'], reason: 'Different fields of the same items' });

  const red = edit(original, 'db', { strokeColor: '#e03131' });
  const blue = edit(original, 'db', { strokeColor: '#1971c2' });
  const conflict = mergeKeyedDocument(original, red, blue);
  assert.deepEqual(conflict.conflicts, ['elements db · both changed strokeColor']);
  assert.equal(conflict.decision, 'conflict');
  assert.equal(commutation(original, red, blue).decision, 'conflict');
  const result = await reconcileGuiCheckpoint(bytes(original), bytes(red), bytes(blue));
  assert.equal(result.bytes, undefined);
  assert.deepEqual(result.conflicts, ['elements db · both changed strokeColor']);
  // High trust applies the later edit after the shared one.
  const later = await reconcileGuiCheckpoint(bytes(original), bytes(red), bytes(blue), { ordered: true });
  assert.equal(present(byId(parse(later.bytes), 'db')).strokeColor, '#e03131');
  // The same value on both sides is not a conflict.
  assert.deepEqual(mergeKeyedDocument(original, red, edit(original, 'db', { strokeColor: '#e03131' })).conflicts, []);
});

test('a deletion merges with unrelated edits and refuses an edit of the deleted shape', () => {
  const original = base();
  const deleted = remove(original, 'db', 'db-label');
  const unrelated = edit(original, 'web', { x: 20 });
  const merged = mergeKeyedDocument(original, deleted, unrelated);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(byId(/** @type {Drawing} */ (merged.value), 'db'), undefined);
  assert.equal(byId(/** @type {Drawing} */ (merged.value), 'db-label'), undefined);
  assert.equal(present(byId(/** @type {Drawing} */ (merged.value), 'web')).x, 20);

  const renamed = edit(original, 'db-label', { text: 'Postgres', originalText: 'Postgres' });
  assert.deepEqual(mergeKeyedDocument(original, deleted, renamed).conflicts,
    ['elements db-label · deleted here, edited in the shared copy']);
  assert.deepEqual(mergeKeyedDocument(original, renamed, deleted).conflicts,
    ['elements db-label · edited here, deleted in the shared copy']);
  assert.equal(commutation(original, deleted, renamed).decision, 'conflict');
  assert.equal(byId(/** @type {Drawing} */ (mergeKeyedDocument(original, deleted, renamed, { ordered: true }).value), 'db-label'), undefined);
  // Both deleting is one deletion.
  assert.deepEqual(mergeKeyedDocument(original, deleted, deleted).value, deleted);
});

test('a reorder merges with an edit of the same shape and refuses two different reorders', () => {
  const original = base();
  const front = edit(original, 'db', { index: 'Zz' });
  const renamed = edit(original, 'db', { strokeWidth: 4 });
  const merged = mergeKeyedDocument(original, front, renamed);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(/** @type {Drawing} */ (merged.value).elements[0].id, 'db');
  assert.equal(/** @type {Drawing} */ (merged.value).elements[0].strokeWidth, 4);
  const back = edit(original, 'db', { index: 'a9' });
  assert.deepEqual(mergeKeyedDocument(original, front, back).conflicts, ['elements db · both changed index']);
});

test('two arrows bound to one box merge its bound elements as a set', () => {
  const original = base();
  const bind = (doc, id, index) => {
    const next = add(doc, arrow(id, index, 'api', 'db'));
    return edit(next, 'db', { boundElements: [...present(byId(doc, 'db')).boundElements, { id, type: 'arrow' }] });
  };
  const mine = bind(original, 'api-db', 'a7'), theirs = bind(original, 'web-db', 'a7');
  const merged = mergeKeyedDocument(original, mine, theirs);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(present(byId(/** @type {Drawing} */ (merged.value), 'db')).boundElements.map(item => item.id), ['db-label', 'web-db', 'api-db']);
  assert.equal(commutation(original, mine, theirs).decision, 'commute');
  // Undo of the first edit, after the second one landed, keeps the second arrow.
  const undone = mergeKeyedDocument(mine, original, merged.value);
  assert.deepEqual(undone.conflicts, []);
  assert.equal(byId(/** @type {Drawing} */ (undone.value), 'api-db'), undefined);
  assert.deepEqual(present(byId(/** @type {Drawing} */ (undone.value), 'db')).boundElements.map(item => item.id), ['db-label', 'web-db']);
  assert.ok(byId(/** @type {Drawing} */ (undone.value), 'web-db'));
});

test('undo of my edit through gui-reconcile removes only my shape', async () => {
  const original = base();
  const mine = add(original, shape('rectangle', 'cache', 'a7'));
  const later = add(mine, shape('ellipse', 'queue', 'a8'));
  const inverse = await reconcileGuiCheckpoint(bytes(mine), bytes(original), bytes(later));
  assert.deepEqual(inverse.conflicts, []);
  assert.deepEqual(parse(inverse.bytes).elements.map(element => element.id).slice(-2), ['web-api', 'queue']);
});

test('document fields outside collections merge per field', () => {
  const original = base();
  const dark = drawing({ ...original, appState: { ...original.appState, viewBackgroundColor: '#1e1e1e' } });
  const grid = drawing({ ...original, appState: { ...original.appState, gridModeEnabled: true } });
  assert.deepEqual(mergeKeyedDocument(original, dark, grid).conflicts, ['appState · both changed']);
  assert.deepEqual(mergeKeyedDocument(original, dark, edit(original, 'web', { x: 1 })).conflicts, []);
  const description = keyedDelta(lens.keyed, original, dark);
  assert.deepEqual([...description.fields], ['appState']);
});

test('each save is labeled with what changed', () => {
  const original = base();
  assert.equal(describeChange(lens, null, original), 'Opened drawing');
  assert.equal(describeChange(lens, original, original), 'No changes');
  const cache = add(original, shape('rectangle', 'cache', 'a7'), label('cache-label', 'a8', 'cache', 'Cache\nRedis'));
  assert.equal(describeChange(lens, original, cache), "Added rectangle 'Cache'");
  assert.equal(describeChange(lens, original, edit(original, 'db', { x: 0, y: 0 })), "Moved diamond 'Database'");
  assert.equal(describeChange(lens, original, edit(original, 'db', { x: 0, width: 300, height: 90 })), "Resized diamond 'Database'");
  assert.equal(describeChange(lens, original, edit(original, 'db-label', { text: 'Postgres', originalText: 'Postgres', width: 99 })),
    "Renamed diamond 'Postgres'");
  assert.equal(describeChange(lens, original, edit(original, 'db', { strokeColor: '#e03131' })), "Restyled diamond 'Database'");
  assert.equal(describeChange(lens, original, remove(original, 'web-api')), "Deleted arrow 'Browser → Page worker'");
  assert.equal(describeChange(lens, original, remove(original, 'db', 'db-label')), "Deleted diamond 'Database'");
  const bare = add(original, shape('ellipse', 'e1', 'a7'));
  assert.equal(describeChange(lens, bare, add(bare, label('e1-label', 'a8', 'e1', 'Queue'))), "Labeled ellipse 'Queue'");
  assert.equal(describeChange(lens, original, add(original, shape('rectangle', 'r1', 'a7'), shape('rectangle', 'r2', 'a8'))),
    'Added 2 rectangles');
  assert.equal(describeChange(lens, original, add(original, shape('rectangle', 'r1', 'a7'), shape('ellipse', 'e2', 'a8'))),
    'Added 2 elements');
  assert.equal(describeChange(lens, original, edit(add(original, shape('ellipse', 'e2', 'a7')), 'web', { y: 9 })),
    "Added ellipse, moved rectangle 'Browser'");
  assert.equal(describeChange(lens, original, drawing({ ...original, appState: { viewBackgroundColor: '#fff9db' } })),
    'Changed the canvas background');
  // Only version stamps changed: not an edit.
  assert.equal(describeChange(lens, original, edit(original, 'web', {})), 'No changes');
});

test('the app adapter saves canonical bytes with a label and ignores the echo of a restore', async () => {
  let registered, notified = 0, listener;
  const bridge = { changed: () => notified++, register: api => { registered = api; } };
  let scene = { elements: base().elements, appState: { viewBackgroundColor: '#ffffff', zoom: { value: 2 } }, files: {} };
  const app = {
    serialize: () => /** @type {Parameters<typeof lens.document>[0]} */ (fake(scene)),
    load(doc) { scene = { elements: doc.elements, appState: doc.appState, files: {} }; listener('after-load'); },
    subscribe(on) { listener = on; },
  };
  connectLens(lens, app, bridge);
  assert.equal(registered.mode, 'project');
  const first = registered.save();
  assert.equal(registered.label(), 'Opened drawing');
  scene = { ...scene, elements: [...scene.elements, shape('ellipse', 'e9', 'a7')] };
  listener('v2');
  assert.equal(notified, 1);
  const second = parse(registered.save());
  assert.equal(registered.describe().summary, 'Added ellipse');
  assert.equal(registered.describe().scope, 'Excalidraw scene');
  assert.equal(second.appState.zoom, undefined);
  assert.equal(await registered.observe(), canonicalText(second));
  await registered.restore(first);
  assert.equal(notified, 1, 'restoring does not report an edit');
  assert.equal(await registered.observe(), new TextDecoder().decode(first));
  await assert.rejects(registered.restore(new TextEncoder().encode('{"type":"other"}')), /not a drawing/);
});

test('a collection without order keys keeps positions and inserts after the nearest neighbour', async () => {
  const { defineLens } = await import('../../docs/tutorial/shared/helpers/format-lens.mjs');
  const list = defineLens({ type: 'list', collections: { rows: { key: 'id' } } });
  const doc = ids => list.document({ rows: ids.map(id => ({ id, text: id.toUpperCase() })) });
  const ids = value => value.rows.map(row => row.id);
  const original = doc(['a', 'b', 'c']);
  assert.deepEqual(ids(mergeKeyedDocument(original, doc(['a', 'b', 'x', 'c']), doc(['y', 'a', 'b', 'c'])).value),
    ['y', 'a', 'b', 'x', 'c']);
  assert.deepEqual(ids(mergeKeyedDocument(original, doc(['c', 'a', 'b']), doc(['a', 'b', 'c', 'z'])).value),
    ['c', 'a', 'b', 'z']);
  assert.deepEqual(mergeKeyedDocument(original, doc(['c', 'a', 'b']), doc(['b', 'a', 'c'])).conflicts,
    ['rows · both changed the order']);
});

test('a restore waits for the finished gesture and reports pending local changes', async () => {
  let api, flush, listener, changes = 0;
  const original = drawing({ elements: [shape('rectangle', 'a', 'a0'), shape('ellipse', 'b', 'a1')] });
  let scene = original;
  connectLens(lens, {
    serialize: () => /** @type {Parameters<typeof lens.document>[0]} */ (fake(scene)),
    subscribe(fn) { listener = fn; },
    waitForGesture() { return new Promise(resolve => { flush = resolve; }); },
    load(doc) { scene = /** @type {Drawing} */ (doc); listener('loaded'); },
  }, { register(fn) { api = fn; }, changed() { changes++; } });
  api.save();
  const remote = drawing({ elements: [shape('rectangle', 'a', 'a0', { y: 80 })] });
  const restored = api.restore(new TextEncoder().encode(canonicalText(remote)));
  assert.equal(scene, original);
  scene = edit(original, 'a', { x: 55 });
  flush();
  assert.deepEqual(await restored, { localChanges: true });
  assert.deepEqual(scene.elements.map(e => [e.id, e.x, e.y]), [['a', 55, 80]]);
  assert.equal(changes, 1);
});
