// Cross-browser engine smoke E2E (Chromium V8 + Firefox SpiderMonkey + WebKit JavaScriptCore):
// Verifies that core Chronolog browser primitives work identically across all 3 engines:
// 1. Dedicated Web Worker (`type: 'module'`) + real IndexedDB (`openBrowserDevice`) + cold reopen.
// 2. `sqlite-cas.wasm` + FTS5 + `quickjs-ng` + disclosure-scoped `session.fork({ clean: true })`.
// 3. Rust `authority-jet.wasm` evaluation (`attestedAdmission` + `paranoidAxes`).
// 4. 2027-ready PQ-MLS (`MLS_256_MLKEM768_AES256GCM_SHA256_MLDSA65`) commit + deterministic verification.
import { test, expect } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';

let cachedAssets: {
  workerJs: string;
  jetWasm: Buffer;
  sqliteWasm: Buffer;
  qjsWasm: Buffer;
} | null = null;

async function loadSmokeAssets() {
  if (cachedAssets) return cachedAssets;
  const [bundled, jetWasm, sqliteWasm, qjsWasm] = await Promise.all([
    build({
      stdin: {
        contents: `
          import {
            bytesToHex,
            createApplicationSession,
            createLogGenesis,
            createLogIdentity,
            createMlsLeafNode,
            createPqMlsCommit,
            createPqMlsGroup,
            evaluatePresetWithWasmJet,
            generateMlKemKeyPair,
            hexToBytes,
            MemoryBytesStore,
            openApplicationDevice,
            verifyMlsCommitDeterministic,
            vInt,
            vRecord,
            vString,
          } from '@chronolog/peer-session';
          import { openBrowserDevice } from '@chronolog/peer-session/worker';

          async function loadWasm(url) {
            const r = await fetch(url);
            if (!r.ok) throw new Error('WASM fetch failed: ' + url + ' ' + r.status);
            return WebAssembly.compile(await r.arrayBuffer());
          }

          self.onmessage = async (ev) => {
            const { dbName } = ev.data;
            try {
              const [jetWasm, sqliteWasm, qjsWasm] = await Promise.all([
                loadWasm('./authority-jet.wasm'),
                loadWasm('./sqlite-cas.wasm'),
                loadWasm('./quickjs.wasm'),
              ]);

              // 1. Dedicated Worker IndexedDB + SQLite-CAS + FTS5 + clean fork + cold reopen
              const device = await openBrowserDevice({ name: dbName, create: true });
              const created = await createLogGenesis({
                creator: {
                  publicKey: device.identity.publicKey,
                  wrapKey: device.wrapKey.publicKey,
                  reader: true,
                  writer: true,
                  administrator: true,
                },
                privateLog: false,
                topics: { db: { module: 'chronolog/sql' } },
              });
              const session = await createApplicationSession({
                device,
                genesis: created.genesisBytes,
                casNodes: created.casNodes,
                wasmModule: qjsWasm,
                sqliteWasmModule: sqliteWasm,
              });

              const SECRET = 'CROSS_BROWSER_SECRET_8821_ERASE';
              const RETAINED = 'CROSS_BROWSER_RETAINED_4409';
              const migMat = await (await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'migrate',
                    arguments: {
                      statements: [
                        'CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
                        'CREATE VIRTUAL TABLE docs_fts USING fts5(body)',
                      ],
                    },
                  },
                }],
              })).materialized();
              if (migMat.outcome !== 'accepted') throw new Error('migrate failed: ' + migMat.outcome);
              const insMat = await (await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'INSERT INTO docs (id, body) VALUES (1, ?)', params: [SECRET] },
                        { sql: 'INSERT INTO docs (id, body) VALUES (2, ?)', params: [RETAINED] },
                        { sql: 'INSERT INTO docs_fts (body) VALUES (?)', params: [SECRET] },
                        { sql: 'INSERT INTO docs_fts (body) VALUES (?)', params: [RETAINED] },
                      ],
                    },
                  },
                }],
              })).materialized();
              if (insMat.outcome !== 'accepted') throw new Error('insert failed: ' + insMat.outcome);
              const delMat = await (await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'DELETE FROM docs WHERE id = 1' },
                        { sql: 'DELETE FROM docs_fts WHERE body = ?', params: [SECRET] },
                      ],
                    },
                  },
                }],
              })).materialized();
              if (delMat.outcome !== 'accepted') throw new Error('delete failed: ' + delMat.outcome);

              const cleanFork = await session.fork({ clean: true });
              const needle = new TextEncoder().encode(SECRET);
              let leakedNodes = 0;
              for (const node of cleanFork.casNodes) {
                const hay = node.bytes;
                for (let i = 0; i <= hay.length - needle.length; i++) {
                  let ok = true;
                  for (let j = 0; j < needle.length; j++) {
                    if (hay[i + j] !== needle[j]) { ok = false; break; }
                  }
                  if (ok) { leakedNodes++; break; }
                }
              }
              await session.close();
              device.store.close?.();

              // Cold IndexedDB reopen in the same browser engine
              const reopenedDevice = await openBrowserDevice({ name: dbName });
              const reopened = await createApplicationSession({
                device: reopenedDevice,
                genesis: hexToBytes(bytesToHex(created.genesisBytes)),
                casNodes: created.casNodes,
                wasmModule: qjsWasm,
                sqliteWasmModule: sqliteWasm,
              });
              await reopened.syncFromStore();
              const reopenedRows = (await reopened.query('db', { query: 'sql', arguments: { sql: 'SELECT id, body FROM docs ORDER BY id' } })).value.rows;
              const reopenedFts = (await reopened.query('db', { query: 'sql', arguments: { sql: 'SELECT body FROM docs_fts WHERE docs_fts MATCH ?', params: [RETAINED] } })).value.rows;
              await reopened.close();
              reopenedDevice.store.close?.();

              // 2. Rust authority-jet.wasm execution
              const p1 = await evaluatePresetWithWasmJet('attestedAdmission', {
                config: [
                  [vString('log_id'), vString('cb-log')],
                  [vString('clock_mode'), vString('sequenced')],
                  [vString('authority_time'), vInt(100n)],
                  [vString('max_attestation_skew'), vInt(60n)],
                  [vString('downgrade_axis'), vString('metadata')],
                ],
                owner_account: [[vString('acct-owner')]],
                admitted: [[vString('owner-dev'), vString('owner')], [vString('agent-admin'), vString('admin')]],
                resource_item: [[vString('cb-log')]],
                trust_axis_target: [[vString('metadata')]],
                device_attestation_record: [
                  [vString('owner-dev'), vString('acct-owner'), vRecord({ subject: vString('device') })],
                  [vString('agent-admin'), vString('acct-owner'), vRecord({ subject: vString('agent') })],
                ],
              }, { wasmModule: jetWasm });
              const deviceCanDowngrade = p1.contains('can', [vString('owner-dev'), vString('downgrade_axis'), vString('metadata')]);
              const agentCanDowngrade = p1.contains('can', [vString('agent-admin'), vString('downgrade_axis'), vString('metadata')]);

              // 3. 2027-ready PQ-MLS commit + deterministic zero-RNG verify
              const alice = createLogIdentity({ accountId: 'acct:cb-alice' });
              const bob = createLogIdentity({ accountId: 'acct:cb-bob' });
              const aliceKem = generateMlKemKeyPair();
              const bobKem = generateMlKemKeyPair();
              const init = createPqMlsGroup({
                groupId: 'cb-mls-group',
                creatorIdentityKey: alice.publicKey,
                creatorSigningSeed: alice.signingSeed,
                creatorCredential: 'alice',
                kemSeed: aliceKem.secretKey,
              });
              const bobLeaf = createMlsLeafNode({
                leafIndex: 1,
                identityKey: bob.publicKey,
                signingSeed: bob.signingSeed,
                encryptionKey: bobKem.publicKey,
                credential: 'bob',
              });
              const committed = await createPqMlsCommit({
                state: init.state,
                senderLeafIndex: 0,
                senderIdentityKey: alice.publicKey,
                senderSigningSeed: alice.signingSeed,
                proposals: [{ kind: 'add', leaf: bobLeaf }],
              });
              const verified = verifyMlsCommitDeterministic(init.state, committed.commit);

              self.postMessage({
                ok: true,
                result: {
                  leakedNodes,
                  reopenedRows,
                  reopenedFts,
                  deviceCanDowngrade,
                  agentCanDowngrade,
                  pqMlsVerified: verified.ok === true,
                },
              });
            } catch (err) {
              self.postMessage({ ok: false, error: String(err?.stack ?? err?.message ?? err) });
            }
          };
        `,
        resolveDir: process.cwd(),
        loader: 'js',
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
    }),
    readFile(resolve('node_modules/@chronolog/peer-session/wasm/authority-jet.wasm')),
    readFile(resolve('node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm')),
    readFile(resolve('node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm')),
  ]);

  cachedAssets = {
    workerJs: bundled.outputFiles[0]!.text,
    jetWasm,
    sqliteWasm,
    qjsWasm,
  };
  return cachedAssets;
}

const SMOKE_HTML = `<!doctype html><html><body><h1>Cross-Browser WASM Smoke</h1><script type="module">
window.__runCrossBrowserSmoke = (dbName) => new Promise((resolve, reject) => {
  const w = new Worker('./smoke-worker.mjs', { type: 'module' });
  w.onmessage = (ev) => {
    w.terminate();
    if (ev.data.ok) resolve(ev.data.result);
    else reject(new Error(ev.data.error));
  };
  w.onerror = (ev) => { w.terminate(); reject(new Error(ev.message || 'Worker error')); };
  w.postMessage({ dbName });
});
window.__smokeReady = true;
</script></body></html>`;

test('Worker IndexedDB, SQLite-CAS + FTS5 clean fork, authority-jet.wasm, and PQ-MLS run identically across Chromium, Firefox, and WebKit', async ({ page }, testInfo) => {
  const assets = await loadSmokeAssets();
  const server: Server = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SMOKE_HTML);
    } else if (p === '/smoke-worker.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(assets.workerJs);
    } else if (p === '/authority-jet.wasm') {
      res.writeHead(200, { 'Content-Type': 'application/wasm' });
      res.end(assets.jetWasm);
    } else if (p === '/sqlite-cas.wasm') {
      res.writeHead(200, { 'Content-Type': 'application/wasm' });
      res.end(assets.sqliteWasm);
    } else if (p === '/quickjs.wasm') {
      res.writeHead(200, { 'Content-Type': 'application/wasm' });
      res.end(assets.qjsWasm);
    } else {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;

  try {
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => (window as any).__smokeReady === true, { timeout: 20_000 });
    const dbName = `cb-smoke-${testInfo.project.name}-${Date.now()}`;
    const res = await page.evaluate(name => (window as any).__runCrossBrowserSmoke(name), dbName);

    expect(res.leakedNodes).toBe(0);
    expect(res.reopenedRows).toEqual([[2, 'CROSS_BROWSER_RETAINED_4409']]);
    expect(res.reopenedFts).toEqual([['CROSS_BROWSER_RETAINED_4409']]);
    expect(res.deviceCanDowngrade).toBe(true);
    expect(res.agentCanDowngrade).toBe(false);
    expect(res.pqMlsVerified).toBe(true);
  } finally {
    await new Promise<void>(r => server.close(() => r()));
  }
});
