import assert from 'node:assert/strict';
import test from 'node:test';
import { privatePreviewOs } from '../../docs/tutorial/templates/desktop/live-preview.ts';

test('a private preview tells a command that succeeded from one that failed', async () => {
  // The private drive's `run` answers an exit code and no `ok`
  const os = privatePreviewOs({
    file: () => ({}),
    tree: () => ({}),
    run: async (command: string) => ({ stdout: '', stderr: command === 'bad' ? 'no such file' : '', exitCode: command === 'bad' ? 1 : 0 }),
  } as unknown as Parameters<typeof privatePreviewOs>[0]);
  assert.equal((await os.run('good')).ok, true);
  const failed = await os.run('bad');
  assert.equal(failed.ok, false);
  assert.equal(failed.stderr, 'no such file');
});
