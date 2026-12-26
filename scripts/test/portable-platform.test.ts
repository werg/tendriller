// Portable IPC uses Chronolog's real node:sqlite ownership fence; these checks do
// not qualify the reducer SQL engine, WebRTC, or deployment.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, rm, stat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { openExclusiveSqliteFence } from '@chronolog/peer-session/native';
import { listenLocalIpc, connectLocalIpc } from '../../session/ipc.ts';
import { packTarGz, unpackTarGz } from '../../contract/archive.ts';
import { extractVerifiedTarGz } from '../../contract/release-verify.ts';
import { ownedTempDir, tempDir } from './helpers/temp-dir.ts';

for (const preferredTransport of ['auto', 'loopback-tcp'] as const) {
  test(`real ${preferredTransport} IPC connects, authenticates fallback and closes`, async t => {
    const directory = await realpath(ownedTempDir('portable-ipc-'));
    let fence: ReturnType<typeof openExclusiveSqliteFence> | undefined;
    t.after(async () => { try { fence?.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
    fence = openExclusiveSqliteFence(join(directory, 'owner.sqlite'));
    const listener = await listenLocalIpc(directory, socket => { socket.on('error', () => {}); socket.end('ready'); }, { preferredTransport, fence });
    const { socket, descriptor } = await connectLocalIpc(directory);
    try {
      const chunks: Buffer[] = [];
      socket.on('data', chunk => chunks.push(chunk as Buffer));
      await once(socket, 'close');
      assert.equal(Buffer.concat(chunks).toString(), 'ready');
      if (preferredTransport === 'loopback-tcp') {
        assert.equal(descriptor.transport, 'loopback-tcp');
        assert.equal(listener.verifyLoopbackToken(descriptor.token), true);
        assert.equal(listener.verifyLoopbackToken('0'.repeat(64)), false);
      } else {
        assert.equal(descriptor.transport, process.platform === 'win32' ? 'windows-named-pipe' : 'unix-socket');
      }
      if (process.platform !== 'win32') assert.equal((await stat(join(directory, 'endpoint.json'))).mode & 0o777, 0o600);
    } finally { socket.destroy(); await listener.close(); }
  });
}

test('extraction and physical IPC locks need no shell tools', async t => {
  const directory = await realpath(tempDir(t, 'portable-state-'));
  const fence = openExclusiveSqliteFence(join(directory, 'owner.sqlite'));
  try { assert.throws(() => openExclusiveSqliteFence(join(directory, 'owner.sqlite')), { code: 'OWNER_BUSY' }); } finally { fence.close(); }
  const archive = packTarGz([{ path: 'nested/file.txt', bytes: 'portable' }]);
  assert.equal(new TextDecoder().decode(unpackTarGz(archive).get('nested/file.txt')), 'portable');
  const result = extractVerifiedTarGz(archive, join(directory, 'extract'), { expectedSha256: createHash('sha256').update(archive).digest('hex') });
  assert.deepEqual(result.written, ['nested/file.txt']);
});

test('failed IPC descriptor publication closes the listening socket', async t => {
  const directory = await realpath(ownedTempDir('portable-listen-failure-'));
  let fence: ReturnType<typeof openExclusiveSqliteFence> | undefined;
  t.after(async () => { try { fence?.close(); } finally { await rm(directory, { recursive: true, force: true }); } });
  await mkdir(join(directory, 'endpoint.json'));
  const servers = () => process.getActiveResourcesInfo().filter(type => type === 'TCPServerWrap').length;
  const before = servers();
  fence = openExclusiveSqliteFence(join(directory, 'owner.sqlite'));
  await assert.rejects(listenLocalIpc(directory, socket => socket.destroy(), { preferredTransport: 'loopback-tcp', fence }));
  // libuv destroys the closed server resource after its close callback.
  for (let turn = 0; turn < 16 && servers() > before; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(servers(), before);
});
