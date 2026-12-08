// Real-Chromium storage & network chaos E2E tests:
// 1. Real browser Dedicated Web Worker (`openBrowserDevice` over IndexedDB) + sqlite-cas.wasm + FTS5
//    under abrupt mid-burst tab kill (`page.close({ runBeforeUnload: false })`), injected
//    QuotaExceededError, recovery writes, and cold reopen.
// 2. Real multi-context Chromium offline partition (`context.setOffline(true)`) + Worker DO
//    `409 EPOCH_ROTATION_REQUIRED` honest offline-writer rewrap & Negentropy convergence.
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { claim, createPage, deletePage, localPageUrl, openClaimed, publishFiles, signInFixture } from './local-helpers';

let cachedWorkerBundle: string | null = null;
async function buildStorageWorkerBundle(): Promise<string> {
  if (cachedWorkerBundle) return cachedWorkerBundle;
  const res = await build({
    stdin: {
      contents: `
        import {
          bytesToHex,
          createApplicationSession,
          createLogGenesis,
          hexToBytes,
        } from '@chronolog/peer-session';
        import { openBrowserDevice } from '@chronolog/peer-session/worker';

        // Inject genuine browser DOMException('QuotaExceededError') at the real IDBObjectStore.prototype.put layer!
        const origIdbPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          if (faultState.failWrites) {
            throw new DOMException('Simulated IndexedDB storage quota exceeded', 'QuotaExceededError');
          }
          return origIdbPut.apply(this, args);
        };

        async function loadWasm(url) {
          const r = await fetch(url);
          if (!r.ok) throw new Error('WASM fetch failed: ' + url + ' ' + r.status);
          return WebAssembly.compile(await r.arrayBuffer());
        }

        let wasmCache = null;
        async function getWasmModules() {
          if (!wasmCache) {
            const [qjsWasm, sqliteWasm] = await Promise.all([
              loadWasm('./quickjs.wasm'),
              loadWasm('./sqlite-cas.wasm'),
            ]);
            wasmCache = { qjsWasm, sqliteWasm };
          }
          return wasmCache;
        }

        const faultState = { failWrites: false };
        let activeSession = null;
        let activeStore = null;

        const handlers = {
          async initAndSeed({ dbName, count }) {
            const { qjsWasm, sqliteWasm } = await getWasmModules();
            const device = await openBrowserDevice({ name: dbName, create: true });
            activeStore = device.store;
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
            activeSession = session;

            const mig = await session.submit({
              visibility: 'public',
              updates: [{
                topic: 'db',
                input: {
                  command: 'migrate',
                  arguments: {
                    statements: [
                      'CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)',
                      'CREATE VIRTUAL TABLE notes_fts USING fts5(id, body)',
                    ],
                  },
                },
              }],
            });
            if ((await mig.materialized()).outcome !== 'accepted') throw new Error('migrate failed');

            for (let i = 0; i < count; i++) {
              const id = 'seed-' + i;
              const body = 'baseline row ' + i;
              const op = await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'INSERT INTO notes (id, body) VALUES (?, ?)', params: [id, body] },
                        { sql: 'INSERT INTO notes_fts (id, body) VALUES (?, ?)', params: [id, body] },
                      ],
                    },
                  },
                }],
              });
              if ((await op.materialized()).outcome !== 'accepted') throw new Error('seed insert failed');
            }

            return {
              seeded: count,
              genesisMeta: {
                genesisHex: bytesToHex(created.genesisBytes),
                casNodes: created.casNodes.map(n => ({ hash: n.hash, bytesHex: bytesToHex(n.bytes) })),
              },
            };
          },

          async reopen({ dbName, genesisMeta }) {
            const { qjsWasm, sqliteWasm } = await getWasmModules();
            const device = await openBrowserDevice({ name: dbName });
            activeStore = device.store;
            const session = await createApplicationSession({
              device,
              genesis: hexToBytes(genesisMeta.genesisHex),
              casNodes: genesisMeta.casNodes.map(n => ({ hash: n.hash, bytes: hexToBytes(n.bytesHex) })),
              wasmModule: qjsWasm,
              sqliteWasmModule: sqliteWasm,
            });
            activeSession = session;
            await session.syncFromStore();
            return { reopened: true };
          },

          async writeBurst({ prefix, count }) {
            let committed = 0;
            for (let i = 0; i < count; i++) {
              if (i === 1) self.postMessage({ burstStarted: true });
              const id = prefix + '-' + i;
              const body = prefix + ' atomic content ' + i;
              const op = await activeSession.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'INSERT OR IGNORE INTO notes (id, body) VALUES (?, ?)', params: [id, body] },
                        { sql: 'INSERT INTO notes_fts (id, body) VALUES (?, ?)', params: [id, body] },
                      ],
                    },
                  },
                }],
              });
              if ((await op.materialized()).outcome === 'accepted') committed++;
            }
            return { committed };
          },

          async triggerQuotaFaultWrite() {
            faultState.failWrites = true;
            try {
              const op = await activeSession.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'INSERT INTO notes (id, body) VALUES (?, ?)', params: ['quota-fail', 'should never commit'] },
                      ],
                    },
                  },
                }],
              });
              await op.materialized();
              return { rejected: false };
            } catch (err) {
              return { rejected: true, errorName: err?.name ?? '', message: String(err?.message ?? err) };
            } finally {
              faultState.failWrites = false;
            }
          },

          async inspectState() {
            await activeSession.syncFromStore();
            const rowsRes = await activeSession.query('db', {
              query: 'sql',
              arguments: { sql: 'SELECT id, body FROM notes ORDER BY id' },
            });
            const ftsCountRes = await activeSession.query('db', {
              query: 'sql',
              arguments: { sql: 'SELECT COUNT(*) FROM notes_fts' },
            });
            const recoveryFtsRes = await activeSession.query('db', {
              query: 'sql',
              arguments: { sql: "SELECT id FROM notes_fts WHERE notes_fts MATCH 'recovery' ORDER BY id" },
            });
            return {
              rows: rowsRes.value.rows,
              ftsCount: Number(ftsCountRes.value.rows[0][0]),
              recoveryFtsIds: recoveryFtsRes.value.rows.map(r => r[0]),
            };
          },

          async closeSession() {
            if (activeSession) { await activeSession.close(); activeSession = null; }
            if (activeStore) { activeStore.close?.(); activeStore = null; }
            return { closed: true };
          },
        };

        self.onmessage = async (ev) => {
          const { id, method, args } = ev.data;
          try {
            const result = await handlers[method](args ?? {});
            self.postMessage({ id, ok: true, result });
          } catch (err) {
            self.postMessage({ id, ok: false, error: String(err?.stack ?? err?.message ?? err) });
          }
        };
        self.postMessage({ ready: true });
      `,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });
  cachedWorkerBundle = res.outputFiles[0]!.text;
  return cachedWorkerBundle;
}

let cachedLogBundle: string | null = null;
/** `@chronolog/peer-session/log-service` for the page, as `window.__log`. */
async function buildLogBundle(): Promise<string> {
  cachedLogBundle ??= (await build({
    stdin: {
      contents: `import * as log from '@chronolog/peer-session/log-service'; window.__log = log; window.__logReady = true;`,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  })).outputFiles[0]!.text;
  return cachedLogBundle;
}

const WORKER_PAGE_HTML = `<!doctype html><html><body><h1>Storage Chaos</h1><script type="module">
const worker = new Worker('./chaos-worker.mjs', { type: 'module' });
let seq = 0;
const pending = new Map();
worker.onmessage = (ev) => {
  if (ev.data.ready) { window.__workerReady = true; return; }
  if (ev.data.burstStarted) { window.__burstStarted = true; return; }
  const entry = pending.get(ev.data.id);
  if (!entry) return;
  pending.delete(ev.data.id);
  if (ev.data.ok) entry.resolve(ev.data.result);
  else entry.reject(new Error(ev.data.error));
};
worker.onerror = (ev) => { window.__workerError = ev.message; };
window.__rpc = (method, args) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  worker.postMessage({ id, method, args });
});
</script></body></html>`;

test.describe('Real-Chromium Storage, Tab-Kill & Offline Partition Chaos', () => {
  test('real Chromium Dedicated Worker + IndexedDbBytesStore + SQLite-CAS + FTS5 survives mid-burst abrupt tab kill, QuotaExceededError, and cold reopen with atomic integrity', async ({ browser }) => {
    test.setTimeout(90_000);
    const handle = await createPage();
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      await signInFixture(context);
      await claim(context, handle);
      const [workerJs, sqliteWasm, qjsWasm] = await Promise.all([
        buildStorageWorkerBundle(),
        readFile(resolve('node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm')),
        readFile(resolve('node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm')),
      ]);
      await publishFiles(handle, {
        'index.html': { type: 'text/html', body: WORKER_PAGE_HTML },
        'chaos-worker.mjs': { type: 'text/javascript', body: workerJs },
        'sqlite-cas.wasm': { type: 'application/wasm', body: sqliteWasm },
        'quickjs.wasm': { type: 'application/wasm', body: qjsWasm },
      });

      const dbName = `tendriller-idb-chaos-${Date.now()}`;
      const tab1 = await context.newPage();
      await openClaimed(tab1, handle);
      await tab1.waitForFunction(() => (window as any).__workerReady === true, { timeout: 30_000 });

      // Seed 6 baseline rows into real Chromium Worker IndexedDB
      const seeded = await tab1.evaluate(
        ({ dbName }) => (window as any).__rpc('initAndSeed', { dbName, count: 6 }),
        { dbName },
      );
      expect(seeded.seeded).toBe(6);
      const genesisMeta = seeded.genesisMeta;

      // Open sibling Tab 2 on the same origin + IndexedDB
      const tab2 = await context.newPage();
      await tab2.goto(localPageUrl(handle));
      await tab2.waitForFunction(() => (window as any).__workerReady === true, { timeout: 30_000 });
      await tab2.evaluate(
        ({ dbName, genesisMeta }) => (window as any).__rpc('reopen', { dbName, genesisMeta }),
        { dbName, genesisMeta },
      );

      // Start a rapid write burst on Tab 1 and abruptly kill Tab 1 deterministically once write #1 has committed
      const burstPromise = tab1
        .evaluate(() => (window as any).__rpc('writeBurst', { prefix: 'burst', count: 8 }))
        .catch(() => ({ committed: -1 }));
      await tab1.waitForFunction(() => (window as any).__burstStarted === true, { timeout: 15_000 });
      await tab1.close({ runBeforeUnload: false });
      await burstPromise;

      // Inject real QuotaExceededError on Tab 2 -> must reject cleanly without corrupting IndexedDB
      const quotaResult = await tab2.evaluate(() => (window as any).__rpc('triggerQuotaFaultWrite', {}));
      expect(quotaResult.rejected).toBe(true);
      expect(quotaResult.errorName === 'QuotaExceededError' || /QuotaExceededError/.test(quotaResult.message)).toBe(true);

      // Recover on Tab 2 and commit 4 new rows
      const recovered = await tab2.evaluate(() => (window as any).__rpc('writeBurst', { prefix: 'recovery', count: 4 }));
      expect(recovered.committed).toBe(4);
      await tab2.evaluate(() => (window as any).__rpc('closeSession', {}));
      await tab2.close();

      // Brand-new cold Tab 3 reopens IndexedDB from scratch in a fresh Dedicated Worker
      const tab3 = await context.newPage();
      await tab3.goto(localPageUrl(handle));
      await tab3.waitForFunction(() => (window as any).__workerReady === true, { timeout: 30_000 });
      await tab3.evaluate(
        ({ dbName, genesisMeta }) => (window as any).__rpc('reopen', { dbName, genesisMeta }),
        { dbName, genesisMeta },
      );
      const state = await tab3.evaluate(() => (window as any).__rpc('inspectState', {}));
      await tab3.evaluate(() => (window as any).__rpc('closeSession', {}));

      // Every baseline row and every recovery row must be present; quota-fail must NOT be present!
      const ids = new Set((state.rows as Array<[string, string]>).map(r => r[0]));
      for (let i = 0; i < 6; i++) expect(ids.has(`seed-${i}`)).toBe(true);
      for (let i = 0; i < 4; i++) expect(ids.has(`recovery-${i}`)).toBe(true);
      expect(ids.has('quota-fail')).toBe(false);

      // Atomic SQLite-CAS invariant: table row count and FTS5 row count MUST match exactly (zero torn commits!)
      expect(state.ftsCount).toBe(state.rows.length);
      expect(state.recoveryFtsIds).toEqual(['recovery-0', 'recovery-1', 'recovery-2', 'recovery-3']);
    } finally {
      await context.close();
      await deletePage(handle);
    }
  });

  test('two real Chromium contexts survive an offline partition across a member removal and epoch rotation: the offline writer rewraps, nothing is lost, and both converge', async ({ browser }) => {
    test.setTimeout(120_000);
    const handle = await createPage();
    const aliceCtx = await browser.newContext({ ignoreHTTPSErrors: true });
    let bobCtx: Awaited<ReturnType<typeof browser.newContext>> | null = null;
    try {
      await signInFixture(aliceCtx);
      await claim(aliceCtx, handle);
      await publishFiles(handle, {
        'index.html': {
          type: 'text/html',
          body: '<!doctype html><html><body><h1>Partition Chaos</h1><script type="module" src="./log.mjs"></script></body></html>',
        },
        'log.mjs': { type: 'text/javascript', body: await buildLogBundle() },
      });
      const alicePage = await aliceCtx.newPage();
      await openClaimed(alicePage, handle);
      await alicePage.waitForFunction(() => (window as any).__logReady === true, { timeout: 30_000 });

      // Bob is an independent context (its offline switch leaves Alice online) signed in to the same page
      bobCtx = await browser.newContext({ ignoreHTTPSErrors: true, storageState: await aliceCtx.storageState() });
      const bobPage = await bobCtx.newPage();
      await bobPage.goto(localPageUrl(handle));
      await bobPage.waitForFunction(() => (window as any).__logReady === true, { timeout: 30_000 });

      // Alice opens the page log with one group and admits Bob and Carol with their epoch-1 lockboxes
      const setup = await alicePage.evaluate(async () => {
        const L = (window as any).__log;
        const api = L.connectLogService(`${location.origin}/_tendril/log`);
        const alice = L.createLogIdentity(), bob = L.createLogIdentity(), carol = L.createLogIdentity();
        const group = '2'.repeat(64);
        const key1 = L.generateEpochKey();
        const genesis = await L.createLog(api, {
          creator: alice,
          domains: [{ domain: 'app', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
          initialGroups: [L.groupEpoch(group, key1, 1)],
        });
        const box = (who: any, epochKey: Uint8Array, epoch: number) => L.sealGroupLockbox({
          logId: genesis.logId, group, epoch, epochKey, recipientPublicKeyHex: who.publicKeyHex, recipientWrapPublicKey: who.wrapPublicKey,
        });
        for (const who of [bob, carol]) {
          await L.admitPrincipal(api, genesis.logId, { admitter: alice, principalHex: who.publicKeyHex, role: 'writer', lockboxes: [await box(who, key1, 1)] });
        }
        (window as any).__state = { api, alice, group, key1, genesis, box };
        return L.encodeLogWire({ genesis, bob, carol, group });
      });

      const program = `({ hash: 'n'.repeat(64), reduce: (s, _c, input) => ({ state: [...(Array.isArray(s) ? s : []), input] }) })`;
      // Bob boots, subscribes to wakeups for the group, then goes offline and writes three epoch-1 notes
      await bobPage.evaluate(async ({ setup, program }) => {
        const L = (window as any).__log;
        const { genesis, bob, group } = L.decodeLogWire(setup);
        const notes = (0, eval)(program);
        const session = new L.LogSession({
          logId: genesis.logId, identity: bob, host: L.connectLogService(`${location.origin}/_tendril/log`), domains: genesis.domains,
          programs: [notes], initialBindings: [{ domain: 'app', topic: 'notes', programHash: notes.hash, initialState: [] }],
        });
        await session.bootFromHost();
        await session.subscribeNotices({ group, selectors: ['@bob'], layer1Wakeups: true });
        (window as any).__bob = session;
      }, { setup, program });
      await bobCtx.setOffline(true);
      const offline = await bobPage.evaluate(async () => {
        const session = (window as any).__bob;
        session.setOnline(false);
        for (let i = 0; i < 3; i++) await session.authorCommand({ domain: 'app', topic: 'notes', command: 'add', input: { text: `bob-offline-${i}` }, authorTimeMs: Date.now() });
        return (await session.syncWithHost()).pushedCount;
      });
      expect(offline).toBe(0);

      // Meanwhile Alice removes Carol and starts epoch 2 (lockboxes for Alice and Bob), then writes three notes
      const alice = await alicePage.evaluate(async ({ setup, program }) => {
        const L = (window as any).__log;
        const { api, alice, group, genesis, box } = (window as any).__state;
        const { bob, carol } = L.decodeLogWire(setup);
        const key2 = L.generateEpochKey();
        const rotated = await L.removeMemberAndRotateGroup(api, genesis.logId, {
          remover: alice, removedPrincipalHex: carol.publicKeyHex, next: L.groupEpoch(group, key2, 2),
          newLockboxes: [await box(alice, key2, 2), await box(bob, key2, 2)],
        });
        const notes = (0, eval)(program);
        const session = new L.LogSession({
          logId: genesis.logId, identity: alice, host: api, domains: genesis.domains,
          programs: [notes], initialBindings: [{ domain: 'app', topic: 'notes', programHash: notes.hash, initialState: [] }],
        });
        await session.bootFromHost();
        for (let i = 0; i < 3; i++) await session.authorCommand({ domain: 'app', topic: 'notes', command: 'add', input: { text: `alice-online-${i}` }, authorTimeMs: Date.now() });
        const pushed = (await session.syncWithHost()).pushedCount;
        (window as any).__alice = session;
        return { minWriteEpoch: rotated.minWriteEpoch, pushed };
      }, { setup, program });
      expect(alice).toEqual({ minWriteEpoch: 2, pushed: 3 });

      // Bob reconnects: his epoch-1 writes are refused, he takes the epoch-2 lockbox, rewraps and pushes them
      await bobCtx.setOffline(false);
      const bob = await bobPage.evaluate(async () => {
        const session = (window as any).__bob;
        session.setOnline(true);
        const notices = await session.pollAndVerifyNotices();
        const sync = await session.syncWithHost();
        await session.reconcileWithHost('app');
        return {
          epochRotations: notices.epochRotationsHandled,
          pushed: sync.pushedCount,
          rewrapped: session.rewrappedTotal,
          notes: (session.getEngine('app').getTopicState('notes') as { text: string }[]).map(n => n.text).sort(),
        };
      });
      expect(bob.epochRotations).toBeGreaterThanOrEqual(1);
      expect(bob.pushed).toBe(3);
      expect(bob.rewrapped).toBe(3);
      expect(bob.notes).toHaveLength(6);

      const aliceNotes = await alicePage.evaluate(async () => {
        const session = (window as any).__alice;
        await session.syncWithHost();
        return (session.getEngine('app').getTopicState('notes') as { text: string }[]).map(n => n.text).sort();
      });
      expect(aliceNotes).toEqual(bob.notes);

      // Verify removed Carol cannot read epoch-2 notes or push any new writes after removal!
      const carolCheck = await alicePage.evaluate(async ({ setup, program }) => {
        const L = (window as any).__log;
        const { genesis, carol } = L.decodeLogWire(setup);
        const notes = (0, eval)(program);
        const carolSession = new L.LogSession({
          logId: genesis.logId, identity: carol, host: L.connectLogService(`${location.origin}/_tendril/log`), domains: genesis.domains,
          programs: [notes], initialBindings: [{ domain: 'app', topic: 'notes', programHash: notes.hash, initialState: [] }],
        });
        const booted = await carolSession.bootFromHost();
        await carolSession.authorCommand({ domain: 'app', topic: 'notes', command: 'add', input: { text: 'carol-intrusion' }, authorTimeMs: Date.now() });
        const synced = await carolSession.syncWithHost();
        return {
          bootLockboxes: booted.unwrappedLockboxCount,
          pushed: synced.pushedCount,
          rejectedCodes: synced.rejected.map((r: any) => r.code),
          visibleNotes: (carolSession.getEngine('app').getTopicState('notes') as { text: string }[]).map(n => n.text),
        };
      }, { setup, program });
      expect(carolCheck.pushed).toBe(0);
      // Carol only sees her own unpushed local draft, ZERO of Alice/Bob's 6 epoch-2 notes!
      expect(carolCheck.visibleNotes).toEqual(['carol-intrusion']);
      expect(carolCheck.rejectedCodes.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (bobCtx) await bobCtx.close();
      await aliceCtx.close();
      await deletePage(handle);
    }
  });
});
