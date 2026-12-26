// Live executors for the unified Chronolog/Tendriller chaos actions (`unified-actions.ts`).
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
import { createTestLogServiceServer } from '../log-service.ts';
import { EXECUTORS, sample } from './driver.ts';
import {
  checkBranchSwitch,
  checkEpochRewrap,
  checkLogProof,
} from './unified-actions.ts';
import type { ChaosExecutor, ChaosWorld } from './types.ts';

export function pageOrigin(world: ChaosWorld, slug: string): string {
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
  reduce: (state: unknown, _cmd: unknown, input: unknown) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

/**
 * The host's answer to a read, asked again as every client does while the run shapes the network
 * (`net.shape` fails up to a third of the requests with a 503, or cuts a body short). A host that
 * keeps failing, or a whole answer with the wrong content, is returned as it is.
 */
interface HostAnswerBody {
  tier?: string;
  hosting?: string;
  methods?: unknown[];
  result?: { anchorKeyHex?: string; nowMs?: number; [key: string]: unknown };
  [key: string]: unknown;
}

async function fetchAnswer(url: string, init?: RequestInit): Promise<{ status: number; body: HostAnswerBody | null }> {
  for (let left = 11; ; left--) {
    try {
      const response = await fetch(url, init);
      if (response.status !== 503 || left === 0) return { status: response.status, body: response.ok ? await response.json() : null };
      await response.body?.cancel();
    } catch (error) { if (left === 0) throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export const UNIFIED_EXECUTORS: Record<string, ChaosExecutor> = {
  async 'log.reconcile'(world, runtime, params) {
    const started = Date.now();
    try {
      const origin = pageOrigin(world, params.slug);
      const { status, body: cap } = await fetchAnswer(`${origin}/_tendril/log/capabilities`);
      const capOk = status === 200 && cap?.tier === 'worker' && cap?.hosting === 'persistent' && Array.isArray(cap?.methods);
      // Verify live LogService info RPC responds with a valid notary key and clock.
      let infoOk = false;
      if (capOk) {
        const { body: info } = await fetchAnswer(`${origin}/_tendril/log/info`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: '[]',
        });
        const notaryKey = info?.result?.anchorKeyHex;
        infoOk = typeof notaryKey === 'string' && /^[0-9a-f]{3904}$/u.test(notaryKey) && Number.isFinite(info?.result?.nowMs);
      }
      sample(runtime, 'log.reconcile', Date.now() - started);
      return {
        status,
        tier: cap?.tier ?? null,
        infoOk,
        violations: checkLogProof({ slug: params.slug, capOk: capOk && infoOk }),
      };
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      return { error: message, violations: checkLogProof({ slug: params.slug, error: message }) };
    }
  },

  async 'log.epochRewrap'(_world, runtime, params) {
    const started = Date.now();
    const srv = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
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
        initialGroups: [groupEpoch(group, k1, [p1.publicKey])],
      });
      const lb1 = await sealGroupLockbox({
        logId: genesis.logId, group, epochKey: k1,
        recipientHex: bob.id, recipientWrapPublicKey: bob.wrapPublicKey, pseudonymSeed: p1.seed,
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
        logId: genesis.logId, group, epochKey: k2,
        recipientHex: bob.id, recipientWrapPublicKey: bob.wrapPublicKey, pseudonymSeed: p2.seed,
      });
      await rotateGroupEpoch(api, genesis.logId, {
        rotator: owner,
        next: groupEpoch(group, k2, [p2.publicKey]),
        newLockboxes: [lb2],
      });

      const synced = await bobS.syncWithHost();
      const converged = synced.pushedCount === 1 && ((bobS.getEngine('team').getTopicState('notes') as unknown[] | undefined) ?? []).length === 1;
      sample(runtime, 'log.epochRewrap', Date.now() - started);
      return {
        rewrapped: bobS.rewrappedTotal,
        converged,
        violations: checkEpochRewrap({ slug: params.slug, rewrapped: bobS.rewrappedTotal, converged }),
      };
    } catch (err) {
      const message = String((err as Error)?.message ?? err);
      return { error: message, violations: checkEpochRewrap({ slug: params.slug, error: message }) };
    } finally {
      await srv.close();
    }
  },

  async 'branch.encryptedSwitch'(_world, runtime, params) {
    const started = Date.now();
    const page = runtime.profiles?.get(params.profile)?.tabs?.get(params.tab);
    if (!page || typeof page.isClosed !== 'function' || page.isClosed()) return { skipped: true };
    const errors: string[] = [];
    const onError = (err: Error) => errors.push(String(err?.message ?? err));
    page.on('pageerror', onError);
    try {
      const prevHash = await page.evaluate(() => location.hash);
      await page.evaluate((seq: number) => {
        location.hash = `#~chaos-branch-${seq}/`;
      }, params.seq);
      await page.waitForTimeout(80);
      await page.evaluate((prev: string) => {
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
