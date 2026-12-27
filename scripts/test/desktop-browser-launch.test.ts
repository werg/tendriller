// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import test from 'node:test';
import { OS_BROWSER_ENV, parseBrowserLaunchCommand } from '../../docs/tutorial/templates/desktop/browser-launch.ts';
import { availableScene, resolveLauncher } from '../../docs/tutorial/templates/desktop/desktop-scenes.ts';
import { imports as desktopImports } from '../../docs/tutorial/templates/desktop/domain.ts';

test('parseBrowserLaunchCommand routes browser/xdg-open/open URLs to Browser and files to Files', () => {
  assert.deepEqual(parseBrowserLaunchCommand('browser'), { kind: 'browser' });
  assert.deepEqual(parseBrowserLaunchCommand('browser http://localhost:3000'), { kind: 'browser', url: 'http://localhost:3000' });
  assert.deepEqual(parseBrowserLaunchCommand('xdg-open https://example.com/docs'), { kind: 'browser', url: 'https://example.com/docs' });
  assert.deepEqual(parseBrowserLaunchCommand('open localhost:5173/app'), { kind: 'browser', url: 'localhost:5173/app' });
  assert.deepEqual(parseBrowserLaunchCommand('open "http://127.0.0.1:8080"'), { kind: 'browser', url: 'http://127.0.0.1:8080' });
  assert.deepEqual(parseBrowserLaunchCommand('sensible-browser example.com'), { kind: 'browser', url: 'example.com' });
  assert.deepEqual(parseBrowserLaunchCommand('open /mnt/shared/notes.txt'), { kind: 'file', path: '/mnt/shared/notes.txt' });
  assert.deepEqual(parseBrowserLaunchCommand('xdg-open ./README.md'), { kind: 'file', path: './README.md' });
  assert.equal(parseBrowserLaunchCommand('ls -la'), null);
  assert.equal(parseBrowserLaunchCommand('open https://example.com | cat'), null);
  assert.equal(parseBrowserLaunchCommand('browser --help'), null);
  assert.match(OS_BROWSER_ENV, /777;open-url;%s/);
});

test('browser is a built-in Desktop app and Welcome scene', () => {
  assert.deepEqual(resolveLauncher('browser'), { type: 'builtin', id: 'browser' });
  const scene = availableScene('browser');
  assert.equal(scene?.app, 'browser');
  assert.equal(scene?.run, 'browser');
});

test('wm openWindow accepts kind "browser" and "shared-browser" with validated http(s) url', async () => {
  const stub = `const defineApplicationReducer = spec => ({
    initialState: spec.initialState,
    reduce: (state, tx, ctx) => {
      const cmd = tx?.payload?.command;
      const entry = spec.commands?.[cmd];
      if (!entry) return { ok: false, code: 'unknown_command' };
      return entry.run(state, tx.payload.arguments, tx, ctx);
    },
    query: (state, req, ctx) => spec.queries?.[req?.query ?? 'wm']?.run(state, req?.arguments ?? {}, ctx) ?? null,
  });`;
  const src = desktopImports['app/wm']
    .replace("import { open as openImage } from 'chronolog:pages';", '')
    .replace("import { sha256 } from 'chronolog:crypto';", '')
    .replace("import { defineReducer as defineApplicationReducer } from 'chronolog/reducer';", stub);
  const mod = (await import(`data:text/javascript,${encodeURIComponent(src)}`)) as {
    default: {
      reduce(state: unknown, tx: unknown, ctx: unknown): { ok: boolean; state: { windows: Record<string, { kind: string; url?: string }> } };
    };
  };
  const wm = mod.default;
  const ctx = { can: () => true, topic: () => ({}) };
  const tx = (args: Record<string, unknown>, opId = 'op-1') => ({
    author: 'a'.repeat(64),
    opId,
    authorTime: 1000,
    payload: { command: 'openWindow', arguments: args },
  });

  const opened = wm.reduce(null, tx({ id: 'win-web', kind: 'browser', title: 'Docs', url: 'http://localhost:3000/docs' }), ctx);
  assert.equal(opened.ok, true);
  assert.equal(opened.state.windows['win-web']?.kind, 'shared-browser');
  assert.equal(opened.state.windows['win-web']?.url, 'http://localhost:3000/docs');

  // Unsafe schemes are stripped, never stored.
  const unsafe = wm.reduce(opened.state, tx({ id: 'win-bad', kind: 'shared-browser', url: 'javascript:alert(1)' }, 'op-2'), ctx);
  assert.equal(unsafe.ok, true);
  assert.equal(unsafe.state.windows['win-bad']?.url, undefined);
});
