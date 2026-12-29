import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createLog,
  createLogIdentity,
  LogApplicationSession,
  LogService,
} from '@chronolog/peer-session';
import { MemoryBytesStore, parseCasRef, seedStandardModules } from '@chronolog/peer-session/kernel';
import { importWasmOsModule, resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import {
  buildPageOnSandbox,
  inspectPageAst,
  installSandboxBuilder,
  installTendrillerSdkPackage,
  SANDBOX_BUILD_PROTOCOL,
} from '../../session/sandbox-build.ts';
import { handleStdioMcpMessage } from '../../tools/cli/lib/mcp-stdio.ts';
import type { AttachedSession } from '../../tools/cli/lib/agent.ts';
import { buildPageFiles } from '../../contract/page-build.ts';
import { fake } from './helpers/fake.ts';

const { createOs } = await importWasmOsModule('os.mjs') as {
  createOs(app: LogApplicationSession, options: { name: string; drive: string }): Promise<unknown>;
};

const BUILDER_WASM_PATH = resolveWasmArtifact('tendril-build.wasm');

interface McpBuildResult {
  ok: boolean;
  protocol?: string;
  treeRoot?: string;
  ast?: { symbols: { name: string; exported: boolean }[] };
}

test('on-sandbox Tendriller page build (Oxc Wasm + CAS importmap + reducer lint + AST + MCP page_build)', async () => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const alice = createLogIdentity();
  const genesis = await createLog(host, {
    creator: alice,
    creatorAccountId: 'alice',
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: alice,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' } },
  });

  try {
    await app.sync();
    const std = await seedStandardModules(app.cas);
    assert.equal((await app.session.bindTopic({
      topic: 'vfs',
      module: std['chronolog/vfs'],
      imports: std,
      config: { takesFrom: ['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*'], clockBehindMs: 86_400_000 },
    })).ok, true);
    await app.sync();
    await createOs(app, { name: 'commons', drive: 'vfs' });

    // 1. Install `/pkg/tendril-build` + `/pkg/tendriller-sdk` (`importmap.json`) as unified chronolog-pkg/v1
    const builderBytes = new Uint8Array(readFileSync(BUILDER_WASM_PATH));
    const b1 = await installSandboxBuilder(app, { topic: 'os/commons', wasmBytes: builderBytes });
    assert.equal(b1.installed, true);
    const b2 = await installSandboxBuilder(app, { topic: 'os/commons' });
    assert.equal(b2.alreadyPresent, true);

    const sdk = await installTendrillerSdkPackage(app, {
      topic: 'os/commons',
      baseUrl: '/_runtime/v0.3',
    });
    assert.equal(sdk.installed, true);
    assert.ok(sdk.importmap.imports['@tendriller/core/browser-owner'].startsWith('/_runtime/v0.3/'));

    const pageFiles: Record<string, string> = {
      'tendril.json': JSON.stringify({
        format: 'tendriller-page/v1',
        name: 'sandbox-demo',
        entry: 'page.tsx',
        html: 'index.html',
      }),
      'index.html': '<!doctype html><html><head><title>{{title}}</title></head><body><div id="root"></div><script type="module" src="./page.mjs"></script></body></html>',
      'helper.ts': 'export function formatGreeting(who: string): string { return `Hi, ${who}!`; }\n',
      'page.tsx': [
        "import { openBrowserOwner } from '@tendriller/core/browser-owner';",
        "import { formatGreeting } from './helper.ts';",
        'export async function boot(who: string): Promise<string> {',
        '  const label: string = formatGreeting(who);',
        '  return typeof openBrowserOwner === "function" ? label : "";',
        '}',
      ].join('\n'),
      'domain.mjs': [
        "import { open } from 'chronolog:sqlite';",
        'export const definition = { id: "sandbox-demo" };',
        'export function reduce(state, op) {',
        '  const db = open(state?.db ?? null);',
        '  return { ok: true, state: { count: (state?.count ?? 0) + 1, last: op?.type ?? null, db } };',
        '}',
      ].join('\n'),
    };

    // 2. Preview build (isolated branch: shared VFS stays untouched, returns canonical chronolog-tree/v1 treeRoot!)
    const built = await buildPageOnSandbox(app, {
      topic: 'os/commons',
      pageDir: '/mnt/demo',
      outDir: '/mnt/demo-dist',
      preview: true,
      minify: true,
      sourceFiles: pageFiles,
    });
    assert.equal(built.ok, true, JSON.stringify(built));
    assert.equal(built.protocol, SANDBOX_BUILD_PROTOCOL);
    assert.equal(built.preview, true);
    assert.equal(built.lint?.ok, true);
    assert.deepEqual(built.lint?.builtins, ['chronolog:sqlite']);
    assert.ok(built.treeRoot?.startsWith('cas:sha256-'));
    // The host builds from the files alone, with no OS (`contract/page-build.ts`): it is the same page
    const alone = await buildPageFiles(new WebAssembly.Module(builderBytes), new Map(Object.entries(pageFiles).map(([path, text]) => [path, new TextEncoder().encode(text)])), { importmap: sdk.importmap });
    assert.deepEqual(alone.problems, []);
    assert.equal(alone.built?.treeRoot, built.treeRoot);
    const unknown = await buildPageOnSandbox(app, {
      topic: 'os/commons',
      pageDir: '/mnt/demo',
      outDir: '/mnt/demo-dist',
      preview: true,
      minify: true,
      sourceFiles: {
        ...pageFiles,
        'helper.ts': "import { mountDevices, syncState } from '@tendriller/kit';\nexport const formatGreeting = (who: string): string => `${mountDevices}${syncState}${who}`;\n",
      },
    }) as { ok: boolean; stderr?: string };
    assert.equal(unknown.ok, false);
    assert.match(String(unknown.stderr ?? ''), /helper\.mjs imports mountDevices from '@tendriller\/kit'/u);

    const names = (built.files ?? []).map(f => f.path).sort();
    assert.deepEqual(names, ['domain.mjs', 'helper.mjs', 'index.html', 'page.mjs', 'tendriller-boot.json', 'worker.mjs']);
    // Shared VFS was NOT mutated by preview build!
    assert.equal(await app.query('vfs', { query: 'stat', arguments: { path: '/demo-dist/index.html' } }), null);

    // Tree root and blobs are stored in CAS
    const treeHash = parseCasRef(built.treeRoot!);
    assert.ok(treeHash);
    const treeObj = await app.cas.get(treeHash);
    assert.ok(treeObj, 'treeRoot must be stored in app.cas');

    const indexFile = built.files?.find(f => f.path === 'index.html');
    assert.ok(indexFile);
    const htmlAsset = built.assets?.find(a => a.hash === indexFile.hash);
    assert.ok(htmlAsset);
    const htmlText = Buffer.from(htmlAsset.bytes, 'base64').toString('utf8');
    assert.ok(htmlText.includes('<script type="importmap">'));
    assert.ok(htmlText.includes('/_runtime/v0.3/core-browser-owner.mjs'));

    const pageFile = built.files?.find(f => f.path === 'page.mjs');
    assert.ok(pageFile);
    const pageAsset = built.assets?.find(a => a.hash === pageFile.hash);
    assert.ok(pageAsset);
    const pageText = Buffer.from(pageAsset.bytes, 'base64').toString('utf8');
    assert.ok(pageText.includes('./helper.mjs'));
    assert.ok(!pageText.includes(': string'));

    // 3. Determinism lint catches forbidden Math.random() in domain.mjs before building
    const badLint = await buildPageOnSandbox(app, {
      topic: 'os/commons',
      pageDir: '/mnt/bad',
      outDir: '/mnt/bad-dist',
      preview: true,
      sourceFiles: {
        ...pageFiles,
        'domain.mjs': 'export function reduce(s) { return { ok: true, state: Math.random() }; }\n',
      },
    });
    assert.equal(badLint.ok, false);
    assert.equal(badLint.stage, 'lint');
    assert.equal(badLint.lint?.ok, false);
    assert.ok(badLint.lint?.diagnostics?.some(d => /Math\.random/.test(JSON.stringify(d))));

    // 4. Commit source to VFS and test AST inspection + real MCP JSON-RPC `page_build`!
    const committed = await buildPageOnSandbox(app, {
      topic: 'os/commons',
      pageDir: '/mnt/app',
      outDir: '/mnt/app-dist',
      preview: false,
      sourceFiles: pageFiles,
    });
    assert.equal(committed.ok, true);
    assert.equal(committed.treeRoot, built.treeRoot, 'same inputs must derive byte-identical chronolog-tree/v1 treeRoot');

    const inspected = await inspectPageAst(app, { topic: 'os/commons', path: '/mnt/app/page.tsx' });
    const ast = inspected as Omit<typeof inspected, 'ast'> & {
      ast: { symbols: { name: string; exported: boolean }[]; imports: ({ source: string } | string)[] };
    };
    assert.equal(ast.ok, true);
    assert.ok(ast.ast.symbols.some(s => s.name === 'boot' && s.exported === true));
    assert.ok(ast.ast.imports.some(i => (typeof i === 'string' ? i === './helper.ts' : i.source === './helper.ts')));

    // 5. Real MCP JSON-RPC 2.0 `tools/list` + `page_build` (both build and astPath modes!)
    // A deliberately partial page workspace
    const fakePages = fake<Parameters<typeof handleStdioMcpMessage>[0]>({
      list: async () => [{ slug: 'commons', id: 'pg_commons' }],
      // The local session answers history at once, the attached one by promise: `await` takes either
      open: async () => ({ session: app as unknown as AttachedSession, detach: async () => {} }),
    });
    const listed = await handleStdioMcpMessage(fakePages, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.ok(listed && 'result' in listed);
    const listedTools = (listed.result as { tools: { name: string }[] }).tools;
    assert.ok(listedTools.some(t => t.name === 'page_build'), 'MCP tools/list must advertise page_build');

    const mcpBuild = await handleStdioMcpMessage(fakePages, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'page_build',
        arguments: { page: 'commons', pageDir: '/mnt/app', outDir: '/mnt/mcp-dist', preview: true },
      },
    });
    assert.ok(mcpBuild && 'result' in mcpBuild);
    const mcpBuildResult = mcpBuild.result as { isError?: boolean; structuredContent: McpBuildResult };
    assert.equal(mcpBuildResult.isError, undefined, JSON.stringify(mcpBuild));
    assert.equal(mcpBuildResult.structuredContent.ok, true);
    assert.equal(mcpBuildResult.structuredContent.protocol, SANDBOX_BUILD_PROTOCOL);
    assert.equal(mcpBuildResult.structuredContent.treeRoot, built.treeRoot);

    const mcpAst = await handleStdioMcpMessage(fakePages, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'page_build',
        arguments: { page: 'commons', astPath: '/mnt/app/helper.ts' },
      },
    });
    assert.ok(mcpAst && 'result' in mcpAst);
    const mcpAstResult = mcpAst.result as { isError?: boolean; structuredContent: McpBuildResult };
    assert.equal(mcpAstResult.isError, undefined, JSON.stringify(mcpAst));
    assert.equal(mcpAstResult.structuredContent.ok, true);
    assert.ok(mcpAstResult.structuredContent.ast?.symbols.some(s => s.name === 'formatGreeting' && s.exported === true));
  } finally {
    await app.close();
  }
});
