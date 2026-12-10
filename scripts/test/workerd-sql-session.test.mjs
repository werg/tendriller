// A page-log session with a chronolog:sqlite reducer, bundled exactly as the engine Worker is
// (scripts/build.mjs: esbuild, browser platform, workerd conditions, the workerd wasm plugin) and
// run in workerd with nodejs_compat, as hosted MCP runs it (server/src/mcp-log-session.ts).
// workerd reports `process.versions.node` there while a bundled module has no `import.meta.url`,
// so any Node-only path in the bundle (the sqlite-cas glue once called
// `createRequire(import.meta.url)`) throws on the first SQL call. The server's vitest pool cannot
// show this: its module runner gives every module a URL.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import { packedEngineModules } from '../packed-engine-modules.mjs';

const root = resolve(import.meta.dirname, '../..');

const ENTRY = `
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { LogService, MemoryBytesStore, QuickJsSandbox, createBuiltinRuntime, createLogIdentity, createLogServiceHandler, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from './session/log-page.mjs';

const REDUCER = \`
import { openDb } from 'chronolog:sqlite';
export default {
  reduce(state, tx) {
    const input = tx.payload, db = openDb(state?.dbRoot ?? null);
    if (input?.action === 'init') db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, qty INTEGER NOT NULL)');
    else if (input?.action === 'add') db.exec('INSERT OR REPLACE INTO items (id, qty) VALUES (?, ?)', [input.id, input.qty]);
    else return { ok: false, code: 'unknown_action' };
    return { ok: true, state: { dbRoot: db.commit() } };
  },
  query(state) {
    if (!state?.dbRoot) return [];
    return openDb(state.dbRoot).query('SELECT id, qty FROM items ORDER BY id').rows.map(([id, qty]) => ({ id, qty }));
  },
};\`;

export default {
  async fetch() {
    const environment = { importMetaUrl: import.meta.url ?? null, node: globalThis.process?.versions?.node ?? null };
    try {
      // A page log service in this Worker, as a page's Durable Object serves it
      const sequencer = createLogIdentity({ accountId: 'page-sequencer' });
      const service = new LogService({ identity: sequencer, store: new MemoryBytesStore() });
      const handler = createLogServiceHandler({ service, call: (method, args) => service[method](...args) }, { prefix: '/_tendril/log' });
      let logId = null;
      const fetch = async (input, init = {}) => {
        const request = new Request(typeof input === 'string' ? input : input.url ?? input.href, init);
        const res = await handler(request);
        if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) logId = JSON.parse(await res.clone().text()).result?.logId ?? logId;
        return res;
      };
      // As hosted sessions do: SQLite-CAS from the statically injected module, loaded on first use
      const builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm }), machineProvider()], prefetch: false });
      const page = await openLogPage({
        base: 'https://page.test/', store: new MemoryBytesStore(), fetch, webSocket: false, syncIntervalMs: 0,
        imports: { 'app/inventory': REDUCER }, topics: { inventory: { module: 'app/inventory' } },
        builtins, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm, builtins }),
        pageInfo: async () => ({ logId, sequencerPublicKeyHex: sequencer.publicKeyHex, accountId: 'acct:owner', role: 'owner' }),
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: 'acct:owner', issuedAtMs: Date.now() }),
        homeSeal: async () => null, inviteEmail: async () => null, stateDefinition: async () => {},
      });
      const session = page.app;
      try {
        const outcomes = [];
        for (const input of [{ action: 'init' }, { action: 'add', id: 'bolt', qty: 3 }])
          outcomes.push((await (await session.submit({ updates: [{ topic: 'inventory', input }] })).materialized()).outcome);
        return Response.json({ environment, outcomes, items: await session.query('inventory', null) });
      } finally { await session.close(); }
    } catch (error) {
      return Response.json({ environment, error: String(error?.stack ?? error) }, { status: 500 });
    }
  },
};
`;

test('a page-log SQL reducer session runs in workerd from the engine-style bundle', { timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workerd-sql-'));
  const entry = join(root, `.workerd-sql-entry-${process.pid}.mjs`), out = join(directory, 'out');
  // The entry sits in the repository so its bare imports resolve from this install.
  await writeFile(entry, ENTRY);
  const wasm = new Set();
  try {
    await build({
      entryPoints: [entry], outfile: join(out, 'worker.mjs'), bundle: true, platform: 'browser',
      conditions: ['workerd', 'worker', 'browser', 'import', 'default'], format: 'esm', target: 'es2022',
      external: ['cloudflare:workers'], logLevel: 'error',
      plugins: [createWorkerdWasmPlugin({ outDir: out, rootDir: root, onAsset: name => wasm.add(name) })],
    });
  } finally {
    const { rm } = await import('node:fs/promises');
    await rm(entry, { force: true });
  }
  await writeFile(join(out, 'wasm-assets.json'), JSON.stringify([...wasm].sort()));
  const host = new Miniflare({ ...convertV4MiniflareOptions({ workers: [{ name: 'workerd-sql', ...await packedEngineModules(out),
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }] }),
  resourceTmpPath: join(directory, 'tmp'), enableDevRegistry: false, logRequests: false });
  t.after(() => host.dispose());
  const response = await host.dispatchFetch('http://workerd-sql/');
  const body = await response.json();
  // The conditions that broke it: workerd reports Node, and a bundled module has no URL.
  assert.deepEqual({ url: body.environment.importMetaUrl, node: typeof body.environment.node }, { url: null, node: 'string' });
  assert.equal(response.status, 200, body.error);
  assert.deepEqual(body.outcomes, ['accepted', 'accepted']);
  assert.deepEqual(body.items, [{ id: 'bolt', qty: 3 }]);
  // Nor may any other Node-only path hide in the bundle for a later call to find.
  const bundle = await readFile(join(out, 'worker.mjs'), 'utf8');
  assert.equal(/createRequire\(/.test(bundle), false, 'nothing in a Worker bundle may take a Node createRequire path');
});
