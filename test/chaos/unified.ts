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
  const raw = pageUrl(world, slug);
  return new URL(raw).origin;
}

function pageUrl(world: ChaosWorld, slug: string): string {
  const raw =
    world.golden?.pages?.[slug]?.page_url ??
    world.pages?.[slug]?.page_url ??
    world.pages?.[slug]?.url ??
    world.pages?.[slug]?.pageUrl ??
    world.pageUrl?.(slug);
  if (!raw) throw Error(`No page URL available for chaos slug ${slug}`);
  return raw.endsWith('/') ? raw : `${raw}/`;
}

const notesProg = {
  hash: 'a'.repeat(64),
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
      const base = pageUrl(world, params.slug);
      const { status, body: cap } = await fetchAnswer(`${base}_tendril/log/capabilities`);
      const capOk = status === 200 && cap?.tier === 'worker' && cap?.hosting === 'persistent' && Array.isArray(cap?.methods);
      // Verify live LogService info RPC responds over CBOR with a valid ML-DSA-65 issuer key and clock.
      let infoOk = false;
      if (capOk) {
        const api = connectLogService(`${base}_tendril/log`, { signals: false });
        const info = await api.info();
        const issuerKey = info?.issuerPublicKeyHex;
        const clock = info as { nowMs?: number; serverTimeMs?: number } | undefined;
        infoOk = typeof issuerKey === 'string' && /^[0-9a-f]{3904}$/u.test(issuerKey)
          && (Number.isFinite(clock?.nowMs) || Number.isFinite(clock?.serverTimeMs));
      }
      // Also inspect any open tab on this page for own-write refusals via `log.perfCounters`.
      let refusedWrites = 0;
      for (const handle of runtime.profiles?.values() ?? []) {
        for (const tab of handle.tabs?.values() ?? []) {
          const page = (tab as unknown as { page?: typeof tab }).page ?? tab;
          if (!page || typeof page.isClosed !== 'function' || page.isClosed()) continue;
          const counters = await page.evaluate(async () => {
            const win = window as unknown as { __chaosSession?: { extensions?: { call?: (name: string, args: unknown[]) => Promise<unknown> } } };
            const ext = (win.__chaosSession ?? (window.tendril?.application?.backend as { extensions?: { call?: (name: string, args: unknown[]) => Promise<unknown> } } | undefined))?.extensions;
            if (typeof ext?.call !== 'function') return null;
            return await ext.call('log.perfCounters', []).catch(() => null);
          }).catch(() => null);
          if (counters && typeof counters === 'object') {
            for (const [key, val] of Object.entries(counters)) {
              if (key.startsWith('session.ownWrite.refused:') && Number(val) > 0) refusedWrites += Number(val);
            }
          }
        }
      }
      sample(runtime, 'log.reconcile', Date.now() - started);
      return {
        status,
        tier: cap?.tier ?? null,
        infoOk,
        refusedWrites,
        violations: checkLogProof({ slug: params.slug, capOk: capOk && infoOk, refusedWrites }),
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
      const eve = createLogIdentity();
      const group = 'e'.repeat(64);
      const k1 = generateEpochKey();
      const p1 = createPseudonym();
      const pEve = createPseudonym();
      const genesis = await createLog(api, {
        creator: owner, creatorAccountId: `chaos-owner-${params.epoch}`,
        domains: [{ domain: 'team', privacy: { content: { group }, authorTime: 'sealed', author: 'pseudonym' }, isDefaultDomain: true, topics: ['notes'] }],
        initialGroups: [groupEpoch(group, k1, [p1.publicKey, pEve.publicKey])],
      });
      const lb1 = await sealGroupLockbox({
        logId: genesis.logId, group, epochKey: k1,
        recipientHex: bob.id, recipientWrapPublicKey: bob.wrapPublicKey, pseudonymSeed: p1.seed,
      });
      const lbEve1 = await sealGroupLockbox({
        logId: genesis.logId, group, epochKey: k1,
        recipientHex: eve.id, recipientWrapPublicKey: eve.wrapPublicKey, pseudonymSeed: pEve.seed,
      });
      await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: bob.publicKeyHex, role: 'writer', lockboxes: [lb1] });
      await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: eve.publicKeyHex, role: 'writer', lockboxes: [lbEve1] });

      const bobS = new LogSession({
        logId: genesis.logId, identity: bob, host: api, domains: genesis.domains, programs: [notesProg],
        initialBindings: [{ domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] }],
      });
      const eveS = new LogSession({
        logId: genesis.logId, identity: eve, host: api, domains: genesis.domains, programs: [notesProg],
        initialBindings: [{ domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] }],
      });
      await Promise.all([bobS.bootFromHost(), eveS.bootFromHost()]);
      // Bob queues an offline edit under k1 before epoch rotation.
      bobS.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { epoch: params.epoch, secret: 'post-rotate' }, authorTimeMs: Math.max(Date.now(), genesis.createdAtMs) + 1 });

      // Owner rotates the group epoch to k2, sealing ONLY to Bob (excluding Eve).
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
      // Eve syncs after rotation: must NOT be able to decrypt Bob's rewrapped k2 command.
      await eveS.syncWithHost().catch(() => {});
      const eveNotes = (eveS.getEngine('team').getTopicState('notes') as unknown[] | undefined) ?? [];
      const isolated = eveNotes.length === 0;
      sample(runtime, 'log.epochRewrap', Date.now() - started);
      return {
        rewrapped: bobS.rewrappedTotal,
        converged,
        isolated,
        violations: checkEpochRewrap({ slug: params.slug, rewrapped: bobS.rewrappedTotal, converged, isolated }),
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
      const before = await page.evaluate(() => ({
        hash: location.hash,
        draft: (document.querySelector('#text') as HTMLTextAreaElement | HTMLInputElement | null)?.value ?? null,
        notes: document.querySelectorAll('#notes li').length,
      }));
      await page.evaluate((seq: number) => {
        location.hash = `#~chaos-branch-${seq}/`;
      }, params.seq);
      await page.waitForTimeout(80);
      await page.evaluate((prev: string) => {
        location.hash = prev || '#/';
      }, before.hash);
      await page.waitForTimeout(80);
      const after = await page.evaluate(() => ({
        hash: location.hash,
        draft: (document.querySelector('#text') as HTMLTextAreaElement | HTMLInputElement | null)?.value ?? null,
        notes: document.querySelectorAll('#notes li').length,
        runtimeHealthy: typeof window === 'undefined' || typeof document === 'undefined' || (Boolean(window.tendril) && document.body.innerText.trim().length > 0),
      }));
      const restoredHash = before.hash ? after.hash === before.hash : after.hash === '#/' || after.hash === '';
      const preservedDraft = before.draft === null || after.draft === before.draft;
      const preservedCount = after.notes >= before.notes;
      sample(runtime, 'branch.encryptedSwitch', Date.now() - started);
      return {
        branch: `chaos-branch-${params.seq}`,
        restoredHash,
        preservedDraft,
        preservedCount,
        runtimeHealthy: after.runtimeHealthy,
        violations: checkBranchSwitch({
          slug: params.slug,
          tab: params.tab,
          errors: after.runtimeHealthy ? errors : [...errors, 'runtime_unhealthy_after_switch'],
          restoredHash,
          preservedDraft,
          preservedCount,
        }),
      };
    } finally {
      page.off('pageerror', onError);
    }
  },
};

Object.assign(EXECUTORS, UNIFIED_EXECUTORS);
