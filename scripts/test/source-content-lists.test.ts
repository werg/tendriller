// A source directory and a drive's file list are content lists: a node in clear that links their text
// and everything it names (Chronolog docs/WASI_PROCESSES.md, "Content lists"). What one device
// pushes, another reads byte for byte from the service alone; what the service lacks is an error
// that names it, never an empty folder.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import {
  LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import type { LogOwnerPort } from '@chronolog/peer-session/log-service';
import { contentListNodes, putBlobDag, readBlobDag, seedStandardModules } from '@chronolog/peer-session/kernel';
import { admissionExtensions } from '../../session/log-admission.ts';
import { connectPageOwner } from '../../session/native.ts';
import { sourceExtensions } from '../../session/log-source.ts';
import { PAGE_SOURCE_TOPIC } from '../../session/log-page.ts';
import { createSourceRepo } from '../../contract/source.ts';
import { buildVfsCasWriteFacts, readDriveFileList, registerVfsCasAdapter, resolveVfsBlobUploader } from '../../contract/vfs-write-tree.ts';
import type { Thrown } from './helpers/present.ts';

registerVfsCasAdapter({ putBlobDag, readBlobDag, contentListNodes });

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
/** 90 files in one folder (more than one group of links), a nested one and a file with the same bytes as another. */
const tree = (): Record<string, string> => Object.fromEntries([
  ...Array.from({ length: 90 }, (_, i) => [`many/f${i}.txt`, `file ${i}\n`]),
  ['src/deep/a.mjs', 'export const a = 1;\n'],
  ['src/copy.txt', 'file 0\n'],
  ['readme.md', '# readme\n'],
]);

/** A page whose host serves what `withheld` does not name; `device()` opens another of the owner's devices. */
async function page(t: TestContext, { privateLog = false }: { privateLog?: boolean } = {}) {
  const service = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const withheld = new Set<string>();
  const host = new Proxy(service, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== 'function') return value;
      if (key !== 'getContent') return value.bind(target);
      return async (log: string, hashes: readonly string[], ...rest: unknown[]) => {
        const answer = await (value as (...args: unknown[]) => Promise<{ nodes: { hash: string }[] }>).call(target, log, hashes, ...rest);
        return { ...answer, nodes: answer.nodes.filter(node => !withheld.has(node.hash)) };
      };
    },
  });
  const owner = createLogIdentity();
  const content = privateLog ? { group: Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('') } : 'public';
  const genesis = await createLog(service, { creator: owner, domains: [{ domain: 'app', privacy: { content }, isDefaultDomain: true, topics: ['vfs', PAGE_SOURCE_TOPIC] }] });
  const device = async (identity = owner) => {
    const app = await LogApplicationSession.open({
      genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    });
    await app.sync();
    const { port1, port2 } = new MessageChannel();
    const asPort = (port: object): LogOwnerPort => port as LogOwnerPort;
    const stop = serveLogApplication(app, asPort(port1), { access: 'admin', extensions: sourceExtensions(app) });
    const session = await connectPageOwner(asPort(port2), { applicationId: 'content-lists' });
    t.after(async () => { session.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
    return { app, session, repo: createSourceRepo(session) };
  };
  return { device, withheld };
}

const bytesOf = async (repo: ReturnType<typeof createSourceRepo>, ref: string): Promise<Record<string, string>> =>
  Object.fromEntries([...(await repo.readAllFiles(ref)).files].map(([path, file]) => [path, text(file.bytes)]));

for (const privateLog of [false, true]) {
  test(`a ${privateLog ? 'private' : 'public'} page's push, pull and branch come back byte for byte on another device`, { timeout: 180_000 }, async t => {
    const { device } = await page(t, { privateLog });
    const writer = await device();
    const pushed = await writer.repo.commit({ files: tree(), message: 'first' });
    assert.equal(pushed.outcome, 'updated', JSON.stringify(pushed));
    const branched = await writer.repo.commit({ ref: 'feature', expectedOldSha: null, files: { ...tree(), 'many/f7.txt': 'changed\n', 'new/b.txt': 'b\n' }, message: 'branch' });
    assert.equal(branched.outcome, 'updated', JSON.stringify(branched));
    await writer.app.sync();

    // A private page's key reaches a second writer through an invite; a public page takes the owner's other device
    const invite = privateLog ? await admissionExtensions(writer.app).methods['admission.invite']({ role: 'writer', binding: { kind: 'open' } }) : null;
    const reader = await device(invite ? createLogIdentity() : undefined);
    if (invite) {
      const joined = await admissionExtensions(reader.app).methods['admission.redeem'](invite.fragment);
      assert.equal(joined.waitingForKeys, false);
      await reader.app.sync();
    }
    assert.deepEqual(await bytesOf(reader.repo, 'main'), tree());
    assert.deepEqual(await bytesOf(reader.repo, 'feature'), { ...tree(), 'many/f7.txt': 'changed\n', 'new/b.txt': 'b\n' });
    // The reader changes one file without having the others, and the writer pulls it
    const next = await reader.repo.commit({ patch: { 'many/f8.txt': 'again\n' }, message: 'from the reader' });
    assert.equal(next.outcome, 'updated', JSON.stringify(next));
    await reader.app.sync();
    await writer.app.sync();
    assert.deepEqual(await bytesOf(writer.repo, 'main'), { ...tree(), 'many/f8.txt': 'again\n' });
  });
}

test('a file or folder the service lacks is an error that names it, not an empty folder', { timeout: 180_000 }, async t => {
  const { device, withheld } = await page(t);
  const writer = await device();
  await writer.repo.commit({ files: { 'docs/gone.txt': 'gone\n', 'kept.txt': 'kept\n' }, message: 'first' });
  await writer.app.sync();
  const { files } = await writer.repo.tree();
  const commit = await writer.repo.getCommit();

  withheld.add((await writer.app.content.put(new TextEncoder().encode('gone\n'), { visibility: 'public' }) as { hash: string }).hash);
  const reader = await device();
  await assert.rejects(reader.repo.readAllFiles(), (error: Thrown) => error.code === 'source_object_unavailable' && error.message.includes('docs/gone.txt'));
  assert.equal(files.length, 2);

  withheld.clear();
  assert.ok(commit);
  withheld.add(commit.treeRef.slice('cas:sha256-'.length));
  const second = await device();
  await assert.rejects(second.repo.tree(), { code: 'source_object_unavailable', message: /The top folder is not available/u });
});

test('a file named __proto__ is refused by a push, not dropped, and listed by name in a drive write', { timeout: 180_000 }, async t => {
  const { device } = await page(t);
  const writer = await device();
  await assert.rejects(writer.repo.commit({ files: { 'a.txt': 'a\n', ['__proto__']: 'x\n' }, message: 'm' }), { code: 'source_path_invalid' });

  const entries = Array.from({ length: 8 }, (_, i) => ({ path: `/mnt/d/${i === 0 ? '__proto__' : `f${i}`}`, text: `n${i}` }));
  const { app } = writer;
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({ domain: 'app', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true);
  await app.sync();
  const uploader = await resolveVfsBlobUploader(app, { domain: 'app' });
  const { facts } = await buildVfsCasWriteFacts(entries, { ...uploader, vfsTopic: 'vfs' });
  for (const fact of facts) {
    const written = await app.submit({ content: fact.hashes, updates: fact.updates });
    assert.equal((await written.materialized()).outcome, 'accepted');
  }
  await app.sync();

  const reader = await device();
  const stat = await reader.app.query('vfs', { query: 'stat', arguments: { path: '/mnt/d/__proto__' } }) as { size: number };
  assert.equal(stat.size, 2);
  const listed = await readDriveFileList((facts[0].updates[0].input.arguments as { tree: string }).tree, reader.session);
  assert.deepEqual(listed?.map(file => file.path).sort(), ['d/__proto__', 'd/f1', 'd/f2', 'd/f3', 'd/f4', 'd/f5', 'd/f6', 'd/f7']);
});
