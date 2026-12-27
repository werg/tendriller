// A shared app window a peer opens loads its app only for those who open it or are part of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PrincipalId } from '@chronolog/peer-session';
import type { DesktopWindow } from '../../docs/tutorial/templates/desktop/desktop-store.ts';
import { mountObservedWindow, mountWhenShown, partOfWindow, rememberedOpens } from '../../docs/tutorial/templates/desktop/observed-window.ts';
import { fake } from './helpers/fake.ts';

/** The members the observed window sets on our hand-made DOM stand-in. */
interface FakeNode {
  tag: string;
  children: FakeNode[];
  dataset: Record<string, string>;
  textContent: string;
  removed?: boolean;
  hidden?: boolean;
  onclick(): void;
  remove(): void;
  removeAttribute(name: string): void;
  append(...c: FakeNode[]): void;
  replaceChildren(...c: FakeNode[]): void;
  [key: string]: unknown;
}

/** A stand-in node where the module types a DOM element: it has only the members above. */
const asElement = (node: object): HTMLElement => node as HTMLElement;

const fakeDocument = () => {
  const node = (tag: string): FakeNode => ({
    tag,
    children: [],
    dataset: {},
    textContent: '',
    onclick() {},
    remove() { this.removed = true; },
    removeAttribute(name: string) { delete this[name]; },
    append(...c: FakeNode[]) { this.children.push(...c); },
    replaceChildren(...c: FakeNode[]) { this.children = c; },
  });
  return { createElement: node };
};

// Partial window records: the fields the card reads (a saved point also names bytes it never opens)
const card = (record: unknown): DesktopWindow => record as DesktopWindow;
const record = {
  id: 'gui-1',
  kind: 'gui',
  appName: 'chess',
  title: 'Chess',
  owner: 'ada',
  points: [{ id: 'p1', author: 'ada', label: 'e4', time: 0, action: { summary: 'Moved e4', verdict: 'attested' } }],
};
const win = card(record);

test('only the window\'s opener, a seated player, or a visitor who chose it is part of a shared app window', () => {
  assert.equal(partOfWindow(win, { me: ['bob'] }), false, 'a peer\'s window is not part of this visitor');
  assert.equal(partOfWindow(win, { me: ['ada'] }), true, 'the device that opened it');
  assert.equal(partOfWindow(win, { me: ['bob'], opened: new Set(['gui-1']) }), true, 'a visitor who opened it here');
  const game = { ...win, owner: 'ada', seats: [{ author: 'ada' }, { author: 'bob-key' }, null] };
  assert.equal(partOfWindow(game, { me: ['bob', 'bob-key'] }), true, 'a seated player\'s window is live');
  assert.equal(partOfWindow(game, { me: ['carol'] }), false, 'a spectator is not');
  assert.equal(partOfWindow({ ...win, pkg: {} }, { me: ['bob'] }), true, 'a package window keeps its own rules');
  assert.equal(partOfWindow({ ...win, isLocal: true }, { me: [] }), true);
  assert.equal(partOfWindow({ ...win, appName: 'fifteen' }, { me: ['bob'], inlineApps: new Set(['fifteen', 'notebook']) }), true, 'inline apps mount without an opt-in Open gate');
  assert.equal(partOfWindow({ ...win, appName: 'nethack' }, { me: ['bob'], inlineApps: new Set(['fifteen', 'notebook']) }), false, 'heavy external apps keep the opt-in Open gate');
});

test('a window a viewer chose to open stays open for that viewer after a reload, never for another viewer', () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, String(value)) };
  let who: string | null = 'bob';
  const before = rememberedOpens({ storage: () => storage, viewer: () => who });
  before.add('gui-1');
  // The page reloads: a new page view reads the same storage
  const reloaded = rememberedOpens({ storage: () => storage, viewer: () => who });
  assert.equal(partOfWindow(win, { me: ['bob'], opened: reloaded }), true, 'an opened window stays open after a reload');
  who = 'carol';
  assert.equal(partOfWindow(win, { me: ['carol'], opened: reloaded }), false, 'another viewer on this device chose nothing');
  // Before the session opens, a choice lasts for this page view only
  who = null;
  const early = rememberedOpens({ storage: () => null, viewer: () => who });
  early.add('gui-2');
  assert.equal(early.has('gui-2'), true);
  assert.equal(rememberedOpens({ storage: () => storage, viewer: () => who }).has('gui-2'), false);
  // At most `limit` per viewer: the oldest choice goes first
  who = 'bob';
  const few = rememberedOpens({ storage: () => storage, viewer: () => who, limit: 2 });
  few.add('gui-3');
  few.add('gui-4');
  const again = rememberedOpens({ storage: () => storage, viewer: () => who, limit: 2 });
  assert.deepEqual(['gui-1', 'gui-3', 'gui-4'].map(id => again.has(id)), [false, true, true]);
});

test('an observed window loads its app on Open or once the visitor is part of it, and not before', () => {
  const dom = fakeDocument();
  Object.assign(globalThis, { document: dom });
  try {
    let mounts = 0;
    const calls: unknown[][] = [];
    const live = () => {
      mounts++;
      return {
        update: (w?: DesktopWindow) => calls.push(['update', w?.id]),
        visibility: (v: boolean) => calls.push(['visibility', v]),
        destroy: () => calls.push(['destroy']),
      };
    };
    const body = dom.createElement('div');
    const opened = new Set<string>();
    const isPart = (w: DesktopWindow) => partOfWindow(w, { me: ['bob'], opened });
    const view = mountObservedWindow(asElement(body), win, { live, isPart, open: () => { opened.add(win.id); view.start(); } });
    view.update(win);
    view.visibility(false);
    view.update(card({ ...record, points: [...record.points, { id: 'p2', author: 'ada', label: 'e5', action: { summary: 'Moved e5' } }] }));
    assert.equal(mounts, 0, 'new steps from the peer render as text; the app does not load');
    assert.equal(view.live, false);
    const openBtn = body.children[0].children[0].children.find(c => c.dataset?.action === 'open-observed');
    assert.ok(openBtn);
    openBtn.onclick();
    assert.equal(mounts, 1, 'Open loads the app');
    assert.deepEqual(calls, [['visibility', false]], 'in the stage state it has now');
    view.update(win);
    assert.deepEqual(calls.at(-1), ['update', 'gui-1'], 'and the app takes the window from then on');
    const seated = mountObservedWindow(asElement(dom.createElement('div')), win, fake({ live, isPart }));
    seated.update({ ...win, seats: [{ author: 'bob' }] });
    assert.equal(mounts, 2, 'taking a seat makes the window live');
    view.destroy();
    assert.deepEqual(calls.at(-1), ['destroy']);
  } finally { Reflect.deleteProperty(globalThis, 'document'); }
});

test('a process window nobody shows is not mounted; it mounts on first show with the latest window', () => {
  const calls: unknown[] = [];
  const view = mountWhenShown(() => {
    calls.push('mount');
    return {
      update: (w?: { pid?: string }) => calls.push(['update', w?.pid]),
      visibility: (v: boolean) => calls.push(['visibility', v]),
    };
  });
  view.visibility(false);
  view.update(card({ pid: 'a' }));
  view.update(card({ pid: 'b' }));
  assert.deepEqual(calls, [], 'hidden: nothing mounts or renders');
  view.visibility(true);
  assert.deepEqual(calls, ['mount', ['update', 'b'], ['visibility', true]]);
  view.update(card({ pid: 'c' }));
  assert.deepEqual(calls.at(-1), ['update', 'c']);
  const opened = mountWhenShown(() => ({ openPath: (path: string) => path.toUpperCase() }));
  assert.equal(opened.openPath('x'), 'X', 'opening a path mounts it');
  // A scene or the tour runs a command in a terminal that may not be shown yet (the fork scene's
  // `terminal.note(...)` then `terminal.runCommand(...)`): both mount it and reach the shell
  const ran: unknown[][] = [];
  const shell = mountWhenShown(() => ({ note: (text: string) => ran.push(['note', text]), runCommand: (cmd: string) => ran.push(['run', cmd]) }));
  shell.note('hint');
  shell.runCommand('python report.py');
  assert.deepEqual(ran, [['note', 'hint'], ['run', 'python report.py']]);
});

test('a peer window\'s summary reads its signed picture only while on screen, one node per point', async () => {
  const listeners = new Set<() => void>();
  const doc = Object.assign(fakeDocument(), {
    hidden: false,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  });
  Object.assign(globalThis, { document: doc });
  const urls: string[] = [];
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = () => { urls.push('blob:' + urls.length); return urls.at(-1) as string; };
  URL.revokeObjectURL = () => {};
  try {
    const signed = [{ factId: 'p1', ref: 'cas:sha256-' + '1'.repeat(64), bytes: 900, mediaType: 'image/webp', authorHex: 'ada' as PrincipalId, topic: 'wm' }];
    const reads: string[] = [];
    const previews = fake<NonNullable<Parameters<typeof mountObservedWindow>[2]['previews']>>({
      list: async () => signed,
      read: async p => { reads.push(p.factId ?? ''); return new Uint8Array(p.bytes ?? 0); },
    });
    const body = doc.createElement('div');
    // A point names the fact that saved it; its own id is the client's
    const first = { ...record, points: [{ ...record.points[0], id: 'point-1', factId: 'p1' }] };
    const win1 = card(first);
    const view = mountObservedWindow(asElement(body), win1, { live: () => ({}), isPart: () => false, open() {}, previews, who: x => x ?? '' });
    const settle = () => new Promise(r => setTimeout(r, 0));
    view.visibility(false);
    await settle();
    assert.deepEqual(reads, [], 'off stage: the picture is not read');
    doc.hidden = true;
    view.visibility(true);
    await settle();
    assert.deepEqual(reads, [], 'in a background tab: not read');
    doc.hidden = false;
    for (const fn of listeners) fn();
    await settle();
    assert.deepEqual(reads, ['p1'], 'shown: one read');
    const [, figure] = body.children[0].children[0].children;
    assert.equal(figure.hidden, false);
    assert.match(figure.children[1].textContent, /^Picture signed by ada with this step/u);
    view.update(win1);
    view.visibility(true);
    await settle();
    assert.deepEqual(reads, ['p1'], 'the same point is not read again');
    signed.push({ ...signed[0], factId: 'p2', ref: 'cas:sha256-' + '2'.repeat(64) });
    view.update(card({ ...first, points: [...first.points, { id: 'point-2', factId: 'p2', author: 'ada', action: {} }] }));
    await settle();
    assert.deepEqual(reads, ['p1', 'p2'], 'a new point with a picture: one more read');
    view.update(card({ ...first, points: [...first.points, { id: 'point-2', author: 'ada', action: {} }] }));
    await settle();
    assert.equal(figure.hidden, true, 'a point without a picture shows none');
    assert.deepEqual(reads, ['p1', 'p2']);
    view.destroy();
    assert.equal(listeners.size, 0);
  } finally {
    Reflect.deleteProperty(globalThis, 'document');
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  }
});
