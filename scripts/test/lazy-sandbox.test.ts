import assert from 'node:assert/strict';
import test from 'node:test';
import { createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { createLazySandbox, loadedOnce } from '../../docs/tutorial/shared/helpers/lazy-sandbox.ts';
import { fake } from './helpers/fake.ts';

test('a sandbox whose download failed once loads at the next reducer call, and once', async () => {
  let downloads = 0;
  const wasm = loadedOnce(async () => {
    if (++downloads === 1) throw new TypeError('Failed to fetch');
    return 'module';
  });
  const answer = { ok: true };
  const sandbox = createLazySandbox(async () => {
    await wasm();
    return fake<Awaited<ReturnType<Parameters<typeof createLazySandbox>[0]>>>({ invoke: async () => answer, dispose: () => {}, disposed: false, sqliteBuiltinId: null });
  }, createBuiltinRuntime({}));
  const call = () => sandbox.invoke(fake<Parameters<typeof sandbox.invoke>[0]>({}));
  await assert.rejects(call(), /Failed to fetch/);
  assert.equal(await call(), answer);
  assert.equal(await call(), answer);
  assert.equal(downloads, 2);
});
