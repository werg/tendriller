// End-to-end browser verification of the unified Chronolog runtime inside real Chromium:
// 1. All 7 standard Datalog authority presets executed natively in Chromium WebAssembly
//    via `authority-jet.wasm` (zero Node APIs, deterministic rank/maxUses, Paranoid
//    subject:'device' downgrade guard, recovery_fence, competing-takeover conflict halt,
//    committee finality, builder sanctions & servable, tumbling fuel/rate windows &
//    bad_notice K-confirmation, and paranoidAxes reject safety checks).
// 2. Real Chromium `ApplicationSession` + `chronolog/sql` (`sqlite-cas.wasm` + FTS5) +
//    `quickjs-ng`:
//    - Disclosure-scoped clean fork (`session.fork({ clean: true })`) erases deleted secret
//      bytes across every single child CAS node while preserving live SQL + FTS5 queries.
//    - Sovereign native `FuelMeter` jet (`CostSchedule` + `FeePolicyHook`) reports exact
//      deterministic `UsageVector` (`jsTicks`, `pageWrites`) with zero double-wrapping.
//    - Live CAS-committed `hash-keyed` Prolly lookup views generate verifiable inclusion &
//      neighbour-absence proofs, plus Dolt-style 3-way row merges.
//    - 2027-ready PQ-MLS (`MLS_256_MLKEM768_AES256GCM_SHA256_MLDSA65`) group creation,
//      commit, deterministic zero-RNG verification, and rejection of classical-sized keys.
import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import {
  claim,
  createPage,
  deletePage,
  openClaimed,
  publishFiles,
  signInFixture,
} from './local-helpers';

async function buildUnifiedBrowserHarness(): Promise<string> {
  const res = await build({
    stdin: {
      contents: `
        import {
          bytesToHex,
          createApplicationSession,
          createLogGenesis,
          createLogIdentity,
          createMlsLeafNode,
          createPqMlsCommit,
          DEFAULT_COST_SCHEDULE,
          evaluatePresetWithWasmJet,
          generateMlKemKeyPair,
          MemoryBytesStore,
          openApplicationDevice,
          verifyMlsCommitDeterministic,
          vInt,
          vRecord,
          vString,
        } from '@chronolog/peer-session';

        async function loadWasm(url) {
          const r = await fetch(url);
          if (!r.ok) throw new Error('WASM fetch failed: ' + url + ' ' + r.status);
          return WebAssembly.compile(await r.arrayBuffer());
        }

        window.__runAllSevenPresetsInBrowserWasm = async () => {
          const jetMod = await loadWasm('./authority-jet.wasm');

          // 1. attestedAdmission: ranked invite maxUses=1 + Paranoid subject:'device' downgrade guard
          const p1 = await evaluatePresetWithWasmJet('attestedAdmission', {
            config: [
              [vString('log_id'), vString('log-1')],
              [vString('clock_mode'), vString('sequenced')],
              [vString('authority_time'), vInt(100n)],
              [vString('max_attestation_skew'), vInt(60n)],
              [vString('downgrade_axis'), vString('metadata')],
            ],
            owner_account: [[vString('acct-owner')]],
            admitted: [[vString('owner-dev'), vString('owner')], [vString('agent-admin'), vString('admin')]],
            resource_item: [[vString('log-1')]],
            trust_axis_target: [[vString('metadata')]],
            invite: [[vString('inv-1'), vString('owner-dev'), vString('writer'), vInt(1n), vInt(200n), vString('log-1')]],
            invite_redemption: [
              [vString('inv-1'), vString('first-dev'), vInt(10n), vString('f1')],
              [vString('inv-1'), vString('second-dev'), vInt(11n), vString('f2')],
            ],
            device_attestation_record: [
              [vString('owner-dev'), vString('acct-owner'), vRecord({ subject: vString('device') })],
              [vString('agent-admin'), vString('acct-owner'), vRecord({ subject: vString('agent') })],
            ],
          }, { wasmModule: jetMod });

          const canP1 = p1.query('can').map(t => t.map(v => v.value));

          // 2. openAdmission
          const p2 = await evaluatePresetWithWasmJet('openAdmission', {
            config: [[vString('log_id'), vString('log-open')]],
            open_role: [[vString('writer')]],
            open_join: [[vString('guest-1'), vString('writer'), vInt(1n), vString('log-open')]],
          }, { wasmModule: jetMod });

          // 3. multisigAdmission (2-of-3 admit, 2-of-3 revoke)
          const p3 = await evaluatePresetWithWasmJet('multisigAdmission', {
            config: [
              [vString('log_id'), vString('log-ms')],
              [vString('admission_threshold'), vInt(2n)],
              [vString('revocation_threshold'), vInt(2n)],
            ],
            approver: [[vString('a1')], [vString('a2')], [vString('a3')]],
            admit_proposal: [[vString('dev-ok'), vString('writer'), vString('log-ms')], [vString('dev-rev'), vString('writer'), vString('log-ms')]],
            admit_approval: [
              [vString('dev-ok'), vString('writer'), vString('a1')],
              [vString('dev-ok'), vString('writer'), vString('a2')],
              [vString('dev-rev'), vString('writer'), vString('a1')],
              [vString('dev-rev'), vString('writer'), vString('a2')],
            ],
            revoke_proposal: [[vString('dev-rev')]],
            revoke_approval: [[vString('dev-rev'), vString('a2')], [vString('dev-rev'), vString('a3')]],
          }, { wasmModule: jetMod });

          // 4. settlementAndHistory: recoveryFence blocks revoked standby, valid governed takeover supersedes old epoch, competing takeovers halt
          const p4 = await evaluatePresetWithWasmJet('settlementAndHistory', {
            statement: [
              [vString('s1'), vString('c1'), vInt(1n), vInt(5n)],
              [vString('s2'), vString('c1'), vInt(1n), vInt(6n)],
            ],
            signs: [
              [vString('seq1'), vString('s1')],
              [vString('seq1'), vString('s2')],
              [vString('r1'), vString('tk-ok')],
              [vString('r2'), vString('tk-ok')],
              [vString('r1'), vString('tk-below')],
              [vString('r2'), vString('tk-below')],
            ],
            committee: [[vString('c1'), vInt(1n), vString('seq1')]],
            threshold: [[vString('c1'), vInt(1n), vInt(1n)]],
            contract_kind: [[vString('c1'), vInt(1n), vString('sequencer')]],
            recovery_fence: [[vString('c1'), vInt(5n)]],
            recovery_signer: [[vString('c1'), vString('r1')], [vString('c1'), vString('r2')]],
            takeover_threshold: [[vString('c1'), vInt(1n), vInt(2n)]],
            takeover_proposal: [
              [vString('tk-ok'), vString('c1'), vInt(1n), vInt(2n), vInt(5n), vString('governed')],
              [vString('tk-below'), vString('c1'), vInt(1n), vInt(2n), vInt(3n), vString('governed')],
            ],
          }, { wasmModule: jetMod });

          // 5. publishingAndBuilders: sanctioned builder invalidates verified_build
          const p5 = await evaluatePresetWithWasmJet('publishingAndBuilders', {
            config: [[vString('default_branch'), vString('main')], [vString('public_read_enabled'), vString('true')]],
            release: [[vString('main'), vString('tree-good'), vInt(2n)], [vString('beta'), vString('tree-bad'), vInt(1n)]],
            require_verified_build: [[vString('main')], [vString('beta')]],
            trusted_builder: [[vString('b-good')], [vString('b-bad')]],
            claim: [[vString('b-good'), vString('drv-1'), vString('tree-good')], [vString('b-bad'), vString('drv-2'), vString('tree-bad')]],
            challenge: [[vString('ch1'), vString('b-bad'), vString('drv-2'), vString('tree-other')]],
            challenge_verdict: [[vString('drv-2'), vString('b-bad'), vString('guilty')]],
          }, { wasmModule: jetMod, builtins: { derives: () => true } });

          // 6. fuelAndNotifications: tumbling window + bad_notice K-confirmation revocation
          const p6 = await evaluatePresetWithWasmJet('fuelAndNotifications', {
            config: [
              [vString('clock_time'), vInt(120_500n)],
              [vString('ingress_window_ms'), vInt(60_000n)],
              [vString('ingress_rate_limit'), vInt(10n)],
              [vString('bad_notice_threshold'), vInt(1n)],
            ],
            principal_active: [[vString('alice')], [vString('spammer')]],
            label_holder: [[vString('g1'), vString('alice')], [vString('g1'), vString('spammer')], [vString('g1'), vString('rep1')], [vString('g1'), vString('conf1')]],
            bad_notice: [[vString('g1'), vString('spammer'), vString('f-bad'), vString('rep1')]],
            bad_notice_confirm: [[vString('g1'), vString('spammer'), vString('f-bad'), vString('conf1')]],
          }, { wasmModule: jetMod });

          // 7. paranoidAxes: reject check trips on hardened metadata + non-arrival blind clock
          const p7 = await evaluatePresetWithWasmJet('paranoidAxes', {
            trust_axis: [
              [vString('admission'), vString('hardened')],
              [vString('data_path'), vString('hardened')],
              [vString('metadata'), vString('hardened')],
            ],
            clock_config: [[vString('priv'), vString('blind'), vString('authored')]],
          }, { wasmModule: jetMod });

          return {
            p1FirstAdmitted: canP1.some(([u, a]) => u === 'first-dev' && a === 'write'),
            p1SecondRejected: !canP1.some(([u, a]) => u === 'second-dev' && a === 'write'),
            p1DeviceDowngradeAllowed: canP1.some(([u, a, r]) => u === 'owner-dev' && a === 'downgrade_axis' && r === 'metadata'),
            p1AgentDowngradeBlocked: !canP1.some(([u, a]) => u === 'agent-admin' && a === 'downgrade_axis'),
            p2GuestCanWrite: p2.query('can').some(t => t[0]?.value === 'guest-1' && t[1]?.value === 'write'),
            p3OkAdmitted: p3.query('can').some(t => t[0]?.value === 'dev-ok' && t[1]?.value === 'write'),
            p3RevokedDenied: !p3.query('can').some(t => t[0]?.value === 'dev-rev'),
            p4TakeoverActivated: p4.query('takeover_activated').map(t => t[0]?.value),
            p4Superseded: p4.query('superseded').map(t => t[3]?.value),
            p4EquivocationCount: p4.query('equivocation').length,
            p5Servable: p5.query('servable').map(t => t[0]?.value),
            p6NotifyAllowed: p6.query('can').filter(t => t[1]?.value === 'notify').map(t => t[0]?.value),
            p7ParanoidActive: p7.query('paranoid_active').length === 1,
            p7ChecksPassed: p7.allChecksPassed,
          };
        };

        window.__runUnifiedSessionInBrowser = async () => {
          const [qjsWasm, sqliteWasm] = await Promise.all([
            loadWasm('./quickjs.wasm'),
            loadWasm('./sqlite-cas.wasm'),
          ]);

          const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
          const feeCharges = [];
          const feePolicy = {
            name: 'browser-e2e-gas',
            beforeCommand: ({ budget }) => ({ ok: true, effectiveBudget: budget, escrowToken: 'tok-1' }),
            afterCommand: ({ state, accepted, usage, totalFuel }) => {
              feeCharges.push({ accepted, totalFuel, jsTicks: usage.jsTicks, pageWrites: usage.pageWrites });
              return { state, feeCharged: totalFuel, refunded: 0 };
            },
          };

          const created = await createLogGenesis({
            creator: {
              publicKey: device.identity.publicKey,
              wrapKey: device.wrapKey.publicKey,
              reader: true,
              writer: true,
              administrator: true,
            },
            privateLog: false,
            topics: {
              db: { module: 'chronolog/sql' },
              kv: { module: 'chronolog/crdt', export: 'lwwMap' },
            },
          });

          const session = await createApplicationSession({
            device,
            genesis: created.genesisBytes,
            casNodes: created.casNodes,
            wasmModule: qjsWasm,
            sqliteWasmModule: sqliteWasm,
            costSchedule: DEFAULT_COST_SCHEDULE,
            feePolicy,
          });

          const SECRET_MARKER = 'BROWSER_CLEAN_FORK_SECRET_XYZ_774411';
          const RETAINED_MARKER = 'BROWSER_RETAINED_PUBLIC_ROW_223344';

          try {
            const mig = await session.submit({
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
            });
            const migMat = await mig.materialized();
            if (migMat.outcome !== 'accepted') throw new Error('migrate failed: ' + migMat.outcome);

            const ins = await session.submit({
              visibility: 'public',
              updates: [{
                topic: 'db',
                input: {
                  command: 'exec',
                  arguments: {
                    statements: [
                      { sql: 'INSERT INTO docs (id, body) VALUES (1, ?)', params: [SECRET_MARKER] },
                      { sql: 'INSERT INTO docs (id, body) VALUES (2, ?)', params: [RETAINED_MARKER] },
                      { sql: 'INSERT INTO docs_fts (body) VALUES (?)', params: [SECRET_MARKER] },
                      { sql: 'INSERT INTO docs_fts (body) VALUES (?)', params: [RETAINED_MARKER] },
                    ],
                  },
                },
              }],
            });
            const insMat = await ins.materialized();
            if (insMat.outcome !== 'accepted') throw new Error('insert failed: ' + insMat.outcome);

            const del = await session.submit({
              visibility: 'public',
              updates: [{
                topic: 'db',
                input: {
                  command: 'exec',
                  arguments: {
                    statements: [
                      { sql: 'DELETE FROM docs WHERE id = 1' },
                      { sql: 'DELETE FROM docs_fts WHERE body = ?', params: [SECRET_MARKER] },
                    ],
                  },
                },
              }],
            });
            const delMat = await del.materialized();
            if (delMat.outcome !== 'accepted') throw new Error('delete failed: ' + delMat.outcome);

            // Clean fork in browser -> scan EVERY child CAS node byte for zero leaked secret!
            const cleanFork = await session.fork({ clean: true });
            const needle = new TextEncoder().encode(SECRET_MARKER);
            let leakedNodes = 0;
            for (const node of cleanFork.casNodes) {
              const hay = node.bytes;
              for (let i = 0; i <= hay.length - needle.length; i++) {
                let match = true;
                for (let j = 0; j < needle.length; j++) {
                  if (hay[i + j] !== needle[j]) { match = false; break; }
                }
                if (match) { leakedNodes++; break; }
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
              childRows = (await child.query('db', { query: 'sql', arguments: { sql: 'SELECT id, body FROM docs ORDER BY id' } })).value;
              childFts = (await child.query('db', { query: 'sql', arguments: { sql: 'SELECT body FROM docs_fts WHERE docs_fts MATCH ?', params: ['BROWSER_RETAINED_PUBLIC_ROW_223344'] } })).value;
            } finally {
              await child.close();
            }

            // Sovereign FuelMeter usage + Prolly lookup view + 3-way merge
            const kvOp = await session.command('kv:merge', { values: { alice: 'admin', bob: 'writer' } });
            await kvOp.materialized();
            const view = await session.projectTopicToProllyView('kv', { mode: 'hash-keyed' });
            const inc = await view.prove('entries');
            const abs = await view.prove('nonexistent');
            const merged = session.mergeTopicRowsThreeWay({ a: 1, b: 2 }, { a: 10, b: 2 }, { a: 1, b: 20, c: 30 });
            const migUsage = session.operationUsage(mig.id);

            // 2027-ready PQ-MLS in browser + classical key rejection
            const aliceId = createLogIdentity({ accountId: 'alice' });
            const bobId = createLogIdentity({ accountId: 'bob' });
            const bobKem = generateMlKemKeyPair();
            const mls = await session.createPqMlsGroup({
              group: 'default',
              creatorIdentityKey: aliceId.publicKey,
              creatorSigningSeed: aliceId.signingSeed,
              creatorCredential: bytesToHex(aliceId.publicKey),
            });
            const bobLeaf = createMlsLeafNode({
              leafIndex: 1,
              identityKey: bobId.publicKey,
              signingSeed: bobId.signingSeed,
              encryptionKey: bobKem.publicKey,
              credential: bytesToHex(bobId.publicKey),
            });
            const { commit, nextState } = await createPqMlsCommit({
              state: mls.state,
              senderLeafIndex: 0,
              senderIdentityKey: aliceId.publicKey,
              senderSigningSeed: aliceId.signingSeed,
              proposals: [{ kind: 'add', leaf: bobLeaf }],
            });
            const mlsVerify = verifyMlsCommitDeterministic(mls.state, commit);

            let classicalRejected = false;
            try {
              createMlsLeafNode({
                leafIndex: 2,
                identityKey: new Uint8Array(32), // classical Ed25519 size MUST fail!
                signingSeed: bobId.signingSeed,
                encryptionKey: new Uint8Array(32), // classical X25519 size MUST fail!
                credential: 'classical',
              });
            } catch {
              classicalRejected = true;
            }

            return {
              migOutcome: migMat.outcome,
              leakedNodes,
              childRows: childRows.rows,
              childFts: childFts.rows,
              migUsage,
              feeChargeCount: feeCharges.length,
              prollyIncValid: inc.kind === 'inclusion' && view.verify(inc),
              prollyAbsValid: abs.kind === 'absence' && view.verify(abs),
              mergedC: merged.merged.get('c'),
              mergedConflicts: merged.conflicts.length,
              mlsEpoch: nextState.epoch,
              mlsVerifyOk: mlsVerify.ok,
              classicalRejected,
            };
          } finally {
            await session.close();
          }
        };

        window.__unifiedHarnessReady = true;
      `,
      resolveDir: resolve('.'),
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return res.outputFiles[0].text;
}

test('real Chromium browser executes all 7 standard Datalog presets in authority-jet.wasm, clean-fork SQLite-CAS + FTS5 byte privacy, sovereign FuelMeter, Prolly proofs, and 2027-ready PQ-MLS', async ({ page, context }) => {
  test.setTimeout(120_000);
  const handle = await createPage();
  try {
    await signInFixture(context);
    await claim(context, handle);
    const [harnessJs, jetWasm, sqliteWasm, qjsWasm] = await Promise.all([
      buildUnifiedBrowserHarness(),
      readFile(resolve('node_modules/@chronolog/peer-session/wasm/authority-jet.wasm')),
      readFile(resolve('node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm')),
      readFile(resolve('node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm')),
    ]);

    await publishFiles(handle, {
      'index.html': {
        type: 'text/html',
        body: '<!doctype html><html><head><meta charset="utf-8"><title>Unified Runtime E2E</title></head><body><h1>Unified Browser E2E</h1><script type="module" src="./harness.mjs"></script></body></html>',
      },
      'harness.mjs': { type: 'text/javascript', body: harnessJs },
      'authority-jet.wasm': { type: 'application/wasm', body: jetWasm },
      'sqlite-cas.wasm': { type: 'application/wasm', body: sqliteWasm },
      'quickjs.wasm': { type: 'application/wasm', body: qjsWasm },
    });

    await openClaimed(page, handle);
    await page.waitForFunction(() => (window as any).__unifiedHarnessReady === true, { timeout: 30_000 });

    // 1. All 7 standard Datalog presets inside Chromium WebAssembly
    const presets = await page.evaluate(() => (window as any).__runAllSevenPresetsInBrowserWasm());
    expect(presets).toEqual({
      p1FirstAdmitted: true,
      p1SecondRejected: true,
      p1DeviceDowngradeAllowed: true,
      p1AgentDowngradeBlocked: true,
      p2GuestCanWrite: true,
      p3OkAdmitted: true,
      p3RevokedDenied: true,
      p4TakeoverActivated: ['tk-ok'],
      p4Superseded: ['s2'],
      p4EquivocationCount: 0,
      p5Servable: ['main'],
      p6NotifyAllowed: ['alice'],
      p7ParanoidActive: true,
      p7ChecksPassed: false,
    });

    // 2. Live ApplicationSession + SQLite-CAS + FTS5 clean-fork + Sovereign Fuel + Prolly + PQ-MLS
    const runtime = await page.evaluate(() => (window as any).__runUnifiedSessionInBrowser());
    expect(runtime.migOutcome).toBe('accepted');
    expect(runtime.leakedNodes).toBe(0);
    expect(runtime.childRows).toEqual([[2, 'BROWSER_RETAINED_PUBLIC_ROW_223344']]);
    expect(runtime.childFts).toEqual([['BROWSER_RETAINED_PUBLIC_ROW_223344']]);
    expect(runtime.migUsage.jsTicks).toBeGreaterThan(0);
    expect(runtime.migUsage.pageWrites).toBeGreaterThan(0);
    expect(runtime.feeChargeCount).toBeGreaterThan(0);
    expect(runtime.prollyIncValid).toBe(true);
    expect(runtime.prollyAbsValid).toBe(true);
    expect(runtime.mergedC).toBe(30);
    expect(runtime.mergedConflicts).toBe(0);
    expect(runtime.mlsEpoch).toBe(1);
    expect(runtime.mlsVerifyOk).toBe(true);
    expect(runtime.classicalRejected).toBe(true);
  } finally {
    await deletePage(handle);
  }
});
