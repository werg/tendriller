// A page-log session with a chronolog:sqlite reducer, bundled exactly as the engine Worker is
// (scripts/build.ts: esbuild, browser platform, workerd conditions, the workerd wasm plugin, no
// continuation compiler) and
// run in workerd with nodejs_compat, as hosted MCP runs it (server/src/mcp-log-session.ts).
// workerd reports `process.versions.node` there while a bundled module has no `import.meta.url`,
// so any Node-only path in the bundle (the sqlite-cas glue once called
// `createRequire(import.meta.url)`) throws on the first SQL call. The server's vitest pool cannot
// show this: its module runner gives every module a URL.
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tempDir } from './helpers/temp-dir.ts';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { build } from '../lib/esbuild.ts';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import { packedEngineModules } from '../packed-engine-modules.ts';
import { noContinuationCompiler } from '../lib/no-compiler.ts';

const root = resolve(import.meta.dirname, '../..');

const ENTRY = `
// As the engine Worker does first: workerd compiles no wasm, so ML-DSA-65 is installed as a module.
import './server/src/mldsa65.ts';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { LogService, MemoryBytesStore, createBuiltinRuntime, createLogIdentity, createLogServiceHandler, decodeLogValue, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from './session/log-page.ts';

const REDUCER = \`
import { openDb } from 'chronolog:sqlite';
export default {
  reduce(state, tx) {
    const input = tx.payload, db = openDb(state?.dbRoot ?? null);
    if (input?.action === 'init') {
      db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, qty INTEGER NOT NULL, notes TEXT NOT NULL)');
      db.exec('CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(id, notes)');
    } else if (input?.action === 'add') {
      db.exec('INSERT OR REPLACE INTO items (id, qty, notes) VALUES (?, ?, ?)', [input.id, input.qty, input.notes ?? '']);
      db.exec('DELETE FROM items_fts WHERE id = ?', [input.id]);
      db.exec('INSERT INTO items_fts (id, notes) VALUES (?, ?)', [input.id, input.notes ?? '']);
    } else return { ok: false, code: 'unknown_action' };
    return { ok: true, state: { dbRoot: db.commit() } };
  },
  query(state, req) {
    if (!state?.dbRoot) return [];
    const db = openDb(state.dbRoot);
    if (req?.search) return db.query('SELECT id FROM items_fts WHERE items_fts MATCH ? ORDER BY id', [req.search]).rows.map(([id]) => id);
    return db.query('SELECT id, qty, length(notes) FROM items ORDER BY id').rows.map(([id, qty, len]) => ({ id, qty, len }));
  },
};\`;

export default {
  async fetch() {
    const environment = { importMetaUrl: import.meta.url ?? null, node: globalThis.process?.versions?.node ?? null };
    try {
      // A page log service in this Worker, as a page's Durable Object serves it
      const sequencer = createLogIdentity();
      const service = new LogService({ identity: sequencer, origins: ['https://page.test'], store: new MemoryBytesStore() });
      const handler = createLogServiceHandler({ service, call: (method, args) => service[method](...args) }, { prefix: '/_tendril/log' });
      let logId = null;
      const fetch = async (input, init = {}) => {
        const request = new Request(typeof input === 'string' ? input : input.url ?? input.href, init);
        const res = await handler(request);
        if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) logId = decodeLogValue(new Uint8Array(await res.clone().arrayBuffer()))?.result?.logId ?? logId;
        return res;
      };
      // As hosted sessions do: SQLite-CAS from the statically injected module, loaded on first use
      const builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm }), machineProvider()], prefetch: false });
      const page = await openLogPage({
        base: 'https://page.test/', store: new MemoryBytesStore(), fetch, signals: false, syncIntervalMs: 0,
        imports: { 'app/inventory': REDUCER }, topics: { inventory: { module: 'app/inventory' } },
        builtins, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm, builtins }),
        pageInfo: async () => ({ logId, issuerPublicKeyHex: sequencer.publicKeyHex, anchorKeyHex: sequencer.publicKeyHex, finality: 'host', accountId: 'acct:owner', role: 'owner' }),
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: 'acct:owner', issuedAtMs: Date.now() }),
        homeSeal: async () => null, inviteEmail: async () => null, stateDefinition: async () => {},
      });
      const session = page.app;
      try {
        const outcomes = [];
        const bigNote = 'workerd-compressible-cas-payload-'.repeat(4500); // ~148 KiB compressible (>64 KiB workerd zlib cap)
        for (const input of [
          { action: 'init' },
          { action: 'add', id: 'bolt', qty: 3, notes: 'stainless steel bolt' },
          { action: 'add', id: 'manual', qty: 1, notes: bigNote + ' needle-token' },
        ])
          outcomes.push((await (await session.submit({ updates: [{ topic: 'inventory', input }] })).materialized()).outcome);
        const ftsHits = await session.query('inventory', { search: 'needle' });
        // Private encrypted CAS round-trip over a >128 KiB compressible blob in workerd
        const blobBytes = new TextEncoder().encode('private-cas-blob-'.repeat(8200));
        const ref = await session.content.put(blobBytes);
        const got = await session.content.get(ref);
        const privateCasOk = got !== null && got.byteLength === blobBytes.byteLength && got[0] === blobBytes[0] && got[got.byteLength - 1] === blobBytes[blobBytes.byteLength - 1];
        // Local ephemeral branch() + publish() inside workerd (must isolate before publish and commit after)
        const branch = await session.branch();
        const branched = await branch.submit({ updates: [{ topic: 'inventory', input: { action: 'add', id: 'nut', qty: 9, notes: 'from-branch' } }] });
        const mainBeforePublish = await session.query('inventory', null);
        const branchOps = await branch.publish();
        for (const op of branchOps) await op.materialized();
        await branch.close();
        return Response.json({ environment, outcomes, items: await session.query('inventory', null), mainBeforePublishCount: mainBeforePublish.length, ftsHits, privateCasOk, branchedAccepted: branched.accepted, bigNoteLen: bigNote.length });
      } finally { await session.close(); }
    } catch (error) {
      return Response.json({ environment, error: String(error?.stack ?? error) }, { status: 500 });
    }
  },
};
`;

/** Bundle `source` as the engine Worker is bundled and serve it from workerd. */
async function serveInWorkerd(t: TestContext, name: string, source: string) {
  const directory = tempDir(t, 'workerd-sql-');
  const entry = join(root, `.workerd-${name}-entry-${process.pid}.mjs`), out = join(directory, 'out');
  // The entry sits in the repository so its bare imports resolve from this install.
  await writeFile(entry, source);
  const wasm = new Set<string>();
  try {
    await build({
      entryPoints: [entry], outfile: join(out, 'worker.mjs'), bundle: true, platform: 'browser',
      conditions: ['workerd', 'worker', 'browser', 'import', 'default'], format: 'esm', target: 'es2022',
      external: ['cloudflare:workers'], logLevel: 'error',
      plugins: [createWorkerdWasmPlugin({ outDir: out, rootDir: root, onAsset: asset => wasm.add(asset) }), noContinuationCompiler],
    });
  } finally {
    await rm(entry, { force: true });
  }
  await writeFile(join(out, 'wasm-assets.json'), JSON.stringify([...wasm].sort()));
  const host = new Miniflare({ ...convertV4MiniflareOptions({ workers: [{ name, ...await packedEngineModules(out),
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }] }),
  resourceTmpPath: join(directory, 'tmp'), enableDevRegistry: false, logRequests: false });
  t.after(() => host.dispose());
  return { host, out };
}

/** What ENTRY's Worker answers with. */
interface EntryReport {
  environment: { importMetaUrl: string | null; node: string };
  error?: string;
  outcomes: string[];
  mainBeforePublishCount: number;
  items: unknown[];
  bigNoteLen: number;
  ftsHits: string[];
  privateCasOk: boolean;
  branchedAccepted: boolean;
}

const SIGN_ONLY = (install: boolean): string => `
${install ? "import './server/src/mldsa65.ts';" : ''}
import { createLogIdentity } from '@chronolog/peer-session/log-service';
export default {
  fetch() {
    try { return Response.json({ signer: typeof createLogIdentity() }); }
    catch (error) { return Response.json({ error: String(error) }, { status: 500 }); }
  },
};
`;

test('workerd signs only after the Worker installs the ML-DSA-65 module', { timeout: 120_000 }, async t => {
  const bare = await (await serveInWorkerd(t, 'mldsa-bare', SIGN_ONLY(false))).host.dispatchFetch('http://mldsa-bare/');
  assert.equal(bare.status, 500);
  assert.match(((await bare.json()) as { error: string }).error, /Wasm code generation disallowed/);
  const installed = await (await serveInWorkerd(t, 'mldsa-installed', SIGN_ONLY(true))).host.dispatchFetch('http://mldsa-installed/');
  assert.deepEqual({ status: installed.status, body: await installed.json() }, { status: 200, body: { signer: 'object' } });
});

test('a page-log SQL reducer session runs in workerd from the engine-style bundle', { timeout: 120_000 }, async t => {
  const { host, out } = await serveInWorkerd(t, 'workerd-sql', ENTRY);
  const response = await host.dispatchFetch('http://workerd-sql/');
  const body = (await response.json()) as EntryReport;
  // The conditions that broke it: workerd reports Node, and a bundled module has no URL.
  assert.deepEqual({ url: body.environment.importMetaUrl, node: typeof body.environment.node }, { url: null, node: 'string' });
  assert.equal(response.status, 200, body.error);
  assert.deepEqual(body.outcomes, ['accepted', 'accepted', 'accepted']);
  assert.equal(body.mainBeforePublishCount, 2, 'branch write must stay isolated from main until publish()');
  assert.deepEqual(body.items, [
    { id: 'bolt', qty: 3, len: 20 },
    { id: 'manual', qty: 1, len: body.bigNoteLen + 13 },
    { id: 'nut', qty: 9, len: 11 },
  ]);
  assert.deepEqual(body.ftsHits, ['manual']);
  assert.equal(body.privateCasOk, true, '139 KiB private encrypted CAS blob round-tripped in workerd');
  assert.equal(body.branchedAccepted, true, 'local session.branch() + publish() ran in workerd');
  // Nor may any other Node-only path hide in the bundle for a later call to find.
  const bundle = await readFile(join(out, 'worker.mjs'), 'utf8');
  assert.equal(/createRequire\(/.test(bundle), false, 'nothing in a Worker bundle may take a Node createRequire path');
});
