import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const compiled = await build({
  entryPoints: [new URL('../src/kernel.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Kernel', platform: 'browser', write: false,
});

const publication = {
  id: '7', base: '/page/_publications/7/', entry: 'app.html',
  runtime: { version: 'fixture', base: '/runtime/' },
  assets: ['app.html', 'index.html', 'notes #1?/café 100%/review.html'].map(path => ({ path, type: 'text/html', sha256: 'a'.repeat(64) })),
};
const configuration = {
  id: 'page', base: '/page/', version: 7, application: { id: '12'.repeat(32) },
  features: { shared_by: 'Fixture', speech: null }, publication, documentPath: 'app.html',
};

test('startup keeps the page URL so reloads and new tabs open the latest release; only a /_publications/ URL pins', () => {
  for (const documentPath of ['index.html', 'notes #1?/café 100%/review.html']) {
    const rewritten: unknown[] = [];
    const stop = new Error('stop before connecting the core');
    const context: Record<string, unknown> = {
      URL, location: new URL('https://fixture.test/page/?review=1#draft'),
      history: { state: { draft: true }, replaceState(_state: unknown, _title: unknown, url: unknown) { rewritten.push(url); } },
      navigator: {},
      window: { get MediaStreamTrack() { throw stop; } },
    };
    runInNewContext(compiled.outputFiles[0].text, context);
    const Kernel = context.Kernel as { startRuntime(config: Record<string, unknown>): unknown };
    assert.throws(() => Kernel.startRuntime({ ...configuration, documentPath }), error => error === stop);
    assert.deepEqual(rewritten, [], 'The address bar is not pinned to the release that happened to load.');
    assert.equal(publication.entry, 'app.html');
  }
});
