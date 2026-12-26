import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.ts';

const built = await build({ entryPoints: [new URL('../src/transport.ts', import.meta.url).pathname], bundle: true, format: 'esm', platform: 'browser', write: false });
const { createTransportBinding, openToRead } = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`) as typeof import('../src/transport.ts');

test('the runtime calls a page open to read by its signed access level, and by nothing before it knows it', () => {
  let push: ((message: unknown) => void) | undefined;
  const { api } = createTransportBinding();
  assert.equal(openToRead(api), false);
  api.install({
    status: { phase: 'ready' }, onStatus: () => () => {},
    extensions: { call: async () => null, subscribe: (fn: (message: unknown) => void) => { push = fn; return () => {}; } },
  } as unknown as Parameters<typeof api.install>[0]);
  const says = (access: string) => { push?.({ topic: 'admission', state: { access, members: [] } }); return openToRead(api); };
  assert.deepEqual(['private', 'read', 'write', 'write-anonymous'].map(says), [false, true, true, true]);
  assert.equal(says('private'), false, 'a page closed again');
});
