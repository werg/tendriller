import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { openExclusiveSqliteFence } from '@chronolog/peer-session/native';
import { listenLocalIpc, resolveUnixSocketPath } from '../../session/ipc.ts';
import { tempDir } from './helpers/temp-dir.ts';

test('listening requires a held fence and never unlinks a socket without it', async t => {
  if (process.platform === 'win32') return;
  const root = tempDir(t, 'ipc-fence-listen-');
  // No fence: the listen must be refused
  await assert.rejects(listenLocalIpc(root, socket => socket.destroy()), { code: 'OWNER_FENCE_REQUIRED' });
  const fence = openExclusiveSqliteFence(join(root, 'owner.sqlite'));
  const listener = await listenLocalIpc(root, socket => socket.destroy(), { fence });
  try {
    assert.equal(listener.descriptor.transport, 'unix-socket');
    // A released fence is not proof of ownership: a second listener must not replace the live socket.
    fence.close();
    await assert.rejects(listenLocalIpc(root, socket => socket.destroy(), { fence }), { code: 'OWNER_FENCE_REQUIRED' });
    assert.ok((await lstat(resolveUnixSocketPath(root))).isSocket());
  } finally {
    await listener.close();
  }
});
