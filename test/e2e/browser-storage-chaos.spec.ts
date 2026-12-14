// Real-Chromium network chaos E2E test: two Chromium contexts on one page log
// (`@chronolog/peer-session/log-service`), one offline across a member removal and epoch
// rotation; the offline writer rewraps and both converge.
import { test, expect } from '@playwright/test';
import { build } from '../../scripts/lib/esbuild.mjs';
import { claim, createPage, deletePage, localPageUrl, openClaimed, publishFiles, signInFixture } from './local-helpers';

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
          domains: [{ domain: 'app', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes'] }],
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

      // Bob reconnects and syncs before reading his notices, so he still holds only epoch 1: the service
      // refuses his epoch-1 writes, he takes the epoch-2 lockbox, rewraps the same signed facts and pushes
      // them. (A device that reads the rotation notice first seals its offline writes under epoch 2 at once.)
      // The rotation notice then refreshes his subscription's tags for epoch 2.
      await bobCtx.setOffline(false);
      const bob = await bobPage.evaluate(async () => {
        const session = (window as any).__bob;
        session.setOnline(true);
        const sync = await session.syncWithHost();
        const notices = await session.pollAndVerifyNotices();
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
      expect(carolCheck.rejectedCodes.length).toBeGreaterThanOrEqual(1);
      // Carol reads none of Alice and Bob's 6 epoch-2 notes. Her own write does not show either: the
      // authority she booted from says she was removed, so her fold leaves it out, and the service
      // refused it for good (no ghost note only she sees)
      expect(carolCheck.visibleNotes).toEqual([]);
    } finally {
      if (bobCtx) await bobCtx.close();
      await aliceCtx.close();
      await deletePage(handle);
    }
  });
});
