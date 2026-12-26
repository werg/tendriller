// Pure parts of the unified Chronolog/Tendriller chaos actions (`unified` preset; executors in unified.ts).
// Covers `/_tendril/log/*` persistent LogService capabilities + 1-RTT boot + Negentropy reconciliation,
// epoch rotation + honest offline-writer auto-rewrap, exported Prolly view proof verification,
// and confidential `#~<branch>` hash switching.
import type { Violation } from './invariants.ts';
import { liveTabs, type Model } from './model.ts';
import type { Rng } from './prng.ts';

export const UNIFIED_INVARIANTS = Object.freeze({
  'log-proof-valid': 'Every `/_tendril/log/*` capabilities & 1-RTT boot check returns valid persistent host metadata and an intact 64-hex `authorityRoot`.',
  'epoch-rewrap-enforced': 'Rotating a group epoch via `rotateGroupEpoch` causes an offline writer to automatically rewrap queued stale-epoch ops and converge with online members.',
  'branch-switch-clean': 'Switching a live tab through a confidential `#~<branch>/` route and back preserves page state with zero unhandled page errors.',
});

export function checkLogProof({
  slug,
  capOk,
  rootValid,
  error,
}: {
  slug: string;
  capOk?: unknown;
  rootValid?: unknown;
  error?: unknown;
}): Violation[] {
  const out: Violation[] = [];
  if (error) return [{ invariant: 'log-proof-valid', slug, error }];
  if (!capOk) out.push({ invariant: 'log-proof-valid', slug, detail: '/_tendril/log/capabilities missing persistent worker tier' });
  if (rootValid === false) out.push({ invariant: 'log-proof-valid', slug, detail: 'invalid authorityRoot from /_tendril/log/boot' });
  return out;
}

export function checkEpochRewrap({
  slug,
  rewrapped,
  converged,
  error,
}: {
  slug: string;
  rewrapped?: number;
  converged?: unknown;
  error?: unknown;
}): Violation[] {
  const out: Violation[] = [];
  if (error) return [{ invariant: 'epoch-rewrap-enforced', slug, error }];
  if (!(typeof rewrapped === 'number' && rewrapped >= 1)) out.push({ invariant: 'epoch-rewrap-enforced', slug, detail: `expected auto-rewrap >= 1, got ${String(rewrapped)}` });
  if (!converged) out.push({ invariant: 'epoch-rewrap-enforced', slug, detail: 'sessions failed to converge after epoch rotation' });
  return out;
}

export function checkBranchSwitch({
  slug,
  tab,
  errors,
  restoredHash,
}: {
  slug: string;
  tab: string;
  errors?: unknown[];
  restoredHash?: boolean;
}): Violation[] {
  const out: Violation[] = [];
  if (errors?.length) out.push({ invariant: 'branch-switch-clean', slug, tab, detail: 'unhandled page error during #~branch switch', errors });
  if (restoredHash === false) out.push({ invariant: 'branch-switch-clean', slug, tab, detail: 'failed to restore hash route after #~branch switch' });
  return out;
}

export const UNIFIED_ACTIONS = {
  'log.reconcile': {
    weight: 0,
    checks: ['log-proof-valid'],
    description: 'Verifies `/_tendril/log/capabilities` and persistent LogService availability against the live page Durable Object.',
    pre: (model: Model) => model.host === 'running' && model.config.pages.length > 0,
    plan: (rng: Rng, model: Model) => ({ slug: rng.pick(model.config.pages), seq: Number((model.counters as Record<string, number>).logReconcile ?? 0) }),
    effect(model: Model, params: Record<string, unknown>) {
      (model.counters as Record<string, number>).logReconcile = Math.max(Number((model.counters as Record<string, number>).logReconcile ?? 0), Number(params.seq) + 1);
    },
  },
  'log.epochRewrap': {
    weight: 0,
    checks: ['epoch-rewrap-enforced'],
    description: 'Rotates a group epoch on an in-process/Node persistent LogService host and verifies an offline writer auto-rewraps queued edits and converges.',
    pre: (model: Model) => model.host === 'running' && model.config.pages.length > 0,
    plan: (rng: Rng, model: Model) => ({ slug: rng.pick(model.config.pages), epoch: Number((model.counters as Record<string, number>).logEpoch ?? 1) + 1 }),
    effect(model: Model, params: Record<string, unknown>) {
      (model.counters as Record<string, number>).logEpoch = Math.max(Number((model.counters as Record<string, number>).logEpoch ?? 1), Number(params.epoch));
    },
  },
  'branch.encryptedSwitch': {
    weight: 0,
    checks: ['branch-switch-clean'],
    description: 'Navigates a live browser tab through a confidential `#~chaos-<seq>/` branch route and back, checking zero unhandled page errors and intact UI state.',
    pre: (model: Model) => model.host === 'running' && liveTabs(model).length > 0,
    plan: (rng: Rng, model: Model) => {
      const { profile, tab } = rng.pick(liveTabs(model));
      return { profile: profile.id, tab: tab.id, slug: tab.slug, seq: Number((model.counters as Record<string, number>).branchSwitch ?? 0) };
    },
    effect(model: Model, params: Record<string, unknown>) {
      (model.counters as Record<string, number>).branchSwitch = Math.max(Number((model.counters as Record<string, number>).branchSwitch ?? 0), Number(params.seq) + 1);
    },
  },
};
