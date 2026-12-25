import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { installSandboxBuilder, installTendrillerSdkPackage } from '@tendriller/core/sandbox-build';
import { importWasmOsModule, resolveWasmArtifact } from '../lib/wasm-os-runtime.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
const { createOs, runOnOs } = await importWasmOsModule('os.mjs');
import { handleStdioMcpMessage } from '../lib/mcp-stdio.mjs';

test('shell preview through stdio reviews and publishes only an exact, public, non-default tree', async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, creatorAccountId: 'builder', domains: [
    { domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/dev'] },
  ] });
  const app = await LogApplicationSession.open({ host, identity, genesis, syncIntervalMs: 0,
    store: new MemoryBytesStore(), derive: { policy: { mode: 'execute' }, attest: false } });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 } });
  await app.sync();
  await createOs(app, { name: 'dev' });
  const builder = resolveWasmArtifact('tendril-build.wasm');
  await installSandboxBuilder(app, { topic: 'os/dev', wasmBytes: await readFile(builder) });
  await installTendrillerSdkPackage(app, { topic: 'os/dev' });
  const run = cmd => runOnOs(app, { name: 'dev', cmd, ephemeral: 'never', attest: false });
  const staged = await run("mkdir -p /mnt/app; echo 'document.title = 42' > /mnt/app/page.mjs; chronolog preview /mnt/app --branch review");
  assert.equal(staged.result?.exitCode, 0, JSON.stringify(staged.result ?? staged.code));
  assert.match(staged.result.stdout, /~review\//u);
  let privateLog = false;
  const calls = [];
  const session = {
    extensions: { async call(name, /** @type {readonly unknown[]} */ args = []) {
      if (name === 'source.meta') return { log: true, privateLog };
      if (name === 'branches.list') return { defaultBranch: 'stable', branches: [], routes: {} };
      if (name === 'privatePub.meta') return { privateLog, hasPublicShell: true, paranoid: false };
      if (name === 'privatePub.publish') {
        calls.push(['privateRelease', args[0]]);
        return { treeRoot: 'cas:sha256-' + 'c'.repeat(64), revision: 1 };
      }
      throw Error(name);
    } },
    query: (/** @type {Parameters<typeof app.query>} */ ...args) => app.query(...args),
    publishRelease: async release => { calls.push(['release', release]); },
  };
  const pages = {
    open: async () => ({ session }),
    buildContext: async () => ({
      page: { pageUrl: 'https://page.example/' },
      host: { request: async (path, /** @type {{ body?: { have?: unknown[] } }} */ { body } = {}) => { calls.push([path, body]); return { missing: body.have ?? [] }; } },
    }),
  };
  const call = async args => (await handleStdioMcpMessage(fake(pages), {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'page_os_preview', arguments: { page: 'demo', branch: 'review', ...args } },
  })).result.structuredContent;
  const review = await call({});
  assert.equal(review.published, false, JSON.stringify(review));
  assert.ok(review.files.some(f => f.path === 'index.html'));
  assert.ok(!review.assets);
  assert.equal((await call({ branch: 'stable' })).code, 'preview_branch_required');
  assert.equal((await call({ treeRoot: 'cas:sha256-' + 'a'.repeat(64) })).code, 'preview_tree_mismatch');
  privateLog = null;
  assert.equal((await call({ treeRoot: review.treeRoot })).code, 'private_source');
  // Private encrypted pages can also publish staged OS previews into encrypted branches!
  privateLog = true;
  const privPublished = await call({ treeRoot: review.treeRoot });
  assert.equal(privPublished.published, true, JSON.stringify(privPublished));
  assert.equal(privPublished.encrypted, true);
  assert.equal(privPublished.url, 'https://page.example/#~review');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'privateRelease');
  assert.equal(calls[0][1].branch, 'review');
  calls.length = 0;
  privateLog = false;
  assert.deepEqual(calls, []);
  const published = await call({ treeRoot: review.treeRoot });
  assert.equal(published.url, 'https://page.example/~review/');
  assert.deepEqual(calls.map(([name]) => name), ['/log/assets', '/log/assets', 'release']);
  assert.equal(calls.at(-1)[1].treeRoot, review.treeRoot);
  assert.equal(calls.at(-1)[1].branch, 'review');
  calls.length = 0;
  await run('echo changed > /mnt/.chronolog/preview-output/review/index.html');
  assert.match((await call({ treeRoot: review.treeRoot })).message, /PREVIEW_FILE_CHANGED/);
  assert.deepEqual(calls, []);
});
