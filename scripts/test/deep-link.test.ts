import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRouteHash } from '../../docs/tutorial/shared/helpers/router.ts';
import {
  DEEP_LINK_KEYS, copyDeepLink, deepLinkNotice, deepLinkPath, deepLinkUrl, formatDeepLink, parseDeepLink, replaceDeepLink, resolveDeepLink,
} from '../../docs/tutorial/shared/helpers/deep-link.ts';

const FACT = 'ab'.repeat(32);
const linkOf = (href: string) => parseDeepLink(parseRouteHash(new URL(href, 'https://page.example/').hash, { defaultPath: '/' }));

test('a deep link names a moment, a window, a file, a cell and a fork, and round-trips on any branch and route', () => {
  const link = { at: FACT, window: 'win-tui-ab12c', file: '/home/ada/project/README.md', cell: 3, fork: 'fork-9f' };
  assert.equal(formatDeepLink(link), `#/?t=${FACT}&w=win-tui-ab12c&f=%2Fhome%2Fada%2Fproject%2FREADME.md&c=3&k=fork-9f`);
  assert.deepEqual(linkOf('/' + formatDeepLink(link)), { ...link, invalid: [] });
  assert.deepEqual(linkOf('/P~demo/' + formatDeepLink(link, { branch: 'team' })), { ...link, invalid: [] });
  assert.equal(formatDeepLink({ file: '/notes/today.md' }, { path: '/notes', branch: 'team' }), '#~team/notes?f=%2Fnotes%2Ftoday.md');
  assert.deepEqual(linkOf('/#~team/notes?f=/notes/today.md'), { file: '/notes/today.md', invalid: [] });
  assert.deepEqual(linkOf('/#/?c=cell-7'), { cell: 'cell-7', invalid: [] });
  assert.deepEqual(Object.values(DEEP_LINK_KEYS), ['t', 'w', 'f', 'c', 'k']);
});

test('a plain visit, an invite and other query keys are no deep link; a wrong part is named, the rest still read', () => {
  assert.equal(linkOf('/'), null);
  assert.equal(linkOf('/#/window/abc'), null);
  assert.equal(linkOf('/#/?other=1'), null);
  assert.equal(linkOf('/#invite=xyz?t=' + FACT), null);
  assert.deepEqual(linkOf('/#/?t=nothex&f=/a/../etc/passwd&w=ok-1'), { window: 'ok-1', invalid: ['at', 'file'] });
  assert.deepEqual(linkOf('/#/?f=relative.txt&c=-1&k=../x'), { invalid: ['file', 'cell', 'fork'] });
  assert.equal(deepLinkPath('/a//b/'), '/a/b');
  assert.equal(deepLinkPath('/a/./b'), null);
  assert.equal(deepLinkPath('/' + 'x'.repeat(1024)), null);
  assert.equal(deepLinkPath('/a\nb'), null);
  assert.throws(() => formatDeepLink({ at: 'now' }), /moment|at/u);
  assert.throws(() => formatDeepLink({ file: 'a.txt' }), /file/u);
});

test('a deep link URL keeps the page, its branch and its search, without one-time parameters', () => {
  assert.equal(deepLinkUrl({ window: 'w1' }, { href: 'https://page.example/s/abc/?demo=1&x=2#~team/window/old' }),
    'https://page.example/s/abc/?x=2#~team/?w=w1');
  assert.equal(deepLinkUrl({ at: FACT }, { href: 'https://page.example/' }), `https://page.example/#/?t=${FACT}`);
});

test('the address follows the view: a deep link replaces the last one, keeps the route, and leaves no hash when dropped', () => {
  const calls: [unknown, string | URL | null | undefined][] = [];

  const loc = { pathname: '/s/abc/', search: '?x=2', hash: '#~team/notes?w=old&keep=1' };

  const hist = {
    state: { s: 1 },
    replaceState: (state: unknown, _unused: string, url?: string | URL | null) => {
      calls.push([state, url]);
      const u = new URL(String(url), 'https://p.example');
      loc.hash = u.hash;
    },
  };
  assert.equal(replaceDeepLink({ at: FACT, file: '/a.txt' }, { location: loc, history: hist }), `/s/abc/?x=2#~team/notes?keep=1&t=${FACT}&f=%2Fa.txt`);
  assert.deepEqual(calls[0][0], { s: 1 }, 'history state is kept');
  replaceDeepLink(null, { location: loc, history: hist });
  assert.equal(loc.hash, '#~team/notes?keep=1');
  // Unchanged: no new history entry
  replaceDeepLink(null, { location: loc, history: hist });
  assert.equal(calls.length, 2);

  const root = { pathname: '/', search: '', hash: '#/?w=w1' };
  replaceDeepLink(null, {
    location: root,
    history: { state: null, replaceState: (_s, _u, url) => { root.hash = new URL(String(url), 'https://p.example').hash; } },
  });
  assert.equal(root.hash, '');
  // An invite is never rewritten

  const invite = { pathname: '/', search: '', hash: '#invite=abc' };
  assert.equal(replaceDeepLink({ window: 'w' }, { location: invite, history: hist }), null);
});

test('each part resolves on its own; what is gone or out of reach is said plainly and the rest still opens', async () => {
  const link = linkOf(`/#/?t=${FACT}&w=gone-1&f=/secret.txt&c=2`);
  assert.ok(link);
  assert.deepEqual(link.invalid, []);
  const order: string[] = [];
  const resolution = await resolveDeepLink(link, {
    at: async id => { order.push('at'); return { status: 'ok', moment: id }; },
    window: async () => { order.push('window'); return { status: 'gone', message: 'This window was closed at 14:05. Showing the moment before.' }; },
    file: async () => { order.push('file'); return { status: 'no-access' }; },
    cell: async () => { order.push('cell'); throw Error('The notebook is still opening.'); },
  });
  assert.deepEqual(order, ['at', 'window', 'file', 'cell']);
  assert.equal(resolution.ok, false);
  assert.equal((resolution.parts.at as { moment?: string }).moment, FACT);
  assert.deepEqual(resolution.parts.cell, { status: 'not-yet', message: 'The notebook is still opening.' });
  assert.deepEqual(deepLinkNotice(resolution), [
    'This window was closed at 14:05. Showing the moment before.',
    "You don't have access to this file. Ask someone on this page to share it with you.",
    'The notebook is still opening.',
  ]);
  const unsupported = await resolveDeepLink(linkOf('/#/?k=fork-1&w=w1'), { window: () => ({ status: 'ok' }) });
  assert.deepEqual(deepLinkNotice(unsupported), ["This page doesn't open fork links."]);
  const invalid = await resolveDeepLink(linkOf('/#/?t=zz&w=w1'), { window: () => 'w1' });
  assert.deepEqual(invalid.parts, { at: { status: 'invalid' }, window: { status: 'ok', value: 'w1' } });
  assert.deepEqual(deepLinkNotice(invalid), ["The link names a moment this page can't read."]);
  assert.deepEqual(deepLinkNotice(await resolveDeepLink(linkOf('/#/?w=w1'), { window: () => ({ status: 'ok' }) })), []);
});

test('copying a link reports a refused clipboard instead of failing', async () => {
  const copied: string[] = [];
  assert.equal(await copyDeepLink('https://p.example/#/?w=1', { clipboard: { writeText: async t => { copied.push(t); } } }), true);
  assert.deepEqual(copied, ['https://p.example/#/?w=1']);
  assert.equal(await copyDeepLink('x', { clipboard: { writeText: async () => { throw Error('denied'); } } }), false);
  assert.equal(await copyDeepLink('x', { clipboard: undefined }), false);
});
