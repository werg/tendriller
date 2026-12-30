import assert from 'node:assert/strict';
import test from 'node:test';
import { loadedOnce } from '../../docs/tutorial/shared/helpers/loaded-once.ts';

test('a download that failed once is tried again at the next call, and made once', async () => {
  let downloads = 0;
  const wasm = loadedOnce(async () => {
    if (++downloads === 1) throw new TypeError('Failed to fetch');
    return 'module';
  });
  await assert.rejects(wasm(), /Failed to fetch/);
  assert.equal(await wasm(), 'module');
  assert.equal(await wasm(), 'module');
  assert.equal(downloads, 2);
});
