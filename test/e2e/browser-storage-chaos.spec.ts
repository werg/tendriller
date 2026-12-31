// Real-Chromium network chaos E2E test: two Chromium contexts on one page log
// (`@chronolog/peer-session/log-service`), one offline across a member removal and epoch
// rotation; the offline writer rewraps and both converge.
import { test, expect } from '@playwright/test';
import { build } from '../../scripts/lib/esbuild.ts';
import { claim, createPage, deletePage, localPageUrl, openClaimed, publishFiles, signInFixture } from './local-helpers';

let cachedLogBundle: string | null = null;
/** `@chronolog/peer-session/log-service` for the page, as `window.__log`. */
async function buildLogBundle(): Promise<string> {
  cachedLogBundle ??= (await build({
    stdin: {
      contents: `import * as log from '@chronolog/peer-session/log-service'; import { preloadMLDSA65, preloadRights, preloadStateTree } from '@chronolog/peer-session'; window.__log = log; Promise.all([preloadMLDSA65(), preloadStateTree(), preloadRights()]).then(() => { window.__logReady = true; });`,
      resolveDir: process.cwd(),
      loader: 'js',
    },
    // One file: without the compiler that only builds programs, and without the proof kernels, which
    // a page loads on demand and nothing here proves or checks. With them inlined the file comes past
    // the largest a release may hold.
    bundle: true, minify: true, external: ['binaryen', './wasm-native-*'], write: false, format: 'esm', platform: 'browser', target: 'es2022',
  })).outputFiles[0]!.text;
  return cachedLogBundle;
}

test.describe('Real-Chromium Offline Partition Chaos', () => {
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
      await alicePage.waitForFunction(() => (window as unknown as { __logReady?: boolean }).__logReady === true, { timeout: 30_000 });

      // Bob is an independent context (its offline switch leaves Alice online) signed in to the same page
      bobCtx = await browser.newContext({ ignoreHTTPSErrors: true, storageState: await aliceCtx.storageState() });
      const bobPage = await bobCtx.newPage();
      await bobPage.goto(localPageUrl(handle));
      await bobPage.waitForFunction(() => (window as unknown as { __logReady?: boolean }).__logReady === true, { timeout: 30_000 });

      // Alice opens the page log with one group and admits Bob and Carol with their epoch-1 lockboxes
      type LogModule = typeof import('@chronolog/peer-session/log-service');
      type ChaosWindow = {
        __log: LogModule;
        __bob: InstanceType<LogModule['LogSession']>;
        __alice: InstanceType<LogModule['LogSession']>;
        __state: {
          api: ReturnType<LogModule['connectLogService']>;
          alice: ReturnType<LogModule['createLogIdentity']>;
          group: string;
          key1: Uint8Array;
          genesis: Awaited<ReturnType<LogModule['createLog']>>;
          box: (who: ReturnType<LogModule['createLogIdentity']>, epochKey: Uint8Array) => ReturnType<LogModule['sealGroupLockbox']>;
        };
      };
      const setup = await alicePage.evaluate(async () => {
        const L = (window as unknown as ChaosWindow).__log;
        const api = L.connectLogService(`${location.origin}/_tendril/log`);
        const alice = L.createLogIdentity(), bob = L.createLogIdentity(), carol = L.createLogIdentity();
        const group = '2'.repeat(64);
        const key1 = L.generateEpochKey();
        const genesis = await L.createLog(api, {
          creator: alice,
          settings: { '/': { readers: { group } } },
          initialGroups: [L.groupEpoch(group, key1)],
        });
        const box = (who: ReturnType<LogModule['createLogIdentity']>, epochKey: Uint8Array) => L.sealGroupLockbox({
          logId: genesis.logId, group, epochKey, recipientHex: who.publicKeyHex, recipientWrapPublicKey: who.wrapPublicKey,
        });
        for (const who of [bob, carol]) {
          await L.admitPrincipal(api, genesis.logId, { admitter: alice, principalHex: who.publicKeyHex, role: 'writer', lockboxes: [await box(who, key1)] });
        }
        (window as unknown as ChaosWindow).__state = { api, alice, group, key1, genesis, box };
        return L.encodeLogWire({ genesis, bob, carol, group });
      });

      const program = `({ hash: 'b'.repeat(64), reduce: (s, _c, input) => ({ state: [...(Array.isArray(s) ? s : []), input] }) })`;
      // Bob boots, then goes offline and writes three epoch-1 notes
      await bobPage.evaluate(async ({ setup, program }) => {
        const L = (window as unknown as ChaosWindow).__log;
        const { genesis, bob } = L.decodeLogWire(setup) as { genesis: Awaited<ReturnType<LogModule['createLog']>>; bob: ReturnType<LogModule['createLogIdentity']> };
        const notes = (0, eval)(program);
        const session = new L.LogSession({
          logId: genesis.logId, identity: bob, host: L.connectLogService(`${location.origin}/_tendril/log`), genesis,
          programs: [notes], initialBindings: [{ topic: 'notes', programHash: notes.hash, initialState: [] }],
        });
        await session.bootFromHost();
        (window as unknown as ChaosWindow).__bob = session;
      }, { setup, program });
      await bobCtx.setOffline(true);
      const offline = await bobPage.evaluate(async () => {
        const session = (window as unknown as ChaosWindow).__bob;
        session.setOnline(false);
        for (let i = 0; i < 3; i++) await session.authorCommand({ topic: 'notes', command: 'add', input: { text: `bob-offline-${i}` }, authorTimeMs: Date.now() });
        return (await session.syncWithHost()).pushedCount;
      });
      expect(offline).toBe(0);

      // Meanwhile Alice removes Carol and starts epoch 2 (lockboxes for Alice and Bob), then writes three notes
      const alice = await alicePage.evaluate(async ({ setup, program }) => {
        const L = (window as unknown as ChaosWindow).__log;
        const { api, alice, group, genesis, box } = (window as unknown as ChaosWindow).__state;
        const { bob, carol } = L.decodeLogWire(setup) as { bob: ReturnType<LogModule['createLogIdentity']>; carol: ReturnType<LogModule['createLogIdentity']> };
        const key2 = L.generateEpochKey();
        const rotated = await L.removeDeviceAndRotateGroup(api, genesis.logId, {
          remover: alice, removedPrincipalHex: carol.publicKeyHex, next: L.groupEpoch(group, key2),
          newLockboxes: [await box(alice, key2), await box(bob, key2)],
        });
        const notes = (0, eval)(program);
        const session = new L.LogSession({
          logId: genesis.logId, identity: alice, host: api, genesis,
          programs: [notes], initialBindings: [{ topic: 'notes', programHash: notes.hash, initialState: [] }],
        });
        await session.bootFromHost();
        for (let i = 0; i < 3; i++) await session.authorCommand({ topic: 'notes', command: 'add', input: { text: `alice-online-${i}` }, authorTimeMs: Date.now() });
        const pushed = (await session.syncWithHost()).pushedCount;
        (window as unknown as ChaosWindow).__alice = session;
        return { rotated: typeof rotated.authorityTimeMs === 'number', pushed };
      }, { setup, program });
      expect(alice).toEqual({ rotated: true, pushed: 3 });

      // Bob reconnects and syncs: the service refuses his epoch-1 writes, he takes the epoch-2 lockbox,
      // rewraps the same signed facts and pushes them, then pulls Alice's epoch-2 notes.
      await bobCtx.setOffline(false);
      const bob = await bobPage.evaluate(async () => {
        const session = (window as unknown as ChaosWindow).__bob;
        session.setOnline(true);
        const sync = await session.syncWithHost();
        return {
          pushed: sync.pushedCount,
          rewrapped: session.rewrappedTotal,
          notes: (session.getEngine('/').getTopicState('notes') as { text: string }[]).map(n => n.text).sort(),
        };
      });
      expect(bob.pushed).toBe(3);
      expect(bob.rewrapped).toBe(3);
      expect(bob.notes).toHaveLength(6);

      const aliceNotes = await alicePage.evaluate(async () => {
        const session = (window as unknown as ChaosWindow).__alice;
        await session.syncWithHost();
        return (session.getEngine('/').getTopicState('notes') as { text: string }[]).map(n => n.text).sort();
      });
      expect(aliceNotes).toEqual(bob.notes);

      // Verify removed Carol cannot boot the private log, read epoch-2 notes, or push any new writes after removal!
      const carolCheck = await alicePage.evaluate(async ({ setup, program }) => {
        const L = (window as unknown as ChaosWindow).__log;
        const { genesis, carol } = L.decodeLogWire(setup) as { genesis: Awaited<ReturnType<LogModule['createLog']>>; carol: ReturnType<LogModule['createLogIdentity']> };
        const notes = (0, eval)(program);
        const carolSession = new L.LogSession({
          logId: genesis.logId, identity: carol, host: L.connectLogService(`${location.origin}/_tendril/log`), genesis,
          programs: [notes], initialBindings: [{ topic: 'notes', programHash: notes.hash, initialState: [] }],
        });
        let bootError: string | null = null;
        try { await carolSession.bootFromHost(); } catch (err: unknown) { bootError = String(err instanceof Error ? err.message : err); }
        let pushError: string | null = null;
        let pushed = 0;
        let rejectedCodes: string[] = [];
        try {
          await carolSession.authorCommand({ topic: 'notes', command: 'add', input: { text: 'carol-intrusion' }, authorTimeMs: Date.now() });
          const synced = await carolSession.syncWithHost();
          pushed = synced.pushedCount;
          rejectedCodes = synced.rejected.map((r: { code: string }) => r.code);
        } catch (err: unknown) {
          pushError = String(err instanceof Error ? err.message : err);
        }
        const visibleNotes = (carolSession.getEngine('/')?.getTopicState('notes') as { text: string }[] | undefined)?.map(n => n.text) ?? [];
        return { bootError, pushError, pushed, rejectedCodes, visibleNotes };
      }, { setup, program });
      expect(carolCheck.bootError).toMatch(/LOG_PRIVATE/);
      expect(carolCheck.pushed).toBe(0);
      expect(Boolean(carolCheck.pushError) || carolCheck.rejectedCodes.length >= 1).toBe(true);
      // Carol reads none of Alice and Bob's 6 epoch-2 notes.
      expect(carolCheck.visibleNotes.filter((t: string) => t.startsWith('alice-') || t.startsWith('bob-'))).toEqual([]);
    } finally {
      if (bobCtx) await bobCtx.close();
      await aliceCtx.close();
      await deletePage(handle);
    }
  });
});
