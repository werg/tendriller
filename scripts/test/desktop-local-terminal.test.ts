// A local terminal of the Desktop runs its commands on the visitor's private workspace, in their
// Worker: nothing of one reaches the shared VM, whoever else may only read it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createOs } from '@chronolog/wasm-os';
import { localProcessBranch, localSandboxExtensions, type SandboxClient } from '../../docs/tutorial/shared/helpers/local-sandbox.ts';
import { createOsBridge } from '../../session/os-bridge.ts';

test('a command of a local terminal runs in the private workspace, and what it writes stays there', { timeout: 120_000 }, async t => {
  const hostIdentity = createLogIdentity(), identity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, { creator: identity, creatorAccountId: 'ada', finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }) });
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, derive: { policy: { mode: 'execute' } } });
  t.after(() => app.close());
  await app.sync();
  await createOs(app, { name: 'desktop', drive: 'vfs' });

  const ext = localSandboxExtensions({ app });
  t.after(() => ext.close());
  const client: SandboxClient = { extensions: {
    call: async (name, args = []) => structuredClone(await (ext.methods[name as keyof typeof ext.methods] as (...a: readonly unknown[]) => Promise<unknown>)(...args)),
  } };
  const branch = localProcessBranch(client), os = createOsBridge(app, { topic: 'os/desktop' });
  const onBranch = { branch: branch as unknown as NonNullable<NonNullable<Parameters<typeof os.run>[1]>['branch']> };

  await os.writeFiles([{ path: '/shared/seed.txt', text: 'seed', mediaType: 'text/plain' }]);
  const said = await os.run('echo back-$((40 + 2))', onBranch);
  assert.deepEqual([said.stdout, said.exitCode], ['back-42\n', 0]);
  const wrote = await os.run('echo mine > /mnt/shared/note.txt && cat /mnt/shared/note.txt', onBranch);
  assert.deepEqual([wrote.stdout, wrote.exitCode], ['mine\n', 0], JSON.stringify([wrote.stderr, wrote.reason, wrote.accepted]));
  assert.equal((await os.run('cat /mnt/shared/note.txt', onBranch)).stdout, 'mine\n', 'the workspace keeps it');
  const shared = await os.run('ls /mnt/shared');
  assert.ok(!shared.stdout.includes('note.txt'), shared.stdout);
});
