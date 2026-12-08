// Full-stack unified-UX E2E tests in real Chromium:
// 1. Interactive SQLite-CAS + FTS5 UI clean fork (`session.fork({ clean: true })`),
//    confidential branch routing (`#~<branch>/`), and Paranoid 3-axis downgrade guard
//    (`subject: 'device'`) + hidden outer `authorTime: null` fact submission to Worker DO.
// 2. Atomic in-app reducer+schema `upgrade(topic, newProgramHash, migrationInput)`
//    (failed `verify()` rollback preserving old binding & old state + valid v1->v2 atomic activation)
//    AND two-log coordination (exported Prolly view proof across two live Worker DO pages,
//    DeterministicTwoPhaseCoordinator commit + deadline K abort, and CrossLogSaga compensation).
// 3. Real Chromium browser SPA talking directly to a live standalone Node 22+ Log Service
//    (`server/node-service.mjs`) for 1-RTT boot, ML-KEM lockbox unwrap, hidden-metadata
//    ML-DSA-65 signed submit/pull, and Prolly group-epoch proof verification rendered in the DOM.
import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { createNodeLogServiceServer } from '../../server/node-service.mjs';
import { claim, createPage, deletePage, openClaimed, publishFiles, SERVICE, signInFixture } from './local-helpers';

let cachedUnifiedUxBundle: string | null = null;
async function buildUnifiedUxBundle(): Promise<string> {
  if (cachedUnifiedUxBundle) return cachedUnifiedUxBundle;
  const res = await build({
    stdin: {
      contents: `
        import {
          createApplicationSession,
          createLogGenesis,
          createLogIdentity,
          createPseudonym,
          CrossLogSaga,
          DEFAULT_COST_SCHEDULE,
          DeterministicTwoPhaseCoordinator,
          DomainFoldEngine,
          evaluatePresetWithWasmJet,
          generateEpochKey,
          groupEpoch,
          LogSession,
          MemoryBytesStore,
          openApplicationDevice,
          sealGroupLockbox,
          vInt,
          vRecord,
          vString,
        } from '@chronolog/peer-session';
        import {
          admitPrincipal,
          connectLogService,
          createLog,
          decodeLogWire,
          encodeLogWire,
          verifyGroupEpochProof,
        } from '@chronolog/peer-session/log-service';
        import { signFact } from '@chronolog/authority';
        import { createPageRouter } from '@tendriller/kit/helpers/router';

        async function loadWasm(url) {
          const r = await fetch(url);
          if (!r.ok) throw new Error('WASM fetch failed: ' + url);
          return WebAssembly.compile(await r.arrayBuffer());
        }

        /** Whether the service's group-epoch proof checks out against the log's genesis. */
        function proofHolds(genesis, group, epoch, bundle) {
          try { verifyGroupEpochProof(genesis, group, epoch, bundle); return true; } catch { return false; }
        }

        const router = createPageRouter();
        function renderRoute() {
          const el = document.getElementById('route-info');
          if (el) el.textContent = JSON.stringify({ branch: router.current.branch, path: router.current.path, hash: location.hash });
        }
        router.subscribe(renderRoute);
        renderRoute();

        window.__uxApi = {
          navigate(subPath) {
            router.navigate(subPath);
            renderRoute();
            return { branch: router.current.branch, path: router.current.path, hash: location.hash };
          },

          async runCleanForkAndParanoidUi(ownerAccountId) {
            const [qjsWasm, sqliteWasm, jetWasm] = await Promise.all([
              loadWasm('./quickjs.wasm'),
              loadWasm('./sqlite-cas.wasm'),
              loadWasm('./authority-jet.wasm'),
            ]);
            const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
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

            const SECRET = 'SECRET_UI_FORK_MARKER_9911_DO_NOT_LEAK';
            const RETAINED = 'RETAINED_UI_ROW_5544_PUBLIC';
            try {
              const migRes = await (await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'migrate',
                    arguments: {
                      statements: [
                        'CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
                        'CREATE VIRTUAL TABLE items_fts USING fts5(body)',
                      ],
                    },
                  },
                }],
              })).materialized();
              if (migRes.outcome !== 'accepted') throw new Error('migrate failed: ' + migRes.outcome);

              const insRes = await (await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'INSERT INTO items (id, body) VALUES (1, ?)', params: [SECRET] },
                        { sql: 'INSERT INTO items (id, body) VALUES (2, ?)', params: [RETAINED] },
                        { sql: 'INSERT INTO items_fts (body) VALUES (?)', params: [SECRET] },
                        { sql: 'INSERT INTO items_fts (body) VALUES (?)', params: [RETAINED] },
                      ],
                    },
                  },
                }],
              })).materialized();
              if (insRes.outcome !== 'accepted') throw new Error('insert failed: ' + insRes.outcome);

              const delRes = await (await session.submit({
                visibility: 'public',
                updates: [{
                  topic: 'db',
                  input: {
                    command: 'exec',
                    arguments: {
                      statements: [
                        { sql: 'DELETE FROM items WHERE id = 1' },
                        { sql: 'DELETE FROM items_fts WHERE body = ?', params: [SECRET] },
                      ],
                    },
                  },
                }],
              })).materialized();
              if (delRes.outcome !== 'accepted') throw new Error('delete failed: ' + delRes.outcome);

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

              const childDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
              const child = await createApplicationSession({
                device: childDev,
                genesis: cleanFork.genesisBytes,
                casNodes: cleanFork.casNodes,
                wasmModule: qjsWasm,
                sqliteWasmModule: sqliteWasm,
              });
              let childRows, childFts;
              try {
                childRows = (await child.query('db', { query: 'sql', arguments: { sql: 'SELECT id, body FROM items ORDER BY id' } })).value.rows;
                childFts = (await child.query('db', { query: 'sql', arguments: { sql: 'SELECT body FROM items_fts WHERE items_fts MATCH ?', params: ['RETAINED_UI_ROW_5544_PUBLIC'] } })).value.rows;
              } finally {
                await child.close();
              }

              document.getElementById('child-rows').textContent = JSON.stringify(childRows);
              document.getElementById('child-fts').textContent = JSON.stringify(childFts);

              // Paranoid 3-axis downgrade guard (subject: 'device') in Chromium authority-jet.wasm
              const paranoidEval = await evaluatePresetWithWasmJet('attestedAdmission', {
                config: [
                  [vString('log_id'), vString('paranoid-log')],
                  [vString('clock_mode'), vString('sequenced')],
                  [vString('authority_time'), vInt(100n)],
                  [vString('max_attestation_skew'), vInt(60n)],
                  [vString('downgrade_axis'), vString('metadata')],
                ],
                owner_account: [[vString('acct-owner')]],
                admitted: [
                  [vString('physical-device'), vString('owner')],
                  [vString('agent-admin'), vString('admin')],
                ],
                resource_item: [[vString('paranoid-log')]],
                trust_axis_target: [[vString('metadata')]],
                device_attestation_record: [
                  [vString('physical-device'), vString('acct-owner'), vRecord({ subject: vString('device') })],
                  [vString('agent-admin'), vString('acct-owner'), vRecord({ subject: vString('agent') })],
                ],
              }, { wasmModule: jetWasm });
              const agentCanDowngrade = paranoidEval.contains('can', [vString('agent-admin'), vString('downgrade_axis'), vString('metadata')]);
              const deviceCanDowngrade = paranoidEval.contains('can', [vString('physical-device'), vString('downgrade_axis'), vString('metadata')]);

              // Submit a Paranoid metadata-hardened fact (hideMetadata: true) via persistent Worker DO LogService
              const api = connectLogService('/_tendril/log');
              const owner = createLogIdentity(ownerAccountId ? { accountId: ownerAccountId } : undefined);
              const notesProg = { hash: 'n'.repeat(64), reduce: (s, _c, inp) => ({ state: [...(Array.isArray(s) ? s : []), inp] }) };
              const genesis = await createLog(api, {
                creator: owner,
                domains: [{ domain: 'paranoid', label: 'public', isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
              });
              const pSession = new LogSession({
                logId: genesis.logId, identity: owner, host: api, domains: genesis.domains, programs: [notesProg],
                initialBindings: [{ domain: 'paranoid', topic: 'notes', programHash: notesProg.hash, initialState: [] }],
                hideMetadata: true,
              });
              await pSession.authorCommand({ domain: 'paranoid', topic: 'notes', command: 'add', input: { text: 'paranoid-hidden-time' }, authorTimeMs: Date.now() });
              const synced = await pSession.syncWithHost();
              const pulled = await api.pullAfter(genesis.logId, 'paranoid', 0);

              document.getElementById('paranoid-status').textContent = JSON.stringify({
                agentCanDowngrade,
                deviceCanDowngrade,
                pushedCount: synced.pushedCount,
                pulledCount: pulled.entries.length,
              });

              return {
                leakedNodes,
                childRows,
                childFts,
                agentCanDowngrade,
                deviceCanDowngrade,
                pushedCount: synced.pushedCount,
                pulledCount: pulled.entries.length,
              };
            } finally {
              await session.close();
            }
          },

          async proveOwnGroupEpoch(ownerAccountId) {
            const api = connectLogService('/_tendril/log');
            const owner = createLogIdentity(ownerAccountId ? { accountId: ownerAccountId } : undefined);
            const group = 'e'.repeat(64);
            const k1 = generateEpochKey();
            const p1 = createPseudonym();
            const genesis = await createLog(api, {
              creator: owner,
              domains: [{ domain: 'team', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
              initialGroups: [groupEpoch(group, k1, 1, [p1.publicKey])],
            });
            const bundle = await api.proveGroupEpoch(genesis.logId, group, 1);
            return encodeLogWire({ genesis, group, epoch: 1, bundle });
          },

          async runAtomicUpgradeAndMultiLog(ownerAccountId, relayedBundleWireB) {
            // 1. Atomic in-app reducer+schema upgrade (rollback on failed verify() + atomic v1->v2 activation)
            const hV1 = '1'.repeat(64);
            const hV2Bad = '2'.repeat(64);
            const hV2Good = '3'.repeat(64);
            const engine = new DomainFoldEngine({
              domain: 'app',
              label: 'public',
              isDefaultDomain: true,
              topics: ['ledger'],
              costSchedule: DEFAULT_COST_SCHEDULE,
            });
            engine.registerProgram({
              hash: hV1,
              reduce(state, cmd, input) {
                const s = state || { version: 1, total: 0 };
                if (cmd === 'add') return { state: { ...s, total: s.total + Number(input.n) }, usage: { jsTicks: 4 } };
                return { state: s, usage: { jsTicks: 2 } };
              },
            });
            engine.registerProgram({
              hash: hV2Bad,
              reduce(state) { return { state, usage: { jsTicks: 2 } }; },
              migrate(_state, _input, ctx) {
                ctx.meter.charge('jsTicks', 6);
                return { version: 2, total: -999, migrated: true };
              },
              verify(_before, after) { return after.total >= 0; }, // MUST FAIL & ROLL BACK!
            });
            engine.registerProgram({
              hash: hV2Good,
              reduce(state, cmd, input) {
                const s = state || { version: 2, total: 0, ops: 0 };
                if (cmd === 'add') return { state: { ...s, total: s.total + Number(input.n) * 10, ops: s.ops + 1 }, usage: { jsTicks: 5 } };
                return { state: s, usage: { jsTicks: 2 } };
              },
              migrate(state, input, ctx) {
                ctx.meter.charge('jsTicks', 8);
                return { version: 2, total: state.total + Number(input.bonus), ops: 0 };
              },
              verify(before, after) { return after.version === 2 && after.total >= before.total; },
            });
            engine.bindInitial('ledger', hV1, { version: 1, total: 10 });
            const actor = createLogIdentity({ accountId: 'acct:upgrade-owner' });
            const oracle = { can: () => true, isSealed: () => false, fuelBudget: () => ({ mode: 'metered', max: 50_000 }) };
            const logId = 'f'.repeat(64);

            // Step A: v1 add +5 => total=15
            const f1 = signFact({ v: 1, author: actor.publicKey, authorTime: 1000, target: { kind: 'log', logId }, label: 'public', epoch: 0,
              parts: [{ kind: 'command', topic: 'ledger', command: 'add', input: { n: 5 } }] }, actor.signingSeed);
            await engine.applyBatch({ facts: [f1], authorityPosition: 1, authority: oracle, statementTimeMs: 1000, isSettled: true, height: 1 });

            // Step B: failed atomic upgrade to hV2Bad -> MUST preserve BOTH hV1 binding AND total=15!
            const fBadUp = signFact({ v: 1, author: actor.publicKey, authorTime: 1001, target: { kind: 'log', logId }, label: 'public', epoch: 0,
              parts: [{ kind: 'upgrade', topic: 'ledger', newProgramHash: hV2Bad, migrationInput: {} }] }, actor.signingSeed);
            const badRes = (await engine.applyBatch({ facts: [fBadUp], authorityPosition: 2, authority: oracle, statementTimeMs: 1001, isSettled: true, height: 2 })).outcomes[0];
            const bindingAfterBad = engine.getBinding('ledger');
            const stateAfterBad = engine.getTopicState('ledger');

            // Step C: valid atomic upgrade to hV2Good (+100 bonus) -> atomically switches binding & state!
            const fGoodUp = signFact({ v: 1, author: actor.publicKey, authorTime: 1002, target: { kind: 'log', logId }, label: 'public', epoch: 0,
              parts: [{ kind: 'upgrade', topic: 'ledger', newProgramHash: hV2Good, migrationInput: { bonus: 100 } }] }, actor.signingSeed);
            const goodRes = (await engine.applyBatch({ facts: [fGoodUp], authorityPosition: 3, authority: oracle, statementTimeMs: 1002, isSettled: true, height: 3 })).outcomes[0];

            // Step D: subsequent add(2) executes under v2 (x10 => +20 => total=135, ops=1)
            const f2 = signFact({ v: 1, author: actor.publicKey, authorTime: 1003, target: { kind: 'log', logId }, label: 'public', epoch: 0,
              parts: [{ kind: 'command', topic: 'ledger', command: 'add', input: { n: 2 } }] }, actor.signingSeed);
            await engine.applyBatch({ facts: [f2], authorityPosition: 4, authority: oracle, statementTimeMs: 1003, isSettled: true, height: 4 });
            const finalState = engine.getTopicState('ledger');

            // 2. Cross-log verified Prolly proof from Page A's live Worker DO + relayed Page B's live Worker DO
            const bundleAWire = await window.__uxApi.proveOwnGroupEpoch(ownerAccountId);
            const a = decodeLogWire(bundleAWire);
            const b = decodeLogWire(relayedBundleWireB);

            // 3. Deterministic 2PC joint fact (commit within deadline K + abort past deadline K releasing reservations)
            const coord = new DeterministicTwoPhaseCoordinator();
            coord.register({ txId: 'tx-ok', sharedContractId: 'c1', participants: ['log-a', 'log-b'], deadlinePosition: 10, mode: 'deterministic-2pc' });
            coord.prepareReady({ txId: 'tx-ok', logId: 'log-a', settledPosition: 8, resourceKey: 'acct:A', amount: 40, availableBalance: 100 });
            coord.prepareReady({ txId: 'tx-ok', logId: 'log-b', settledPosition: 10, resourceKey: 'acct:B', amount: 40, availableBalance: 100 });
            const txOkOutcome = coord.evaluateAt('tx-ok', 10);

            coord.register({ txId: 'tx-late', sharedContractId: 'c1', participants: ['log-a', 'log-b'], deadlinePosition: 10, mode: 'deterministic-2pc' });
            coord.prepareReady({ txId: 'tx-late', logId: 'log-a', settledPosition: 9, resourceKey: 'acct:C', amount: 50, availableBalance: 100 });
            const txLateOutcome = coord.evaluateAt('tx-late', 11);
            const lateReservedAfterAbort = coord.reservedAmount('acct:C');

            // 4. Cross-Clock Saga with duplicate prepare delivery + step-2 failure -> exact compensation
            const saga = new CrossLogSaga('saga-browser-1', [
              { stepId: 's1', targetLogId: 'log-a', prepareEffectId: 'p1', commitEffectId: 'c1', compensateEffectId: 'x1' },
              { stepId: 's2', targetLogId: 'log-b', prepareEffectId: 'p2', commitEffectId: 'c2', compensateEffectId: 'x2' },
            ]);
            saga.onEffectImported('p1', 'prepared', 's1');
            const dupRes = saga.onEffectImported('p1', 'prepared', 's1'); // duplicate -> 0 effects
            const failRes = saga.onEffectImported('p2', 'failed', 's2');
            const compEffects = failRes.emitEffects.filter(e => e.action === 'compensate').map(e => e.effectId);
            saga.onEffectImported('x1', 'compensated', 's1');

            return {
              badOutcome: badRes.status,
              bindingAfterBad,
              stateAfterBad,
              goodOutcome: goodRes.status,
              finalBinding: engine.getBinding('ledger'),
              finalState,
              proofAValid: proofHolds(a.genesis, a.group, a.epoch, a.bundle),
              proofBValid: proofHolds(b.genesis, b.group, b.epoch, b.bundle),
              // A proof from one log never checks out against the other
              crossProofRefused: !proofHolds(a.genesis, b.group, b.epoch, b.bundle),
              txOkOutcome,
              txLateOutcome,
              lateReservedAfterAbort,
              dupEffectsCount: dupRes.emitEffects.length,
              compEffects,
              sagaStatus: saga.status,
            };
          },

          async runNodeFallbackAppFlow(nodeOrigin) {
            const cap = await (await fetch(nodeOrigin + '/log/capabilities')).json();
            const api = connectLogService(nodeOrigin + '/log');
            const owner = createLogIdentity({ accountId: 'acct:node-ui-owner' });
            const member = createLogIdentity();
            const group = 'e'.repeat(64);
            const k1 = generateEpochKey();
            const p1 = createPseudonym();
            const notesProg = { hash: 'n'.repeat(64), reduce: (s, _c, inp) => ({ state: [...(Array.isArray(s) ? s : []), inp] }) };
            const genesis = await createLog(api, {
              creator: owner,
              domains: [
                { domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' },
                { domain: 'team', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' },
              ],
              initialGroups: [groupEpoch(group, k1, 1, [p1.publicKey])],
            });
            const lb = await sealGroupLockbox({
              logId: genesis.logId, group, epoch: 1, epochKey: k1,
              recipientPublicKeyHex: member.publicKeyHex, recipientWrapPublicKey: member.wrapPublicKey, pseudonymSeed: p1.seed,
            });
            await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: member.publicKeyHex, role: 'writer', lockboxes: [lb] });

            const session = new LogSession({
              logId: genesis.logId, identity: member, host: api, domains: genesis.domains, programs: [notesProg],
              initialBindings: [
                { domain: 'feed', topic: 'feed', programHash: notesProg.hash, initialState: [] },
                { domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] },
              ],
              hideMetadata: true,
            });
            const booted = await session.bootFromHost();
            await session.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text: 'hello-from-node-fallback-ui' }, authorTimeMs: 1_700_000_050_000 });
            await session.syncWithHost();
            const pulled = await api.pullAfter(genesis.logId, 'feed', 0);
            const bundle = await api.proveGroupEpoch(genesis.logId, group, 1);
            const proofValid = proofHolds(genesis, group, 1, bundle);

            document.getElementById('node-tier').textContent = cap.tier;
            document.getElementById('node-proof').textContent = String(proofValid);
            document.getElementById('node-lockbox').textContent = String(booted.unwrappedLockboxCount === 1);
            document.getElementById('node-pulled').textContent = String(pulled.entries.length);
            return {
              tier: cap.tier,
              proofValid,
              unwrappedLockboxes: booted.unwrappedLockboxCount,
              pulledCount: pulled.entries.length,
            };
          },
        };
        window.__uxReady = true;
      `,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    alias: {
      '@tendriller/kit/helpers/router': resolve('dist/kit/helpers/router.mjs'),
    },
  });
  cachedUnifiedUxBundle = res.outputFiles[0]!.text;
  return cachedUnifiedUxBundle;
}

const UX_HTML = `<!doctype html><html><body>
<h1>Unified Full-Stack UX</h1>
<div id="route-info"></div>
<div id="child-rows"></div>
<div id="child-fts"></div>
<div id="paranoid-status"></div>
<div id="node-tier"></div>
<div id="node-proof"></div>
<div id="node-lockbox"></div>
<div id="node-pulled"></div>
<script type="module" src="./ux.mjs"></script>
</body></html>`;

test.describe('Full-Stack Unified UX E2E (Clean Fork, #~branch, Paranoid, Atomic Upgrade, Multi-Log, Node Fallback Browser UX)', () => {
  test('browser UI clean-fork byte privacy, confidential #~<branch> routing preservation, and Paranoid subject:device downgrade guard + hidden authorTime', async ({ page, context }) => {
    test.setTimeout(90_000);
    const handle = await createPage();
    try {
      await signInFixture(context);
      await claim(context, handle);
      const [uxJs, jetWasm, sqliteWasm, qjsWasm] = await Promise.all([
        buildUnifiedUxBundle(),
        readFile(resolve('node_modules/@chronolog/peer-session/wasm/authority-jet.wasm')),
        readFile(resolve('node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm')),
        readFile(resolve('node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm')),
      ]);
      await publishFiles(handle, {
        'index.html': { type: 'text/html', body: UX_HTML },
        'ux.mjs': { type: 'text/javascript', body: uxJs },
        'authority-jet.wasm': { type: 'application/wasm', body: jetWasm },
        'sqlite-cas.wasm': { type: 'application/wasm', body: sqliteWasm },
        'quickjs.wasm': { type: 'application/wasm', body: qjsWasm },
      });

      await openClaimed(page, handle);
      await page.waitForFunction(() => (window as any).__uxReady === true, { timeout: 30_000 });

      // 1. Confidential branch routing (`#~confidential/...`) must preserve branch prefix across navigation & reload!
      await page.evaluate(() => { location.hash = '#~confidential/overview'; });
      await page.waitForTimeout(50);
      const nav = await page.evaluate(() => (window as any).__uxApi.navigate('/detail/42'));
      expect(nav.branch).toBe('confidential');
      expect(nav.hash).toContain('#~confidential/detail/42');
      await page.reload();
      await page.waitForFunction(() => (window as any).__uxReady === true, { timeout: 30_000 });
      const afterReload = JSON.parse((await page.locator('#route-info').textContent()) || '{}');
      expect(afterReload.branch).toBe('confidential');
      expect(afterReload.path).toBe('/detail/42');

      // 2. Clean fork UI + Paranoid subject:'device' + hidden authorTime
      const res = await page.evaluate(() => (window as any).__uxApi.runCleanForkAndParanoidUi(undefined));
      expect(res.leakedNodes).toBe(0);
      expect(res.childRows).toEqual([[2, 'RETAINED_UI_ROW_5544_PUBLIC']]);
      expect(res.childFts).toEqual([['RETAINED_UI_ROW_5544_PUBLIC']]);
      await expect(page.locator('#child-rows')).toContainText('RETAINED_UI_ROW_5544_PUBLIC');
      await expect(page.locator('#child-fts')).toContainText('RETAINED_UI_ROW_5544_PUBLIC');

      expect(res.agentCanDowngrade).toBe(false);
      expect(res.deviceCanDowngrade).toBe(true);
      expect(res.pushedCount).toBe(1);
      expect(res.pulledCount).toBe(1);
    } finally {
      await deletePage(handle);
    }
  });

  test('atomic in-app reducer+schema upgrade (verify rollback + v1->v2 activation) and two-log 2PC/Saga coordination across live Worker DO pages in Chromium', async ({ page, context }) => {
    test.setTimeout(90_000);
    const pageA = await createPage();
    const pageB = await createPage();
    try {
      await signInFixture(context);
      await claim(context, pageA);
      await claim(context, pageB);
      const uxJs = await buildUnifiedUxBundle();
      await publishFiles(pageA, {
        'index.html': { type: 'text/html', body: UX_HTML },
        'ux.mjs': { type: 'text/javascript', body: uxJs },
      });
      await publishFiles(pageB, {
        'index.html': { type: 'text/html', body: UX_HTML },
        'ux.mjs': { type: 'text/javascript', body: uxJs },
      });

      await openClaimed(page, pageA);
      await page.waitForFunction(() => (window as any).__uxReady === true, { timeout: 30_000 });

      // Open Page B on its own isolated origin to produce a signed Worker DO group-epoch Prolly proof,
      // then relay that proof into Page A for independent pure-JS Prolly verification!
      const pageBTab = await context.newPage();
      await openClaimed(pageBTab, pageB);
      await pageBTab.waitForFunction(() => (window as any).__uxReady === true, { timeout: 30_000 });
      const relayedBundleWireB: string = await pageBTab.evaluate(
        () => (window as any).__uxApi.proveOwnGroupEpoch(undefined),
      );
      await pageBTab.close();

      const res = await page.evaluate(
        ({ wireB }) => (window as any).__uxApi.runAtomicUpgradeAndMultiLog(undefined, wireB),
        { wireB: relayedBundleWireB },
      );

      // Failed upgrade rolled back cleanly (binding & state untouched!)
      expect(res.badOutcome).toBe('rejected');
      expect(res.bindingAfterBad).toBe('1'.repeat(64));
      expect(res.stateAfterBad).toEqual({ version: 1, total: 15 });

      // Valid upgrade activated atomically and subsequent v2 command ran against migrated state
      expect(res.goodOutcome).toBe('accepted');
      expect(res.finalBinding).toBe('3'.repeat(64));
      expect(res.finalState).toEqual({ version: 2, total: 135, ops: 1 });

      // Cross-log Prolly proofs verified from both live Worker DO pages
      expect(res.proofAValid).toBe(true);
      expect(res.proofBValid).toBe(true);
      expect(res.crossProofRefused).toBe(true);

      // 2PC commit at exact deadline K and abort past K releasing reservations
      expect(res.txOkOutcome).toBe('committed');
      expect(res.txLateOutcome).toBe('aborted');
      expect(res.lateReservedAfterAbort).toBe(0);

      // Cross-Clock Saga idempotent duplicate handling + compensation
      expect(res.dupEffectsCount).toBe(0);
      expect(res.compEffects).toEqual(['x1']);
      expect(res.sagaStatus).toBe('compensated');
    } finally {
      await deletePage(pageA);
      await deletePage(pageB);
    }
  });

  test('real Chromium SPA operates end-to-end directly against standalone Node 22+ Log Service (1-RTT boot, ML-KEM lockbox, Prolly proof, signed submit/pull)', async ({ page }) => {
    test.setTimeout(90_000);
    const uxJs = await buildUnifiedUxBundle();
    const nodeLogServer = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });

    // Serve the browser SPA on the same local origin proxy so Chromium talks directly to the live Node fallback server!
    const appServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/' || url.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(UX_HTML);
        return;
      }
      if (url.pathname === '/ux.mjs') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(uxJs);
        return;
      }
      if (url.pathname.startsWith('/log/')) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const upstream = await fetch(`${nodeLogServer.url}${url.pathname}${url.search}`, {
          method: req.method,
          headers: req.headers['content-type'] ? { 'Content-Type': String(req.headers['content-type']) } : undefined,
          body,
        });
        res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await upstream.arrayBuffer()));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>(resolveListen => appServer.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = appServer.address() as { port: number };
    const appOrigin = `http://127.0.0.1:${addr.port}`;

    try {
      await page.goto(appOrigin);
      await page.waitForFunction(() => (window as any).__uxReady === true, { timeout: 30_000 });
      const res = await page.evaluate(origin => (window as any).__uxApi.runNodeFallbackAppFlow(origin), appOrigin);
      expect(res.tier).toBe('node-service');
      expect(res.proofValid).toBe(true);
      expect(res.unwrappedLockboxes).toBe(1);
      expect(res.pulledCount).toBe(1);
      await expect(page.locator('#node-tier')).toHaveText('node-service');
      await expect(page.locator('#node-proof')).toHaveText('true');
      await expect(page.locator('#node-lockbox')).toHaveText('true');
      await expect(page.locator('#node-pulled')).toHaveText('1');
    } finally {
      await new Promise<void>(resolveClose => appServer.close(() => resolveClose()));
      await nodeLogServer.close();
    }
  });
});
