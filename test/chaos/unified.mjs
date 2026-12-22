// Live executors for the unified Chronolog/Tendriller chaos actions (`unified-actions.mjs`).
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
import { createNodeLogServiceServer } from '../../server/node-service.mjs';
import { EXECUTORS, sample } from './driver.mjs';
import {
  checkBranchSwitch,
  checkEpochRewrap,
  checkLogProof,
} from './unified-actions.mjs';

export function pageOrigin(world, slug) {
  const raw =
    world.golden?.pages?.[slug]?.page_url ??
    world.pages?.[slug]?.page_url ??
    world.pages?.[slug]?.url ??
    world.pages?.[slug]?.pageUrl ??
    world.pageUrl?.(slug);
  if (!raw) throw Error(`No page URL available for chaos slug ${slug}`);
  return new URL(raw).origin;
}

const notesProg = {
  hash: 'n'.repeat(64),
  reduce: (state, _cmd, input) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

export const UNIFIED_EXECUTORS = {
  async 'log.reconcile'(world, runtime, params) {
    const started = Date.now();
    try {
      const origin = pageOrigin(world, params.slug);
      const res = await fetch(`${origin}/_tendril/log/capabilities`);
      const cap = res.ok ? await res.json() : null;
      const capOk = res.status === 200 && cap?.tier === 'worker' && cap?.hosting === 'persistent' && Array.isArray(cap?.methods);
      // Verify live LogService info RPC responds with a valid notary key and clock.
      let infoOk = false;
      if (capOk) {
        const infoRes = await fetch(`${origin}/_tendril/log/info`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: '[]',
        });
        if (infoRes.ok) {
          const parsed = await infoRes.json().catch(() => null);
          const notaryKey = parsed?.result?.anchorKeyHex;
          infoOk = typeof notaryKey === 'string' && /^[0-9a-f]{3904}$/u.test(notaryKey) && Number.isFinite(parsed?.result?.nowMs);
        }
      }
      sample(runtime, 'log.reconcile', Date.now() - started);
      return {
        status: res.status,
        tier: cap?.tier ?? null,
        infoOk,
        violations: checkLogProof({ slug: params.slug, capOk: capOk && infoOk }),
      };
    } catch (err) {
      return { error: String(/** @type {Error} */ (err)?.message ?? err), violations: checkLogProof({ slug: params.slug, error: String(/** @type {Error} */ (err)?.message ?? err) }) };
    }
  },

  async 'log.epochRewrap'(_world, runtime, params) {
    const started = Date.now();
    const srv = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
    try {
      const api = connectLogService(`${srv.url}/log`);
      const owner = createLogIdentity();
      const bob = createLogIdentity();
      const group = 'e'.repeat(64);
      const k1 = generateEpochKey();
      const p1 = createPseudonym();
      const genesis = await createLog(api, {
        creator: owner, creatorAccountId: `chaos-owner-${params.epoch}`,
        domains: [{ domain: 'team', privacy: { content: { group }, authorTime: 'sealed', author: 'pseudonym' }, isDefaultDomain: true, topics: ['notes'] }],
        initialGroups: [groupEpoch(group, k1, 1, [p1.publicKey])],
      });
      const lb1 = await sealGroupLockbox({
        logId: genesis.logId, group, epoch: 1, epochKey: k1,
        recipientPublicKeyHex: bob.publicKeyHex, recipientWrapPublicKey: bob.wrapPublicKey, pseudonymSeed: p1.seed,
      });
      await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: bob.publicKeyHex, role: 'writer', lockboxes: [lb1] });

      const bobS = new LogSession({
        logId: genesis.logId, identity: bob, host: api, domains: genesis.domains, programs: [notesProg],
        initialBindings: [{ domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] }],
      });
      await bobS.bootFromHost();
      bobS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { epoch: params.epoch }, authorTimeMs: Date.now() });

      const k2 = generateEpochKey();
      const p2 = createPseudonym();
      const lb2 = await sealGroupLockbox({
        logId: genesis.logId, group, epoch: 2, epochKey: k2,
        recipientPublicKeyHex: bob.publicKeyHex, recipientWrapPublicKey: bob.wrapPublicKey, pseudonymSeed: p2.seed,
      });
      await rotateGroupEpoch(api, genesis.logId, {
        rotator: owner,
        next: groupEpoch(group, k2, 2, [p2.publicKey]),
        newLockboxes: [lb2],
      });

      const synced = await bobS.syncWithHost();
      const converged = synced.pushedCount === 1 && (/** @type {unknown[] | undefined} */ (bobS.getEngine('team').getTopicState('notes')) ?? []).length === 1;
      sample(runtime, 'log.epochRewrap', Date.now() - started);
      return {
        rewrapped: bobS.rewrappedTotal,
        converged,
        violations: checkEpochRewrap({ slug: params.slug, rewrapped: bobS.rewrappedTotal, converged }),
      };
    } catch (err) {
      return { error: String(/** @type {Error} */ (err)?.message ?? err), violations: checkEpochRewrap({ slug: params.slug, error: String(/** @type {Error} */ (err)?.message ?? err) }) };
    } finally {
      await srv.close();
    }
  },

  async 'branch.encryptedSwitch'(_world, runtime, params) {
    const started = Date.now();
    const entry = runtime.profiles?.get(params.profile)?.tabs?.get(params.tab);
    const page = entry?.page ?? entry;
    if (!page || typeof page.isClosed !== 'function' || page.isClosed()) return { skipped: true };
    const errors = [];
    const onError = err => errors.push(String(err?.message ?? err));
    page.on('pageerror', onError);
    try {
      const prevHash = await page.evaluate(() => location.hash);
      await page.evaluate(seq => {
        location.hash = `#~chaos-branch-${seq}/`;
      }, params.seq);
      await page.waitForTimeout(80);
      await page.evaluate(prev => {
        location.hash = prev || '#/';
      }, prevHash);
      await page.waitForTimeout(80);
      const afterHash = await page.evaluate(() => location.hash);
      const restoredHash = prevHash ? afterHash === prevHash : afterHash === '#/' || afterHash === '';
      const runtimeHealthy = await page.evaluate(() => typeof window === 'undefined' || typeof document === 'undefined' || (Boolean(window.tendril) && document.body.innerText.trim().length > 0));
      sample(runtime, 'branch.encryptedSwitch', Date.now() - started);
      return {
        branch: `chaos-branch-${params.seq}`,
        restoredHash,
        runtimeHealthy,
        violations: checkBranchSwitch({ slug: params.slug, tab: params.tab, errors: runtimeHealthy ? errors : [...errors, 'runtime_unhealthy_after_switch'], restoredHash }),
      };
    } finally {
      page.off('pageerror', onError);
    }
  },
};

Object.assign(EXECUTORS, UNIFIED_EXECUTORS);
