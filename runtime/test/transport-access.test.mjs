import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.mjs';

const built = await build({ entryPoints: [new URL('../src/transport.ts', import.meta.url).pathname], bundle: true, format: 'esm', platform: 'browser', write: false });
/** @type {typeof import('../src/transport.ts')} */
const { createTransportBinding, openToRead } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`);

test('the runtime calls a page open to read by its signed access level, and by nothing before it knows it', () => {
  /** @type {((message: unknown) => void) | undefined} */
  let push;
  const { api } = createTransportBinding();
  assert.equal(openToRead(api), false);
  api.install(/** @type {Parameters<typeof api.install>[0]} */ ({
    status: { phase: 'ready' }, onStatus: () => () => {},
    extensions: { call: async () => null, subscribe: (/** @type {(message: unknown) => void} */ fn) => { push = fn; return () => {}; } },
  }));
  const says = (/** @type {string} */ access) => { push?.({ topic: 'admission', state: { access, members: [] } }); return openToRead(api); };
  assert.deepEqual(['private', 'read', 'write', 'write-anonymous'].map(says), [false, true, true, true]);
  assert.equal(says('private'), false, 'a page closed again');
});
