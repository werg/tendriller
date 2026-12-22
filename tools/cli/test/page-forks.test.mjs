import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { copyForkSource } from '../lib/page-forks.mjs';
import { parseArgs } from '../lib/args.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

test('fork flags are boolean', () => {
  const parsed = parseArgs(['page', 'fork', 'notes', 'experiment', '--clean', '--no-publish']);
  assert.deepEqual(parsed.args, ['fork', 'notes', 'experiment']);
  assert.deepEqual(parsed.flags, { clean: true, 'no-publish': true });
});

test('source copying excludes private stores/builds, retries exact files and refuses to overwrite edited code', async () => {
  const root = ownedTempDir('tendril-fork-source-');
  try {
    const source = join(root, 'pages', 'notes');
    await mkdir(join(source, 'dist'), { recursive: true });
    await mkdir(join(source, '.tendriller'), { recursive: true });
    await writeFile(join(source, 'agent.mjs'), 'export const source = true;');
    await writeFile(join(source, 'configuration.json'), 'private page URL');
    await writeFile(join(source, '.env'), 'TOKEN=secret');
    await writeFile(join(source, 'dist', 'old.js'), 'old build');
    await writeFile(join(source, '.tendriller', 'keys.json'), 'private key');
    const provenance = { parentLogId: 'a'.repeat(64), logId: 'b'.repeat(64), mode: 'closed' };
    await copyForkSource(fake({ root }), 'notes', 'experiment', provenance);
    await copyForkSource(fake({ root }), 'notes', 'experiment', provenance);
    assert.equal(await readFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'utf8'), 'export const source = true;');
    for (const name of ['configuration.json', '.env', 'dist/old.js', '.tendriller/keys.json'])
      await assert.rejects(readFile(join(root, 'pages', 'experiment', name)), { code: 'ENOENT' });
    await writeFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'edited fork');
    await assert.rejects(copyForkSource(fake({ root }), 'notes', 'experiment', provenance), { code: 'fork_source_changed' });
    assert.equal(await readFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'utf8'), 'edited fork');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source copying refuses symlinks instead of following them into another workspace or private file', async () => {
  const root = ownedTempDir('tendril-fork-link-');
  try {
    await mkdir(join(root, 'pages', 'notes'), { recursive: true });
    await writeFile(join(root, 'private.json'), 'secret');
    await symlink(join(root, 'private.json'), join(root, 'pages', 'notes', 'secrets.json'));
    await assert.rejects(copyForkSource(fake({ root }), 'notes', 'experiment', {}), { code: 'fork_source_symlink' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('parent CAS traversal counts unique reachable nodes before following more links', async () => {
  const { FORK_MAX_CAS_NODES, pullPublicCasFromParent } = await import('../../../session/log-forks.mjs');
  const root = 'b'.repeat(64);
  const hashes = Array.from({ length: FORK_MAX_CAS_NODES }, (_, i) => i.toString(16).padStart(64, '0'));
  const links = [...hashes.slice(1), hashes[1]];
  const app = { cas: {
    getTransferBody: async hash => ({ plainByteLength: 1, links: hash === root ? links : [] }),
    get: async hash => ({ links: hash === root ? links : [] }),
  } };
  const options = { parentLogId: 'a'.repeat(64), parentUrl: 'https://parent.example/', roots: [root, root],
    fetch: async () => assert.fail('cached nodes must not be fetched') };
  await pullPublicCasFromParent(fake(app), options);
  links.push(hashes[0]);
  await assert.rejects(pullPublicCasFromParent(fake(app), options), { code: 'PAGE_FORK_TOO_LARGE' });
});

test('parent CAS traversal enforces its combined cached and fetched byte budget before retaining an oversized response', async () => {
  const { encodeLogWire } = await import('@chronolog/peer-session/log-service');
  const { FORK_MAX_CAS_BYTES, pullPublicCasFromParent } = await import('../../../session/log-forks.mjs');
  const root = 'b'.repeat(64), remote = 'c'.repeat(64);
  let imports = 0;
  let remoteSize = 1;
  const app = { cas: {
    getTransferBody: async hash => hash === root ? { plainByteLength: FORK_MAX_CAS_BYTES - 1, links: [remote] } : null,
    get: async hash => ({ links: hash === root ? [remote] : [] }),
    putManyVerified: async nodes => { assert.equal(nodes.length, 1); ++imports; return nodes.length; },
  } };
  const options = { parentLogId: 'a'.repeat(64), parentUrl: 'https://parent.example/', roots: [root],
    async fetch(input, init) {
      const url = new URL(input);
      assert.equal(url.origin + url.pathname, 'https://parent.example/_tendril/log/getContent');
      assert.equal(init.method, 'GET');
      assert.equal(init.credentials, 'omit');
      assert.equal(url.searchParams.get('l'), 'a'.repeat(64));
      assert.equal(url.searchParams.get('h'), Buffer.from(remote, 'hex').toString('base64url'));
      return new Response(encodeLogWire({ result: { absent: [], nodes: [
        { hash: remote, encoded: new Uint8Array(remoteSize), partition: 'public' },
      ] } }));
    },
  };
  await pullPublicCasFromParent(fake(app), options);
  assert.equal(imports, 1);
  remoteSize = 2;
  await assert.rejects(pullPublicCasFromParent(fake(app), options), { code: 'PAGE_FORK_TOO_LARGE' });
  assert.equal(imports, 1);
});
