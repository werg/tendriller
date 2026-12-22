// What a page shows of the runtime's own chrome (runtime/src/host-ui.ts): `tendril.hostUi` layers
// its settings like chat.configure, opens Page options through the utility (also when asked before
// the utility mounted), reports the attention dot, and a page that asks for names itself gets no
// runtime name notice (runtime/src/name-notice.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.mjs';
import { fake } from '../../scripts/test/helpers/fake.mjs';

const bundle = await build({
  stdin: {
    contents: `
      export { createHostUi, hostUiView } from './runtime/src/host-ui.ts';
      export { watchNameNotice } from './runtime/src/name-notice.ts';
    `,
    resolveDir: new URL('../..', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  write: false,
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('configure layers settings and undoing one restores the others', () => {
  const { api, view } = mod.createHostUi();
  assert.deepEqual({ ...api.settings }, { pageOptions: 'floating', nameNotice: 'runtime' });
  const seen = [];
  view.onSettings(settings => seen.push({ ...settings }));
  const undoPage = api.configure({ pageOptions: 'page' });
  const undoName = api.configure({ nameNotice: 'page' });
  assert.deepEqual({ ...view.settings }, { pageOptions: 'page', nameNotice: 'page' });
  undoPage();
  undoPage();
  assert.deepEqual({ ...api.settings }, { pageOptions: 'floating', nameNotice: 'page' });
  undoName();
  assert.deepEqual({ ...api.settings }, { pageOptions: 'floating', nameNotice: 'runtime' });
  assert.equal(seen.length, 4);
  assert.throws(() => api.configure({ pageOptions: 'corner' }), TypeError);
  assert.equal(mod.hostUiView(api), view);
});

test('openPageOptions reaches the utility, waiting for it if needed; unknown sections are refused', () => {
  const { api, view } = mod.createHostUi();
  const opened = [];
  api.openPageOptions('sync');
  assert.deepEqual(opened, []);
  view.setOpener(section => opened.push(section ?? 'menu'));
  api.openPageOptions();
  api.openPageOptions('diagnostics');
  assert.deepEqual(opened, ['sync', 'menu', 'diagnostics']);
  assert.throws(() => api.openPageOptions('settings'), TypeError);
});

test('status reports the attention dot once per change', () => {
  const { api, view } = mod.createHostUi();
  assert.deepEqual({ ...api.status() }, { attention: false, tone: null, reason: null });
  const seen = [];
  const off = api.onStatus(status => seen.push(status.reason));
  view.setStatus({ attention: true, tone: 'update', reason: 'New version available' });
  view.setStatus({ attention: true, tone: 'update', reason: 'New version available' });
  view.setStatus({ attention: false, tone: 'danger', reason: 'ignored' });
  off();
  view.setStatus({ attention: true, tone: 'busy', reason: 'Guest requests waiting' });
  assert.deepEqual(seen, ['New version available', null]);
  assert.equal(api.status().tone, 'busy');
});

test('a page that asks for names itself gets no runtime name notice', async () => {
  const hadDocument = 'document' in globalThis;
  globalThis.document ??= fake({});
  try {
    const { api, view } = mod.createHostUi();
    api.configure({ nameNotice: 'page' });
    const calls = [];
    const extensions = { call: async name => { calls.push(name); return { mode: 'member', signedIn: true, acknowledged: true, alias: 'ab12' }; } };
    const stop = mod.watchNameNotice(extensions, view);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, [], 'the runtime does not even ask while the page owns the question');
    stop();
    // Without the page's say-so the runtime asks as before
    const fresh = mod.createHostUi();
    const stopFresh = mod.watchNameNotice(extensions, fresh.view);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(calls, ['name.state']);
    stopFresh();
  } finally {
    if (!hadDocument) delete globalThis.document;
  }
});
