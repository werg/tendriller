// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, MemoryBytesStore, serveLogApplication } from '@chronolog/peer-session/log-service';
import type { LogOwnerPort } from '@chronolog/peer-session/log-service';
import { createSourceRepo } from '../../contract/source.ts';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import { connectPageOwner } from '../../session/native.ts';

/** A worker port, which the log owner protocol takes. */
type OwnerPort = MessagePort & LogOwnerPort;

test('a ref moves to a stored commit without loaders; a commit the repository lacks needs them', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['source'] }] });
  const app = await LogApplicationSession.open({ genesis, identity, host, store: new MemoryBytesStore(), builtins: createBuiltinRuntime(), syncIntervalMs: 0 });
  const { port1, port2 } = new MessageChannel() as unknown as { port1: OwnerPort; port2: OwnerPort };
  const stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app) });
  t.after(async () => { stop(); port1.close(); port2.close(); await app.close(); });
  await app.sync();

  const repo = createSourceRepo(await connectPageOwner(port2, { applicationId: 'source-app' }));
  const { commitSha } = await repo.commit({ files: { 'a.txt': 'one\n' }, message: 'One' });
  assert.equal((await repo.importGit({ ref: 'refs/proposals/main', newSha: commitSha, cas: true })).outcome, 'updated');
  assert.equal(await repo.resolve('refs/proposals/main'), commitSha);

  const raw = Buffer.from(`tree ${'1'.repeat(40)}\nauthor A <a@example.com> 1 +0000\ncommitter A <a@example.com> 1 +0000\n\nNew\n`);
  await assert.rejects(repo.importGit({ ref: 'refs/heads/new', commits: [{ raw }] }), { code: 'source_object_unavailable' });
});
