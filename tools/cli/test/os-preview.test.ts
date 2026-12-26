import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel';
import { installSandboxBuilder, installTendrillerSdkPackage } from '@tendriller/core/sandbox-build';
import { importWasmOsModule, resolveWasmArtifact } from '../lib/wasm-os-runtime.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { handleStdioMcpMessage, type McpPages } from '../lib/mcp-stdio.ts';

const { createOs, runOnOs } = await importWasmOsModule('os.mjs');

test('shell preview through stdio reviews and publishes only an exact, public, non-default tree', async (t) => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    creatorAccountId: 'builder',
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  });
  const app = await LogApplicationSession.open({
    host,
    identity,
    genesis,
    syncIntervalMs: 0,
    store: new MemoryBytesStore(),
    derive: { policy: { mode: 'execute' }, attest: false },
  });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  await app.session.bindTopic({
    domain: 'os',
    topic: 'vfs',
    module: imports['chronolog/vfs'],
    imports,
    config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 },
  });
  await app.sync();
  await createOs(app, { name: 'dev' });
  const builder = resolveWasmArtifact('tendril-build.wasm');
  await installSandboxBuilder(app, { topic: 'os/dev', wasmBytes: await readFile(builder) });
  await installTendrillerSdkPackage(app, { topic: 'os/dev' });
  const run = (cmd: string) => runOnOs(app, { name: 'dev', cmd, ephemeral: 'never', attest: false });
  const staged = await run("mkdir -p /mnt/app; echo 'document.title = 42' > /mnt/app/page.mjs; chronolog preview /mnt/app --branch review");
  assert.equal(staged.result?.exitCode, 0, JSON.stringify(staged.result ?? staged.code));
  assert.match(staged.result.stdout, /~review\//u);
  let privateLog: boolean | null = false;
  const calls: [string, unknown][] = [];
  const session = {
    extensions: {
      async call(name: string, args: readonly unknown[] = []) {
        if (name === 'source.meta') return { log: true, privateLog };
        if (name === 'branches.list') return { defaultBranch: 'stable', branches: [], routes: {} };
        if (name === 'privatePub.meta') return { privateLog, hasPublicShell: true, paranoid: false };
        if (name === 'privatePub.publish') {
          calls.push(['privateRelease', args[0]]);
          return { treeRoot: 'cas:sha256-' + 'c'.repeat(64), revision: 1 };
        }
        throw Error(name);
      },
    },
    query: (...args: Parameters<typeof app.query>) => app.query(...args),
    publishRelease: async (release: unknown) => { calls.push(['release', release]); },
  };
  const pages = {
    open: async () => ({ session }),
    buildContext: async () => ({
      page: { pageUrl: 'https://page.example/' },
      host: {
        request: async (path: string, options?: { body?: unknown }) => {
          const body = options?.body as { have?: unknown[] } | undefined;
          calls.push([path, body]);
          return { missing: body?.have ?? [] };
        },
      },
    }),
  };
  const call = async (args: Record<string, unknown>) => {
    const res = await handleStdioMcpMessage(fake<McpPages>(pages), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'page_os_preview', arguments: { page: 'demo', branch: 'review', ...args } },
    });
    assert.ok(res && 'result' in res, `expected MCP result, got ${JSON.stringify(res)}`);
    return (res.result as { structuredContent: Record<string, unknown> }).structuredContent;
  };
  const review = await call({}) as { published: boolean; files: { path: string }[]; assets?: unknown; treeRoot: string };
  assert.equal(review.published, false, JSON.stringify(review));
  assert.ok(review.files.some((f: { path: string }) => f.path === 'index.html'));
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
  const privCalls = calls.splice(0);
  assert.equal(privCalls.length, 1);
  assert.equal(privCalls[0][0], 'privateRelease');
  assert.equal((privCalls[0][1] as { branch?: string }).branch, 'review');
  privateLog = false;
  assert.equal(calls.length, 0);
  const published = await call({ treeRoot: review.treeRoot });
  assert.equal(published.url, 'https://page.example/~review/');
  const pubCalls = calls.splice(0);
  assert.deepEqual(pubCalls.map(([name]) => name), ['/log/assets', '/log/assets', 'release']);
  assert.equal((pubCalls.at(-1)?.[1] as { treeRoot?: string } | undefined)?.treeRoot, review.treeRoot);
  assert.equal((pubCalls.at(-1)?.[1] as { branch?: string } | undefined)?.branch, 'review');
  await run('echo changed > /mnt/.chronolog/preview-output/review/index.html');
  assert.match(String((await call({ treeRoot: review.treeRoot })).message), /PREVIEW_FILE_CHANGED/);
  assert.deepEqual(calls, []);
});
