import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRouteHash, parseRouteHash } from '../../docs/tutorial/shared/helpers/router.ts';
import {
  FIFTEEN_REPLAY, WELCOME_ANCHORS, arrivalPlan, desktopLink, desktopLinkPath,
} from '../../docs/tutorial/templates/desktop/desktop-links.ts';
import { PRIMARY_SCENE, SCENES } from '../../docs/tutorial/templates/desktop/desktop-scenes.ts';

type DesktopLink = NonNullable<ReturnType<typeof desktopLink>>;

// What page.mjs and desktop-shell.mjs read: the hash through the kit router, rooted at '/'
const linkOf = (href: string): DesktopLink | null => {
  const url = new URL(href, 'https://desk.example/');
  return desktopLink({ route: parseRouteHash(url.hash, { defaultPath: '/' }), search: url.search });
};
const hrefOf = (link: DesktopLink, branch: string | null = null): string =>
  formatRouteHash(desktopLinkPath(link), { branch, defaultPath: '/' });

test('the advertised Fifteen replay links replay their moves on arrival, before the workspace opens', () => {
  for (const href of ['/?demo=replay#fifteen=9.13.11', '/#fifteen=9.13.11', '/#/fifteen=9.13.11', '/#~team/fifteen=9.13.11']) {
    assert.deepEqual(linkOf(href), { kind: 'replay', app: 'fifteen', moves: [9, 13, 11] }, href);
    assert.deepEqual(arrivalPlan(linkOf(href), { seen: false }), { welcome: null, when: 'now' }, href);
  }
  const movesOf = (href: string): readonly number[] => {
    const link = linkOf(href);
    assert.ok(link && 'moves' in link);
    return link.moves;
  };
  // No moves, or moves that are not tiles: ?demo=replay plays the default path; without it, nothing
  assert.deepEqual(movesOf('/?demo=replay'), [...FIFTEEN_REPLAY]);
  assert.deepEqual(movesOf('/?demo=replay#fifteen=16.1'), [...FIFTEEN_REPLAY]);
  assert.equal(linkOf('/#fifteen=16.1'), null);
  assert.equal(linkOf('/#fifteen='), null);
});

test('a generated replay link keeps the confidential branch and parses back to the same moves', () => {
  const link: DesktopLink = { kind: 'replay', app: 'fifteen', moves: [9, 13, 11, 12] };
  assert.equal(hrefOf(link), '#/fifteen=9.13.11.12');
  assert.equal(hrefOf(link, 'team'), '#~team/fifteen=9.13.11.12');
  assert.deepEqual(linkOf('/' + hrefOf(link, 'team')), link);
});

test('window, app and scene links round-trip and wait for the workspace', () => {
  const links: DesktopLink[] = [
    { kind: 'window', id: 'win-tui-ab12c' },
    { kind: 'window', id: 'gui-0d9b2f1e-5c1a-4c7e-9a50-6b7c3c1d2e3f' },
    { kind: 'app', id: 'freedoom' },
    { kind: 'scene', id: 'fork' },
  ];
  for (const link of links) {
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
