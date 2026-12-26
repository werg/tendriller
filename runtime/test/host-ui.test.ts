// What a page shows of the runtime's own chrome (runtime/src/host-ui.ts): `tendril.hostUi` opens
// Page options through the utility (also when asked before
// the utility mounted), and a page that asks for names itself gets no
// runtime name notice (runtime/src/name-notice.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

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
const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as {
  createHostUi(): {
    api: { openPageOptions(section?: string): void; configure(opts: Record<string, unknown>): void };
    view: { setOpener(fn: (section?: string) => void): void };
  };
  watchNameNotice(extensions: { call(name: string): Promise<unknown> }, view: unknown): () => void;
};

test('openPageOptions reaches the utility, waiting for it if needed; unknown sections are refused', () => {
  const { api, view } = mod.createHostUi();
  const opened: string[] = [];
  api.openPageOptions('sync');
  assert.deepEqual([...opened], []);
  view.setOpener(section => { opened.push(section ?? 'menu'); });
  api.openPageOptions();
  api.openPageOptions('diagnostics');
  assert.deepEqual([...opened], ['sync', 'menu', 'diagnostics']);
  assert.throws(() => api.openPageOptions('settings'), TypeError);
});

test('a page that asks for names itself gets no runtime name notice', async () => {
  const hadDocument = 'document' in globalThis;
  (globalThis as { document?: unknown }).document ??= fake<Document>({});
  try {
    const { api, view } = mod.createHostUi();
    api.configure({ nameNotice: 'page' });
    const calls: string[] = [];
    const extensions = { call: async (name: string) => { calls.push(name); return { mode: 'member', signedIn: true, acknowledged: true, alias: 'ab12' }; } };
    const stop = mod.watchNameNotice(extensions, view);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...calls], [], 'the runtime does not even ask while the page owns the question');
    stop();
    const fresh = mod.createHostUi();
    const stopFresh = mod.watchNameNotice(extensions, fresh.view);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual([...calls], ['name.state']);
    stopFresh();
  } finally {
    if (!hadDocument) delete (globalThis as { document?: unknown }).document;
  }
});
