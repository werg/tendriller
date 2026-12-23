// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import {
  MIN_CAS_SINGLE_FILE_BYTES,
  partitionWriteTreeEntries,
  buildVfsCasWriteFacts,
  readDriveListText,
  registerVfsCasAdapter,
  resolveVfsBlobUploader,
} from '../../contract/vfs-write-tree.mjs';
import { installNpmPackage } from '../../docs/tutorial/shared/helpers/pkg-registry.mjs';
import { fake } from './helpers/fake.mjs';

function fakePutBlob() {
  const store = new Map();
  const putBlob = async bytes => {
    const hash = createHash('sha256').update(bytes).digest('hex');
    store.set(hash, bytes);
    return { hash };
  };
  const putList = async text => (await putBlob(text)).hash;
  return { putBlob, putList, store };
}

function makeTar(files) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(100, name.length), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    chunks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

test('partitionWriteTreeEntries preserves guards, non-ASCII, root files, prefix overlaps, and last duplicate', () => {
  const entries = [
    { path: '/shared/a.txt', text: 'old' },
    { path: '/shared/a.txt', text: 'new' },
    { path: '/shared/guarded.txt', text: 'g', expectedVersion: 2 },
    { path: '/shared/café.txt', text: 'u' },
    { path: '/root-file.txt', text: 'r' },
    { path: '/shared/conflict', text: 'file' },
    { path: '/shared/conflict/child.txt', text: 'child' },
  ];
  const { treeEntries, inlineEntries } = partitionWriteTreeEntries(entries);
  assert.deepEqual(treeEntries.map(t => [t.path, t.entry.text]), [
    ['/shared/a.txt', 'new'],
    ['/shared/conflict', 'file'],
  ]);
  assert.deepEqual(inlineEntries.map(e => e.path), [
    '/shared/guarded.txt',
    '/shared/café.txt',
    '/root-file.txt',
    '/shared/conflict/child.txt',
  ]);
});

test('buildVfsCasWriteFacts plans disjoint fresh writeTree subtrees in 1 fact and spills flat overflow to CAS-ref writeFile', async () => {
  // 1. Multi-subdir tree (300 files across 5 fresh subdirs of 60 files each) -> 5 writeTree updates packed cleanly
  {
    const { putBlob, putList } = fakePutBlob();
    const entries = [];
    for (let d = 0; d < 5; d++) {
      for (let i = 0; i < 60; i++) {
        entries.push({ path: `/shared/pkg/sub${d}/f${i}.js`, text: `export const x = ${d * 100 + i};` });
      }
    }
    const { facts, inlineEntries } = await buildVfsCasWriteFacts(entries, {
      putBlob,
      putList,
      checkDirExists: async p => p === '/shared',
    });
    assert.equal(inlineEntries.length, 0);
    const allUpdates = facts.flatMap(f => f.updates);
    assert.equal(allUpdates.length, 5);
    assert.ok(allUpdates.every(u => u.command === 'writeTree'));
    assert.ok(facts.every(f => f.hashes.length <= 240));
  }

  // 2. Oversized flat directory (320 files in 1 fresh dir) -> 2 native-splice writeTree chunks (230 + 90) in one fact, each naming its list alone
  {
    const { putBlob, putList } = fakePutBlob();
    const entries = Array.from({ length: 320 }, (_, i) => ({
      path: `/shared/flat/f${String(i).padStart(4, '0')}.js`,
      text: `module.exports = ${i};`,
    }));
    const { facts, inlineEntries } = await buildVfsCasWriteFacts(entries, {
      putBlob,
      putList,
      checkDirExists: async p => p === '/shared',
    });
    assert.equal(inlineEntries.length, 0);
    const allUpdates = facts.flatMap(f => f.updates);
    assert.equal(allUpdates.length, 2);
    assert.ok(allUpdates.every(u => u.command === 'writeTree' && u.input.arguments.path === '/shared/flat'));
    assert.deepEqual(facts.map(f => [f.updates.length, f.hashes.length]), [[2, 2]]);
  }

  // 3. Existing directory -> NEVER emits writeTree (avoids O(N^2) prollyRange scan!)
  {
    const { putBlob, putList } = fakePutBlob();
    const entries = Array.from({ length: 20 }, (_, i) => ({
      path: `/shared/existing/f${i}.js`,
      text: `v2-${i}`,
    }));
    const { facts } = await buildVfsCasWriteFacts(entries, {
      putBlob,
      putList,
      checkDirExists: async () => true,
    });
    const allUpdates = facts.flatMap(f => f.updates);
    assert.equal(allUpdates.length, 20);
    assert.ok(allUpdates.every(u => u.command === 'writeFile' && typeof u.input.arguments.ref === 'string'));
  }

  // 4. Single large guarded file (>= 24 KiB) -> 1 CAS-ref writeFile preserving expectedVersion
  {
    const { putBlob, putList } = fakePutBlob();
    const bigText = 'a'.repeat(MIN_CAS_SINGLE_FILE_BYTES + 1024);
    const { facts, inlineEntries } = await buildVfsCasWriteFacts(
      [{ path: '/shared/page.mjs', text: bigText, expectedVersion: 7, concurrency: 'strict-cas' }],
      { putBlob, putList },
    );
    assert.equal(inlineEntries.length, 0);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].updates.length, 1);
    const args = facts[0].updates[0].input.arguments;
    assert.equal(args.path, '/shared/page.mjs');
    assert.ok('ref' in args);
    assert.equal(args.expectedVersion, 7);
    assert.equal(args.concurrency, 'strict-cas');
    assert.equal(args.size, bigText.length);
    assert.match(args.ref, /^cas:sha256-[0-9a-f]{64}$/u);
  }
});

test('resolveVfsBlobUploader treats { group } privacy as private and avoids public content.put on private proxies', async () => {
  const privateProxy = {
    genesis: { domains: [{ domain: 'app', privacy: { content: { group: 'g1' } } }] },
    content: { put: async () => ({ hash: '0'.repeat(64) }), get: async () => new Uint8Array() },
  };
  assert.equal(await resolveVfsBlobUploader(/** @type {typeof fake<Parameters<typeof resolveVfsBlobUploader>[0]>} */ (fake)((privateProxy)), { domain: 'app' }), null);

  const publicProxy = {
    genesis: { domains: [{ domain: 'app', privacy: { content: 'public' } }] },
    content: { put: async () => ({ hash: 'a'.repeat(64) }), get: async () => new Uint8Array() },
  };
  // Without the owner's extensions there is nobody to make a list: the writes go inline
  assert.equal(await resolveVfsBlobUploader(/** @type {typeof fake<Parameters<typeof resolveVfsBlobUploader>[0]>} */ (fake)((publicProxy)), { domain: 'app' }), null);
  const owned = { ...publicProxy, extensions: { call: async () => 'b'.repeat(64) } };
  const uploader = await resolveVfsBlobUploader(/** @type {typeof fake<Parameters<typeof resolveVfsBlobUploader>[0]>} */ (fake)((owned)), { domain: 'app' });
  assert.deepEqual(await uploader?.putBlob(new Uint8Array([1, 2, 3])), { hash: 'a'.repeat(64) });
  assert.equal(await uploader?.putList(new Uint8Array([1]), []), 'b'.repeat(64));
});

test('installNpmPackage verifies SRI SHA-512 integrity, rejects tampered tarballs, and extracts >180 KiB files', async () => {
  const bigBundle = '// lodash-like bundle\n' + 'x'.repeat(240 * 1024);
  const tgz = gzipSync(makeTar({
    'package/package.json': JSON.stringify({ name: 'biglib', version: '1.0.0', main: 'big.js' }),
    'package/big.js': bigBundle,
  }));
  const validIntegrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64');

  const written = [];
  const fakeOs = {
    file() { return { async readSnapshot() { return { text: null, expectedVersion: 0 }; } }; },
    async writeFiles(entries) { written.push(...entries); return { outcome: 'accepted' }; },
  };

  // Valid SRI passes and includes the 240 KiB file!
  const okRes = await installNpmPackage(/** @type {typeof fake<Parameters<typeof installNpmPackage>[0]>} */ (fake)(fakeOs), 'biglib', {
    targetDir: '/shared',
    fetchImpl: async url => {
      if (url.endsWith('/biglib/latest')) {
        return new Response(JSON.stringify({
          name: 'biglib', version: '1.0.0',
          dist: { tarball: 'https://registry.npmjs.org/biglib/-/biglib-1.0.0.tgz', integrity: validIntegrity },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(tgz, { status: 200 });
    },
  });
  assert.equal(okRes.version, '1.0.0');
  assert.ok(okRes.fileCount >= 2);
  const bigEntry = written.find(e => e.path === '/shared/node_modules/biglib/big.js');
  assert.ok(bigEntry, 'expected >180 KiB file to be extracted');
  assert.equal(bigEntry.text.length, bigBundle.length);

  // Tampered tarball bytes fail SRI check with ZERO writes!
  const tamperedWritten = [];
  const tamperedTgz = Buffer.from(tgz);
  tamperedTgz[tamperedTgz.length - 1] ^= 0xff;
  await assert.rejects(
    installNpmPackage(/** @type {typeof fake<Parameters<typeof installNpmPackage>[0]>} */ (fake)({
      file() { return { async readSnapshot() { return { text: null, expectedVersion: 0 }; } }; },
      async writeFiles(entries) { tamperedWritten.push(...entries); return { outcome: 'accepted' }; },
    }), 'biglib', {
      targetDir: '/shared',
      fetchImpl: async url => {
        if (url.endsWith('/biglib/latest')) {
          return new Response(JSON.stringify({
            name: 'biglib', version: '1.0.0',
            dist: { tarball: 'https://registry.npmjs.org/biglib/-/biglib-1.0.0.tgz', integrity: validIntegrity },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(tamperedTgz, { status: 200 });
      },
    }),
    /NPM_INTEGRITY_MISMATCH/u,
  );
  assert.equal(tamperedWritten.length, 0);
});

test('os.writeFiles commits 220 flat files, overwrites existing dir without fuel exhaustion, and honors guarded large writes', async () => {
  const {
    LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, notaryPolicy, createBuiltinRuntime, machineProvider,
  } = await import('@chronolog/peer-session/log-service');
  const { seedStandardModules } = await import('@chronolog/peer-session/kernel');
  const { createOsBridge } = await import('../../session/os-bridge.mjs');

  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 60_000, intervalMs: 50 }),
    domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs'] }],
  });
  const app = await LogApplicationSession.open({
    host, genesis, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
  });
  try {
    await app.sync();
    const imports = await seedStandardModules(app.cas);
    const bound = await app.session.bindTopic({ domain: 'app', topic: 'vfs', module: imports['chronolog/vfs'], imports });
    assert.equal(bound.ok, true);
    await app.sync();

    const os = createOsBridge(app, { domain: 'app', topic: 'os/dev', vfsTopic: 'vfs' });
    await os.writeFiles([{ path: '/shared/keep.txt', text: 'sibling-intact' }]);

    // 1. Write 220 flat files into fresh dir
    const flatEntries = Array.from({ length: 220 }, (_, i) => ({
      path: `/shared/many/f${i}.js`,
      text: `export const n = ${i};`,
    }));
    await os.writeFiles(flatEntries);
    assert.equal(await os.file('/shared/keep.txt').readText(), 'sibling-intact');
    assert.equal(await os.file('/shared/many/f0.js').readText(), 'export const n = 0;');
    assert.equal(await os.file('/shared/many/f219.js').readText(), 'export const n = 219;');

    // 2. Overwrite into existing 220-file dir (must use CAS-ref writeFile, zero vm:fuel_exhausted!)
    await os.writeFiles(flatEntries.slice(0, 120).map((e, i) => ({ path: e.path, text: `export const n = ${i + 1000};` })));
    assert.equal(await os.file('/shared/many/f0.js').readText(), 'export const n = 1000;');
    assert.equal(await os.file('/shared/many/f219.js').readText(), 'export const n = 219;');

    // 3. Large guarded file (>= 24 KiB) succeeds with expectedVersion: 0 and rejects stale expectedVersion
    const bigPayload = '// big file\n' + 'z'.repeat(32 * 1024);
    await os.writeFiles([{ path: '/shared/big.mjs', text: bigPayload, expectedVersion: 0, concurrency: 'strict-cas' }]);
    assert.equal(await os.file('/shared/big.mjs').readText(), bigPayload);
    await assert.rejects(
      os.writeFiles([{ path: '/shared/big.mjs', text: bigPayload + '!', expectedVersion: 99, concurrency: 'strict-cas' }]),
      /version_conflict/u,
    );
  } finally {
    await app.close();
  }
});

test('CAS-staged source files on a preview branch declare their blobs, as a log write does (maxFileBytes drive policy)', async () => {
  // runSandboxPageBuild stages a page's sources onto `session.branch()` with
  // `branch.submit({ content: fact.hashes, updates })`. The drive reads each file blob (its size,
  // under the Desktop's maxFileBytes policy) and the list blob, so a branch that dropped `content`
  // refused every staged write with content:undeclared (the Desktop deploy's in-log build).
  const {
    LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, notaryPolicy, createBuiltinRuntime, machineProvider,
  } = await import('@chronolog/peer-session/log-service');
  const { seedStandardModules, putBlobDag, readBlobDag, contentListNodes } = await import('@chronolog/peer-session/kernel');
  registerVfsCasAdapter({ putBlobDag, readBlobDag, contentListNodes });

  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 60_000, intervalMs: 50 }),
    domains: [{ domain: 'app', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs'] }],
  });
  const app = await LogApplicationSession.open({
    host, genesis, identity, store: new MemoryBytesStore(), syncIntervalMs: 0,
    builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
  });
  try {
    await app.sync();
    const imports = await seedStandardModules(app.cas);
    const bound = await app.session.bindTopic({
      domain: 'app', topic: 'vfs', module: imports['chronolog/vfs'], imports,
      config: { policy: { maxFileBytes: 256 * 1024 } },
    });
    assert.equal(bound.ok, true);
    await app.sync();

    const uploader = await resolveVfsBlobUploader(app, { domain: 'app' });
    assert.ok(uploader);
    const entries = Array.from({ length: 8 }, (_, i) => ({ path: `/mnt/src/f${i}.js`, text: `export const n = ${i};` }));
    const { facts, inlineEntries } = await buildVfsCasWriteFacts(entries, { ...uploader, vfsTopic: 'vfs' });
    assert.equal(inlineEntries.length, 0);
    assert.deepEqual(facts.map(f => f.updates.map(u => u.command)), [['writeTree']]);

    const branch = await app.branch({ domain: 'app' });
    try {
      // The nearest refusal: a list that does not link a file it names
      const { tree } = /** @type {{ tree: string }} */ (facts[0].updates[0].input.arguments);
      const text = await readDriveListText(app.cas, tree);
      const names = JSON.parse(new TextDecoder().decode(text)).files.map((/** @type {[string, string, number]} */ file) => file[1]);
      const short = await uploader.putList(text, names.slice(1));
      const bare = await branch.submit({ content: [short], updates: [{ topic: 'vfs', command: 'writeTree', input: { command: 'writeTree', arguments: { path: '/mnt/src', tree: `cas:sha256-${short}` } } }] });
      assert.equal(bare.accepted, false);
      assert.match(bare.outcomes[0].reason, /^vfs:invalid_tree/u);

      const staged = await branch.submit({ content: facts[0].hashes, updates: facts[0].updates });
      assert.equal(staged.accepted, true, JSON.stringify(staged.outcomes));
      const read = /** @type {import('../../session/os-bridge-types.mjs').VfsStat | null} */ (await branch.query('vfs', { query: 'stat', arguments: { path: '/mnt/src/f7.js' } }));
      assert.equal(read?.kind, 'file');
      // The parent log stays untouched until a publish
      assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/mnt/src/f7.js' } }).catch(() => null), null);
    } finally {
      await branch.close();
    }
  } finally {
    await app.close();
  }
});
