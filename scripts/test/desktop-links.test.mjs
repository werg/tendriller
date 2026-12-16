import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRouteHash, parseRouteHash } from '../../docs/tutorial/shared/helpers/router.mjs';
import {
  FIFTEEN_REPLAY, WELCOME_ANCHORS, arrivalPlan, desktopLink, desktopLinkPath, fifteenMoves,
} from '../../docs/tutorial/templates/desktop/desktop-links.mjs';
import {
  FIFTEEN_SEED, PRIMARY_SCENE, REPORT_COMMAND, REPORT_PATH, REPORT_SCRIPT, SCENES, availableScene, resolveLauncher,
} from '../../docs/tutorial/templates/desktop/desktop-scenes.mjs';

// What page.mjs and desktop-shell.mjs read: the hash through the kit router, rooted at '/'
const linkOf = href => {
  const url = new URL(href, 'https://desk.example/');
  return desktopLink({ route: parseRouteHash(url.hash, { defaultPath: '/' }), search: url.search });
};
const hrefOf = (link, branch = null) => formatRouteHash(desktopLinkPath(link), { branch, defaultPath: '/' });

test('the advertised Fifteen replay links replay their moves on arrival, before the workspace opens', () => {
  for (const href of ['/?demo=replay#fifteen=9.13.11', '/#fifteen=9.13.11', '/#/fifteen=9.13.11', '/#~team/fifteen=9.13.11']) {
    assert.deepEqual(linkOf(href), { kind: 'replay', app: 'fifteen', moves: [9, 13, 11] }, href);
    assert.deepEqual(arrivalPlan(linkOf(href), { seen: false }), { welcome: null, when: 'now' }, href);
  }
  // No moves, or moves that are not tiles: ?demo=replay plays the default path; without it, nothing
  assert.deepEqual(linkOf('/?demo=replay').moves, [...FIFTEEN_REPLAY]);
  assert.deepEqual(linkOf('/?demo=replay#fifteen=16.1').moves, [...FIFTEEN_REPLAY]);
  assert.equal(linkOf('/#fifteen=16.1'), null);
  assert.equal(linkOf('/#fifteen='), null);
  assert.deepEqual(fifteenMoves('fifteen=' + Array(47).fill(5).join('.')), Array(47).fill(5));
  assert.equal(fifteenMoves('fifteen=' + Array(48).fill(5).join('.')), null);
  assert.equal(fifteenMoves('fifteen=0'), null);
});

test('a generated replay link keeps the confidential branch and parses back to the same moves', () => {
  const link = { kind: 'replay', app: 'fifteen', moves: [9, 13, 11, 12] };
  assert.equal(hrefOf(link), '#/fifteen=9.13.11.12');
  assert.equal(hrefOf(link, 'team'), '#~team/fifteen=9.13.11.12');
  assert.deepEqual(linkOf('/' + hrefOf(link, 'team')), link);
  assert.throws(() => desktopLinkPath({ kind: 'replay', moves: [] }), /1 to 47/u);
  assert.throws(() => desktopLinkPath({ kind: 'replay', moves: [16] }), /1 to 47/u);
});

test('window, app and scene links round-trip and wait for the workspace', () => {
  for (const link of [{ kind: 'window', id: 'win-tui-ab12c' }, { kind: 'window', id: 'gui-0d9b2f1e-5c1a-4c7e-9a50-6b7c3c1d2e3f' },
    { kind: 'app', id: 'freedoom' }, { kind: 'scene', id: 'fork' }]) {
    for (const branch of [null, 'team']) {
      const href = hrefOf(link, branch);
      assert.deepEqual(linkOf('/P~demo/' + href), link, href);
    }
    assert.deepEqual(arrivalPlan(link, { seen: false }), { welcome: null, when: 'workspace' });
  }
  assert.equal(hrefOf({ kind: 'window', id: 'sh-1a2b3c' }), '#/window/sh-1a2b3c');
  // An id that is not plain neither parses nor formats
  assert.equal(linkOf('/#/window/..%2Fx'), null);
  assert.equal(linkOf('/#/window/a/b'), null);
  assert.equal(linkOf('/#/frame/abc'), null);
  assert.throws(() => desktopLinkPath({ kind: 'window', id: '' }), /plain id/u);
});

test('a seat invite names a window and one of its seats, P1 to P16', () => {
  const link = { kind: 'window', id: 'gui-0d9b2f1e', seat: 2 };
  assert.equal(hrefOf(link), '#/window/gui-0d9b2f1e/seat/3');
  for (const branch of [null, 'team']) assert.deepEqual(linkOf('/P~demo/' + hrefOf(link, branch)), link);
  assert.deepEqual(linkOf('/#/window/w1/seat/16'), { kind: 'window', id: 'w1', seat: 15 });
  assert.deepEqual(arrivalPlan(link), { welcome: null, when: 'workspace' });
  for (const bad of ['/#/window/w1/seat/0', '/#/window/w1/seat/17', '/#/window/w1/seat/02', '/#/window/w1/seat/x',
    '/#/window/w1/chair/1', '/#/app/freedoom/seat/1']) assert.equal(linkOf(bad), null, bad);
  for (const seat of [-1, 16, 1.5, '1']) assert.throws(() => desktopLinkPath({ kind: 'window', id: 'w1', seat }), /seat 1 to 16/u);
});

test('?demo= links: 1 starts the primary scene and history the rewind scene; the hash wins over both', () => {
  assert.deepEqual(linkOf('/?demo=1'), { kind: 'demo' });
  assert.deepEqual(linkOf('/?demo=history'), { kind: 'scene', id: 'rewind' });
  assert.deepEqual(linkOf('/?demo=1#/window/sh-1'), { kind: 'window', id: 'sh-1' });
  assert.equal(linkOf('/?demo=nope'), null);
  assert.ok(SCENES[PRIMARY_SCENE], 'the primary scene exists');
});

test('Welcome anchors open their section; a plain visit opens Welcome only the first time; invites are not desktop links', () => {
  for (const anchor of WELCOME_ANCHORS) {
    for (const href of [`/#${anchor}`, `/#/${anchor}`]) {
      assert.deepEqual(linkOf(href), { kind: 'welcome', anchor });
      assert.deepEqual(arrivalPlan(linkOf(href), { seen: true }), { welcome: anchor, when: null });
    }
    assert.equal(hrefOf({ kind: 'welcome', anchor }), `#/${anchor}`);
  }
  for (const href of ['/', '/#', '/#~team', '/#~team/', '/#invite=abc', '/#/elsewhere']) assert.equal(linkOf(href), null, href);
  assert.deepEqual(arrivalPlan(null, { seen: false }), { welcome: 'overview', when: null });
  assert.deepEqual(arrivalPlan(null, { seen: true }), { welcome: null, when: null });
  // Any action link keeps the Welcome window closed, even on a first visit
  assert.equal(arrivalPlan({ kind: 'demo' }, { seen: false }).welcome, null);
});

test('one launcher resolves built-in windows, bundled GUI apps and registered programs; absent apps hide their scenes', () => {
  const context = { gui: new Set(['fifteen', 'freedoom', 'life']), procs: { pi: { kind: 'tui' } } };
  assert.deepEqual(resolveLauncher('terminal', context), { type: 'builtin', id: 'terminal' });
  assert.deepEqual(resolveLauncher('freedoom', context), { type: 'gui', id: 'freedoom' });
  assert.deepEqual(resolveLauncher('life', context), { type: 'gui', id: 'life' });
  assert.deepEqual(resolveLauncher('pi', context), { type: 'proc', id: 'pi', kind: 'tui' });
  // The one Game of Life is the shared simulation; no program answers to the old name
  assert.equal(resolveLauncher('life-sim', context), null);
  assert.equal(resolveLauncher('excalidraw', context), null);
  assert.equal(resolveLauncher('toString', context), null);
  assert.equal(resolveLauncher('', context), null);
  const shown = Object.keys(SCENES).filter(id => availableScene(id, context));
  assert.deepEqual(shown, ['freedoom', 'fork', 'life', 'terminal', 'rewind']);
  // Registered later under the card's id: the card lights up
  assert.ok(availableScene('excalidraw', { ...context, gui: new Set([...context.gui, 'excalidraw']) }));
  assert.ok(availableScene('notebook', { ...context, gui: new Set([...context.gui, 'notebook']) }));
  assert.ok(availableScene('chess', { ...context, procs: { ...context.procs, chess: { kind: 'canvas' } } }));
  assert.equal(availableScene('nope', context), null);
});

test('the fork scene runs the seeded report program, and Fifteen seeds three legal slides', () => {
  assert.equal(REPORT_COMMAND, `python /mnt${REPORT_PATH}`);
  assert.match(REPORT_SCRIPT, /input\("Output format \[csv\/json\]\? "\)/u);
  assert.match(REPORT_SCRIPT, /range\(1, 51\)/u);
  // The same two checks fail every run: 48 passed · 2 failed
  const failing = Array.from({ length: 50 }, (_, i) => i + 1).filter(n => n === 17 || n === 42);
  assert.equal(50 - failing.length, 48);
  assert.deepEqual(FIFTEEN_SEED, [['slide', 9], ['slide', 13], ['slide', 11]]);
  assert.deepEqual(FIFTEEN_SEED.map(([, tile]) => tile), [...FIFTEEN_REPLAY]);
});
