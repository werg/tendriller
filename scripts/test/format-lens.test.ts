import assert from 'node:assert/strict';
import test from 'node:test';
import { present } from './helpers/present.ts';
import {
  canonicalText, commutation, connectLens, keyedDelta, mergeKeyedDocument,
} from '../../docs/tutorial/shared/helpers/format-lens.ts';
import { excalidrawLens as lens, type SceneFile } from '../../docs/tutorial/shared/helpers/excalidraw-lens.ts';
import { reconcileGuiCheckpoint } from '../../docs/tutorial/shared/helpers/gui-reconcile.ts';
import { fake } from './helpers/fake.ts';

interface BoundElement {
  id: string;
  type: string;
}

interface DrawingElement {
  id: string;
  x: number;
  y: number;
  index: string;
  version: number;
  versionNonce: number;
  backgroundColor: string;
  strokeColor: string;
  strokeWidth: number;
  boundElements: BoundElement[];
  [key: string]: unknown;
}

interface Drawing extends Record<string, unknown> {
  elements: DrawingElement[];
  appState: Record<string, unknown>;
}

interface RegisteredLensApi {
  mode: string;
  save(): Uint8Array;
  label(): string;
  describe(): { summary: string; scope: string };
  observe(): string | Promise<string>;
  restore(bytes: Uint8Array): Promise<{ localChanges?: boolean } | undefined>;
}

type SceneInput = Parameters<typeof lens.document>[0];

// Elements as Excalidraw 0.18 writes them (getSceneElements / .excalidraw files).
function shape(type: string, id: string, index: string, extra: Record<string, unknown> = {}) {
  return {
    id, type, x: 100, y: 100, width: 160, height: 70, angle: 0, strokeColor: '#1e1e1e',
    backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2, strokeStyle: 'solid', roughness: 1,
    opacity: 100, groupIds: [], frameId: null, index, roundness: { type: 3 }, seed: 1337, version: 3,
    versionNonce: 1001, isDeleted: false, boundElements: null, updated: 1765700000000, link: null, locked: false,
    ...extra,
  };
}
function label(id: string, index: string, containerId: string, text: string) {
  return shape('text', id, index, {
    text, originalText: text, containerId, fontSize: 20, fontFamily: 5, textAlign: 'center',
    verticalAlign: 'middle', autoResize: true, lineHeight: 1.25, roundness: null, width: 90, height: 25,
  });
}
function arrow(id: string, index: string, from: string, to: string) {
  return shape('arrow', id, index, {
    points: [[0, 0], [200, 0]], lastCommittedPoint: null, startArrowhead: null, endArrowhead: 'arrow',
    startBinding: { elementId: from, focus: 0, gap: 4 }, endBinding: { elementId: to, focus: 0, gap: 4 },
    elbowed: false, roundness: { type: 2 }, height: 0, width: 200,
  });
}
/** The canonical document of a scene, typed as a drawing. */
const drawing = (scene: unknown): Drawing => lens.document(scene as SceneInput) as unknown as Drawing;
const base = (): Drawing => drawing({
  elements: [
    shape('rectangle', 'web', 'a0', { boundElements: [{ id: 'web-label', type: 'text' }, { id: 'web-api', type: 'arrow' }] }),
    label('web-label', 'a1', 'web', 'Browser'),
    shape('rectangle', 'api', 'a2', { x: 400, boundElements: [{ id: 'api-label', type: 'text' }, { id: 'web-api', type: 'arrow' }] }),
    label('api-label', 'a3', 'api', 'Page worker'),
    shape('diamond', 'db', 'a4', { y: 300, boundElements: [{ id: 'db-label', type: 'text' }] }),
    label('db-label', 'a5', 'db', 'Database'),
    arrow('web-api', 'a6', 'web', 'api'),
  ],
  appState: {
    viewBackgroundColor: '#ffffff', gridModeEnabled: false, selectedElementIds: { web: true },
    scrollX: 40, zoom: { value: 1.5 }, openMenu: 'canvas',
  },
  files: {},
});
const edit = (doc: Drawing, id: string, change: Record<string, unknown>): Drawing => drawing({
  ...doc,
  elements: doc.elements.map(element => element.id === id
    ? { ...element, ...change, version: element.version + 1, versionNonce: element.versionNonce + 7 }
    : element),
});
const add = (doc: Drawing, ...elements: Record<string, unknown>[]): Drawing => drawing({ ...doc, elements: [...doc.elements, ...elements] });
const remove = (doc: Drawing, ...ids: string[]): Drawing => drawing({ ...doc, elements: doc.elements.filter(element => !ids.includes(element.id)) });
const byId = (doc: Drawing, id: string): DrawingElement | undefined => doc.elements.find(element => element.id === id);
const bytes = (doc: unknown): Uint8Array => new TextEncoder().encode(canonicalText(doc));
const parse = (data: Uint8Array): Drawing => JSON.parse(new TextDecoder().decode(data)) as Drawing;

test('a scene has one canonical spelling without per-window state', () => {
  const doc = base();
  assert.deepEqual(doc.appState, { gridModeEnabled: false, viewBackgroundColor: '#ffffff' });
  const shuffled = drawing({
    elements: [...base().elements].reverse().map(element => Object.fromEntries(Object.entries(element).reverse()) as Record<string, unknown>)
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
  const pictured = drawing({
    ...doc,
    elements: [...doc.elements, image],
    files: { f1: { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,AA', created: 5, lastRetrieved: 6 } },
  });
  assert.deepEqual(pictured.files, [{ created: 5, dataURL: 'data:image/png;base64,AA', id: 'f1', mimeType: 'image/png' }]);
});

test('two peers adding different shapes at the same place both land, in a valid order', async () => {
  const original = base();
  const mine = add(original, shape('rectangle', 'cache', 'a7', { x: 700 }), label('cache-label', 'a8', 'cache', 'Cache'));
  const theirs = add(original, shape('ellipse', 'queue', 'a7', { y: 500 }));
  const merged = mergeKeyedDocument(original, mine, theirs);
  const mergedValue = merged.value as Drawing;
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.decision, 'disjoint');
  const ids = mergedValue.elements.map(element => element.id);
  assert.deepEqual(ids, ['web', 'web-label', 'api', 'api-label', 'db', 'db-label', 'web-api', 'queue', 'cache', 'cache-label']);
  const keys = mergedValue.elements.map(element => element.index);
  assert.ok(keys.every((key, i) => !i || keys[i - 1] < key), keys.join(' '));
  assert.deepEqual(byId(mergedValue, 'queue'), byId(theirs, 'queue'), 'the shared copy keeps its exact element');
  assert.equal(present(byId(mergedValue, 'cache')).index, 'a7V');
  assert.equal(present(byId(mergedValue, 'cache')).version, 4, 'a moved element gets a new version');
  assert.equal(present(byId(mergedValue, 'cache-label')).index, 'a8');
  assert.deepEqual(commutation(original, mine, theirs).decision, 'disjoint');

  const result = await reconcileGuiCheckpoint(bytes(original), bytes(mine), bytes(theirs));
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.decision, 'disjoint');
  assert.deepEqual(parse(present(result.bytes)), mergedValue);
  // Either order of the same two edits gives the same items.
  const other = mergeKeyedDocument(original, theirs, mine);
  assert.deepEqual((other.value as Drawing).elements.map(element => element.id).sort(), [...ids].sort());
});

test('edits to one shape merge by field and keep a same-field edit for review', async () => {
  const original = base();
  const moved = edit(original, 'db', { x: 140, y: 340 });
  const painted = edit(original, 'db', { backgroundColor: '#a5d8ff' });
  const merged = mergeKeyedDocument(original, moved, painted);
  assert.deepEqual(merged.conflicts, []);
  assert.equal(merged.decision, 'fields');
  const db = present(byId(merged.value as Drawing, 'db'));
  assert.deepEqual([db.x, db.y, db.backgroundColor, db.version], [140, 340, '#a5d8ff', 5]);
  assert.notEqual(db.versionNonce, present(byId(painted, 'db')).versionNonce);
  assert.deepEqual(commutation(original, moved, painted), {
    decision: 'commute', overlap: ['elements db'], reason: 'Different fields of the same items',
  });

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
  assert.equal(present(byId(parse(present(later.bytes)), 'db')).strokeColor, '#e03131');
  // The same value on both sides is not a conflict.
  assert.deepEqual(mergeKeyedDocument(original, red, edit(original, 'db', { strokeColor: '#e03131' })).conflicts, []);
});

test('a deletion merges with unrelated edits and refuses an edit of the deleted shape', () => {
  const original = base();
  const deleted = remove(original, 'db', 'db-label');
  const unrelated = edit(original, 'web', { x: 20 });
  const merged = mergeKeyedDocument(original, deleted, unrelated);
  const mergedValue = merged.value as Drawing;
  assert.deepEqual(merged.conflicts, []);
  assert.equal(byId(mergedValue, 'db'), undefined);
  assert.equal(byId(mergedValue, 'db-label'), undefined);
  assert.equal(present(byId(mergedValue, 'web')).x, 20);

  const renamed = edit(original, 'db-label', { text: 'Postgres', originalText: 'Postgres' });
  assert.deepEqual(mergeKeyedDocument(original, deleted, renamed).conflicts,
    ['elements db-label · deleted here, edited in the shared copy']);
  assert.deepEqual(mergeKeyedDocument(original, renamed, deleted).conflicts,
    ['elements db-label · edited here, deleted in the shared copy']);
  assert.equal(commutation(original, deleted, renamed).decision, 'conflict');
  assert.equal(byId(mergeKeyedDocument(original, deleted, renamed, { ordered: true }).value as Drawing, 'db-label'), undefined);
  // Both deleting is one deletion.
  assert.deepEqual(mergeKeyedDocument(original, deleted, deleted).value, deleted);
});

test('a reorder merges with an edit of the same shape and refuses two different reorders', () => {
  const original = base();
  const front = edit(original, 'db', { index: 'Zz' });
  const renamed = edit(original, 'db', { strokeWidth: 4 });
  const merged = mergeKeyedDocument(original, front, renamed);
  const mergedValue = merged.value as Drawing;
  assert.deepEqual(merged.conflicts, []);
  assert.equal(mergedValue.elements[0].id, 'db');
  assert.equal(mergedValue.elements[0].strokeWidth, 4);
  const back = edit(original, 'db', { index: 'a9' });
  assert.deepEqual(mergeKeyedDocument(original, front, back).conflicts, ['elements db · both changed index']);
});

test('two arrows bound to one box merge its bound elements as a set', () => {
  const original = base();
  const bind = (doc: Drawing, id: string, index: string): Drawing => {
    const next = add(doc, arrow(id, index, 'api', 'db'));
    return edit(next, 'db', { boundElements: [...present(byId(doc, 'db')).boundElements, { id, type: 'arrow' }] });
  };
  const mine = bind(original, 'api-db', 'a7'), theirs = bind(original, 'web-db', 'a7');
  const merged = mergeKeyedDocument(original, mine, theirs);
  assert.deepEqual(merged.conflicts, []);
  assert.deepEqual(present(byId(merged.value as Drawing, 'db')).boundElements.map(item => item.id), ['db-label', 'web-db', 'api-db']);
  assert.equal(commutation(original, mine, theirs).decision, 'commute');
  // Undo of the first edit, after the second one landed, keeps the second arrow.
  const undone = mergeKeyedDocument(mine, original, merged.value);
  assert.deepEqual(undone.conflicts, []);
  assert.equal(byId(undone.value as Drawing, 'api-db'), undefined);
  assert.deepEqual(present(byId(undone.value as Drawing, 'db')).boundElements.map(item => item.id), ['db-label', 'web-db']);
  assert.ok(byId(undone.value as Drawing, 'web-db'));
});

test('undo of my edit through gui-reconcile removes only my shape', async () => {
  const original = base();
  const mine = add(original, shape('rectangle', 'cache', 'a7'));
  const later = add(mine, shape('ellipse', 'queue', 'a8'));
  const inverse = await reconcileGuiCheckpoint(bytes(mine), bytes(original), bytes(later));
  assert.deepEqual(inverse.conflicts, []);
  assert.deepEqual(parse(present(inverse.bytes)).elements.map(element => element.id).slice(-2), ['web-api', 'queue']);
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

test('the app adapter saves canonical bytes with a label and ignores the echo of a restore', async () => {
  let registered!: RegisteredLensApi;
  let notified = 0;
  let listener: ((event: string) => void) | undefined;
  const bridge = { changed: (): void => { notified++; }, register: (api: RegisteredLensApi): void => { registered = api; } };
  let scene: { elements: Record<string, unknown>[]; appState: Record<string, unknown>; files: Record<string, SceneFile> } = {
    elements: base().elements,
    appState: { viewBackgroundColor: '#ffffff', zoom: { value: 2 } },
    files: {},
  };
  const app = {
    serialize: (): SceneInput => fake(scene),
    load(doc: Record<string, unknown>): void { const drawing = doc as Drawing; scene = { elements: drawing.elements, appState: drawing.appState, files: {} }; listener?.('after-load'); },
    subscribe(on: (event: string) => void): void { listener = on; },
  };
  connectLens(lens, app, bridge);
  assert.equal(registered.mode, 'project');
  const first = registered.save();
  assert.equal(registered.label(), 'Opened drawing');
  scene = { ...scene, elements: [...scene.elements, shape('ellipse', 'e9', 'a7')] };
  listener?.('v2');
  assert.equal(notified, 1);
  const second = parse(registered.save()) as Drawing & { appState: { zoom?: unknown } };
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
  const { defineLens } = await import('../../docs/tutorial/shared/helpers/format-lens.ts');
  const list = defineLens({ type: 'list', collections: { rows: { key: 'id' } } });
  const doc = (ids: string[]) => list.document({ rows: ids.map(id => ({ id, text: id.toUpperCase() })) });
  const ids = (value: { rows: Array<{ id: string }> }): string[] => value.rows.map(row => row.id);
  const original = doc(['a', 'b', 'c']);
  assert.deepEqual(ids(mergeKeyedDocument(original, doc(['a', 'b', 'x', 'c']), doc(['y', 'a', 'b', 'c'])).value as { rows: Array<{ id: string }> }),
    ['y', 'a', 'b', 'x', 'c']);
  assert.deepEqual(ids(mergeKeyedDocument(original, doc(['c', 'a', 'b']), doc(['a', 'b', 'c', 'z'])).value as { rows: Array<{ id: string }> }),
    ['c', 'a', 'b', 'z']);
  assert.deepEqual(mergeKeyedDocument(original, doc(['c', 'a', 'b']), doc(['b', 'a', 'c'])).conflicts,
    ['rows · both changed the order']);
});

test('a restore waits for the finished gesture and reports pending local changes', async () => {
  let api!: RegisteredLensApi;
  let flush: (() => void) | undefined;
  let listener: ((event: string) => void) | undefined;
  let changes = 0;
  const original = drawing({ elements: [shape('rectangle', 'a', 'a0'), shape('ellipse', 'b', 'a1')] });
  let scene = original;
  connectLens(lens, {
    serialize: (): SceneInput => fake(scene),
    subscribe(fn: (event: string) => void): void { listener = fn; },
    waitForGesture(): Promise<void> { return new Promise<void>(resolve => { flush = resolve; }); },
    load(doc: Record<string, unknown>): void { scene = doc as Drawing; listener?.('loaded'); },
  }, { register(fn: RegisteredLensApi): void { api = fn; }, changed(): void { changes++; } });
  api.save();
  const remote = drawing({ elements: [shape('rectangle', 'a', 'a0', { y: 80 })] });
  const restored = api.restore(new TextEncoder().encode(canonicalText(remote)));
  assert.equal(scene, original);
  scene = edit(original, 'a', { x: 55 });
  flush?.();
  assert.deepEqual(await restored, { localChanges: true });
  assert.deepEqual(scene.elements.map(e => [e.id, e.x, e.y]), [['a', 55, 80]]);
  assert.equal(changes, 1);
});
