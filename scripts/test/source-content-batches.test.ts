// A source commit's trees and files reach the host in a few content requests, not one each
// (session/log-source.ts `source.put`): a page's 113-file source took 115 requests, which the host
// takes one after another (25 s of a Desktop deploy). What the host does not take at once waits on
// the device and goes out with its next sync.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import type { LogOwnerPort } from '@chronolog/peer-session/log-service';
import { connectPageOwner } from '../../session/native.ts';
import { sourceExtensions } from '../../session/log-source.ts';
import { PAGE_SOURCE_TOPIC } from '../../session/log-page.ts';
import { createSourceRepo, readSourceTreeText } from '../../contract/source.ts';

/** A public page whose host counts its content requests; `offline` refuses them. */
async function publicPage(t: TestContext) {
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const counts = { putContent: 0, refused: 0 }, state = { offline: false };
  const host = new Proxy(service, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key !== 'putContent') return typeof value === 'function' ? value.bind(target) : value;
      return async (...args: unknown[]) => {
        if (state.offline) { counts.refused += 1; throw new Error('fetch failed'); }
        counts.putContent += 1;
        return (value as (...innerArgs: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  const owner = createLogIdentity();
  const genesis = await createLog(service, { creator: owner, domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes', PAGE_SOURCE_TOPIC] }] });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = new MessageChannel();
  // Chronolog's port type and the DOM's differ only in the listener's event type
  const asPort = (port: object): LogOwnerPort => port as LogOwnerPort;
  const stop = serveLogApplication(app, asPort(port1), { access: 'admin', extensions: sourceExtensions(app) });
  const session = await connectPageOwner(asPort(port2), { applicationId: 'source-batches' });
  t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  return { app, session, service, genesis, owner, counts, state };
}

const template = (): Record<string, string> => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 113; i++) files[`${['', 'apps/', 'apps/games/', 'shared/', 'shared/ui/'][i % 5]}file-${i}.mjs`] = `export const n = ${i};\n${'x'.repeat(i * 97)}\n`;
  return files;
};

test('a 113-file commit puts its trees and files on the host in a few content requests, readable from another device', { timeout: 120_000 }, async t => {
  const { session, service, genesis, owner, counts } = await publicPage(t);
  const repo = createSourceRepo(session);
  await repo.init();
  const before = counts.putContent;
  const committed = await repo.commit({ files: template(), message: 'Initial page source' });
  assert.equal(committed.outcome, 'updated', JSON.stringify(committed));
  const requests = counts.putContent - before;
  assert.ok(requests <= 8, `a 113-file commit took ${requests} content requests, not a few: one per object again?`);

  // Another device reads the tree and its files from the host alone
  const reader = await LogApplicationSession.open({ genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => reader.close());
  await reader.sync();
  assert.ok(committed.treeHash);
  const tree = JSON.parse(new TextDecoder().decode(await readSourceTreeText(reader, committed.treeHash))) as {
    files: number;
    entries: [string, unknown, unknown, string][];
  };
  assert.equal(tree.files, 113);
  const entry = tree.entries.find(([name]) => name === 'file-0.mjs');
  assert.ok(entry);
  const fileBytes = await reader.content.get(entry[3]);
  assert.ok(fileBytes);
  assert.match(new TextDecoder().decode(fileBytes), /^export const n = 0;/u);
});

test('a commit made while the host takes no content is kept on the device and sent on the next sync', { timeout: 120_000 }, async t => {
  const { app, session, counts, state } = await publicPage(t);
  const repo = createSourceRepo(session);
  await repo.init();
  state.offline = true;
  const committed = await repo.commit({ files: { 'a.txt': 'offline a\n', 'dir/b.txt': 'offline b\n' }, message: 'offline' });
  assert.equal(committed.outcome, 'updated', JSON.stringify(committed));
  assert.ok(counts.refused > 0, 'the host was asked');
  assert.ok(app.content.unpublished > 0, 'what the host did not take waits on the device');
  state.offline = false;
  await app.sync();
  assert.equal(app.content.unpublished, 0, 'and goes out with the next sync');
});

test('a raw log session finds its earlier source request, whose author is its key in hex', { timeout: 120_000 }, async t => {
  const { app, session } = await publicPage(t);
  await createSourceRepo(session).init();
  const committed = await createSourceRepo(session).commit({ files: { 'a.txt': 'a\n' }, message: 'first', operationId: 'raw-request-1' });
  assert.equal(committed.outcome, 'updated', JSON.stringify(committed));
  assert.equal(typeof app.identity.publicKey, 'object', 'the raw session keeps its key as bytes');
  const { methods } = sourceExtensions(app);
  const call = async (name: string, args: readonly unknown[] = []): Promise<unknown> =>
    Reflect.apply(Reflect.get(methods, name) as (...callArgs: unknown[]) => unknown, methods, args);
  const raw = createSourceRepo(Object.assign(app, { extensions: { call } }));
  const found = await raw.request('raw-request-1');
  assert.equal(found?.outcome, 'updated', JSON.stringify(found));
});
