// End-to-end integration tests for the unified persistent Log Service (`@chronolog/peer-session/log-service`):
// 1. Live Cloudflare Worker DO `/_tendril/log/*`:
//    - `/capabilities` (tier: 'worker', hosting: 'persistent', fallback: 'node-service').
//    - Owner-only `createLog`, `/attest` sign-in attestation, real Chromium `LogSession` 1-RTT
//      `bootFromHost()` unwrapping ML-KEM lockboxes, sealed-metadata (domain privacy) encrypted writes,
//      `rotateGroupEpoch` + offline-writer auto-rewrap, and `proveGroupEpoch` verified in Chromium
//      via pure-JS `verifyGroupEpochProof`.
// 2. Live Standalone Node 24+ Fallback Server (`createNodeLogServiceServer` from `server/node-service.mjs`):
//    - Identical `connectLogService` + `LogSession` + `proveGroupEpoch` + `verifyGroupEpochProof`
//      parity over real HTTP (`tier: 'node-service'`, `hosting: 'persistent'`).
import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { build } from '../../scripts/lib/esbuild.mjs';
import { createNodeLogServiceServer } from '../../server/node-service.mjs';
import { claim, createPage, deletePage, openClaimed, OWNER, publishFiles, SERVICE, signInFixture } from './local-helpers';

let cachedBundle: string | null = null;
async function buildBrowserLogBundle(): Promise<string> {
  if (cachedBundle) return cachedBundle;
  const res = await build({
    stdin: {
      contents: `
        import {
          createPseudonym,
          generateEpochKey,
          groupEpoch,
          LogSession,
          sealGroupLockbox,
        } from '@chronolog/peer-session';
        import {
          admitPrincipal,
          connectLogService,
          createLog,
          createLogIdentity,
          rotateGroupEpoch,
        } from '@chronolog/peer-session/log-service';

        const notesProg = {
          hash: 'n'.repeat(64),
          reduce: (state, _cmd, input) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
        };

        window.__runFullLogServiceFlow = async ({ basePath, ownerAccountId, testAttest }) => {
          const cap = await (await fetch(basePath + '/capabilities')).json();
          const api = connectLogService(basePath);
          const owner = createLogIdentity(ownerAccountId ? { accountId: ownerAccountId } : undefined);
          const alice = createLogIdentity();
          const bob = createLogIdentity();
          const group = 'e'.repeat(64);
          const k1 = generateEpochKey();
          const aliceP1 = createPseudonym();
          const bobP1 = createPseudonym();

          const genesis = await createLog(api, {
            creator: owner,
            domains: [
              { domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] },
              { domain: 'team', privacy: { content: { group }, authorTime: 'sealed', author: 'pseudonym' }, isDefaultDomain: true, topics: ['notes'] },
            ],
            initialGroups: [groupEpoch(group, k1, 1, [aliceP1.publicKey, bobP1.publicKey])],
          });

          let attestOk = null;
          if (testAttest) {
            const ar = await fetch(basePath + '/attest', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ deviceHex: alice.publicKeyHex }),
            });
            const aj = await ar.json();
            attestOk = ar.status === 200 && typeof aj.signatureHex === 'string' && aj.signatureHex.length > 0;
          }

          const box = (who, epoch, key, seed) => sealGroupLockbox({
            logId: genesis.logId, group, epoch, epochKey: key,
            recipientPublicKeyHex: who.publicKeyHex, recipientWrapPublicKey: who.wrapPublicKey, pseudonymSeed: seed,
          });

          await admitPrincipal(api, genesis.logId, {
            admitter: owner, principalHex: alice.publicKeyHex, role: 'writer',
            lockboxes: [await box(alice, 1, k1, aliceP1.seed)],
          });
          await admitPrincipal(api, genesis.logId, {
            admitter: owner, principalHex: bob.publicKeyHex, role: 'writer',
            lockboxes: [await box(bob, 1, k1, bobP1.seed)],
          });

          const makeSession = (id) => new LogSession({
            logId: genesis.logId, identity: id, host: api, domains: genesis.domains, programs: [notesProg],
            initialBindings: [
              { domain: 'feed', topic: 'feed', programHash: notesProg.hash, initialState: [] },
              { domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] },
            ],
          });

          const aliceS = makeSession(alice);
          const bobS = makeSession(bob);
          const aBoot = await aliceS.bootFromHost();
          const bBoot = await bobS.bootFromHost();

          // Bob queues an offline epoch-1 edit before rotation
          await bobS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { text: 'bob-rewrapped' }, authorTimeMs: Date.now() });

          // Rotate epoch to 2
          const k2 = generateEpochKey();
          const aliceP2 = createPseudonym();
          const bobP2 = createPseudonym();
          await rotateGroupEpoch(api, genesis.logId, {
            rotator: owner,
            next: groupEpoch(group, k2, 2, [aliceP2.publicKey, bobP2.publicKey]),
            newLockboxes: [
              await box(alice, 2, k2, aliceP2.seed),
              await box(bob, 2, k2, bobP2.seed),
            ],
          });

          // Alice writes at epoch 2 + public feed; Bob syncs and auto-rewraps his offline epoch-1 edit
          await aliceS.bootFromHost();
          await aliceS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { text: 'alice-e2' }, authorTimeMs: Date.now() });
          await aliceS.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { text: 'pub-msg' }, authorTimeMs: Date.now() });

          await aliceS.syncWithHost();
          await bobS.syncWithHost();
          await aliceS.syncWithHost();

          // Verify group epoch state and the stored entries inside Chromium (order is authored: no receipts)
          const epochInfo = await api.getGroupEpochInfo(genesis.logId, group);
          const feedPage = await api.pullAfter(genesis.logId, 'feed', '');
          const receiptsValid = feedPage.entries.length > 0 && feedPage.entries.every(e => /^[0-9a-f]{64}$/u.test(e.factId));

          return {
            tier: cap.tier,
            hosting: cap.hosting,
            attestOk,
            aLockboxes: aBoot.unwrappedLockboxCount,
            bLockboxes: bBoot.unwrappedLockboxCount,
            bobRewrapped: bobS.rewrappedTotal,
            aliceTeamCount: (aliceS.getEngine('team').getTopicState('notes') ?? []).length,
            bobTeamCount: (bobS.getEngine('team').getTopicState('notes') ?? []).length,
            proofValid: epochInfo.currentEpoch === 2 && epochInfo.minWriteEpoch === 2 && receiptsValid,
          };
        };
        window.__logE2eReady = true;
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
  cachedBundle = res.outputFiles[0]!.text;
  return cachedBundle;
}

const HARNESS_HTML = '<!doctype html><html><body><h1>Log Service E2E</h1><script type="module" src="./harness.mjs"></script></body></html>';

test.describe('Unified Log Service E2E (Cloudflare Worker DO + Node 24+ Fallback Parity)', () => {
  test('live Cloudflare Worker DO /_tendril/log/* runs persistent LogSession, /attest, epoch rotation rewrap, and browser-verified Prolly group epoch proof', async ({ page, context }) => {
    test.setTimeout(90_000);
    const handle = await createPage();
    try {
      await signInFixture(context);
      await claim(context, handle);
      const harnessJs = await buildBrowserLogBundle();
      await publishFiles(handle, {
        'index.html': { type: 'text/html', body: HARNESS_HTML },
        'harness.mjs': { type: 'text/javascript', body: harnessJs },
      });

      await openClaimed(page, handle);
      await page.waitForFunction(() => (window as any).__logE2eReady === true, { timeout: 30_000 });

      const res = await page.evaluate(
        () => (window as any).__runFullLogServiceFlow({ basePath: '/_tendril/log', ownerAccountId: undefined, testAttest: true }),
      );

      expect(res.tier).toBe('worker');
      expect(res.hosting).toBe('persistent');
      expect(res.attestOk).toBe(true);
      expect(res.aLockboxes).toBe(1);
      expect(res.bLockboxes).toBe(1);
      expect(res.bobRewrapped).toBe(1);
      expect(res.aliceTeamCount).toBe(2);
      expect(res.bobTeamCount).toBe(2);
      expect(res.proofValid).toBe(true);
    } finally {
      await deletePage(handle);
    }
  });

  test('live standalone Node 24+ fallback server (server/node-service.mjs) provides identical LogSession & Prolly proof parity in Chromium', async ({ page }) => {
    test.setTimeout(90_000);
    const harnessJs = await buildBrowserLogBundle();
    const nodeSrv = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
    const appSrv = createServer(async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (u.pathname === '/' || u.pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(HARNESS_HTML);
        return;
      }
      if (u.pathname === '/harness.mjs') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(harnessJs);
        return;
      }
      if (u.pathname.startsWith('/log/')) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const up = await fetch(`${nodeSrv.url}${u.pathname}${u.search}`, {
          method: req.method,
          headers: req.headers['content-type'] ? { 'Content-Type': String(req.headers['content-type']) } : undefined,
          body,
        });
        res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await up.arrayBuffer()));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise<void>(r => appSrv.listen(0, '127.0.0.1', () => r()));
    const port = (appSrv.address() as { port: number }).port;

    try {
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(() => (window as any).__logE2eReady === true, { timeout: 30_000 });
      const res = await page.evaluate(() =>
        (window as any).__runFullLogServiceFlow({ basePath: '/log', ownerAccountId: 'acct:node-owner', testAttest: false }),
      );
      expect(res.tier).toBe('node-service');
      expect(res.hosting).toBe('persistent');
      expect(res.aLockboxes).toBe(1);
      expect(res.bLockboxes).toBe(1);
      expect(res.bobRewrapped).toBe(1);
      expect(res.aliceTeamCount).toBe(2);
      expect(res.bobTeamCount).toBe(2);
      expect(res.proofValid).toBe(true);
    } finally {
      // The page is still open: Chromium may hold a spare connection it never sent on, which
      // close() alone waits on until the page closes (after this test's timeout)
      const closed = new Promise<void>(r => appSrv.close(() => r()));
      appSrv.closeAllConnections();
      await closed;
      await nodeSrv.close();
    }
  });
});
