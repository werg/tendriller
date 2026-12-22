// Pure parts of the unified Chronolog/Tendriller chaos actions (`unified` preset; executors in unified.mjs).
// Covers `/_tendril/log/*` persistent LogService capabilities + 1-RTT boot + Negentropy reconciliation,
// epoch rotation + honest offline-writer auto-rewrap, exported Prolly view proof verification,
// and confidential `#~<branch>` hash switching.
import { liveTabs } from './model.mjs';

export const UNIFIED_INVARIANTS = Object.freeze({
  'log-proof-valid': 'Every `/_tendril/log/*` capabilities & 1-RTT boot check returns valid persistent host metadata and an intact 64-hex `authorityRoot`.',
  'epoch-rewrap-enforced': 'Rotating a group epoch via `rotateGroupEpoch` causes an offline writer to automatically rewrap queued stale-epoch ops and converge with online members.',
  'branch-switch-clean': 'Switching a live tab through a confidential `#~<branch>/` route and back preserves page state with zero unhandled page errors.',
});

/** @param {{ slug: string, capOk?: unknown, rootValid?: unknown, error?: unknown }} result */
export function checkLogProof({ slug, capOk, rootValid, error }) {
  const out = [];
  if (error) return [{ invariant: 'log-proof-valid', slug, error }];
  if (!capOk) out.push({ invariant: 'log-proof-valid', slug, detail: '/_tendril/log/capabilities missing persistent worker tier' });
  if (rootValid === false) out.push({ invariant: 'log-proof-valid', slug, detail: 'invalid authorityRoot from /_tendril/log/boot' });
  return out;
}

/** @param {{ slug: string, rewrapped?: number, converged?: unknown, error?: unknown }} result */
export function checkEpochRewrap({ slug, rewrapped, converged, error }) {
  const out = [];
  if (error) return [{ invariant: 'epoch-rewrap-enforced', slug, error }];
  if (!(rewrapped >= 1)) out.push({ invariant: 'epoch-rewrap-enforced', slug, detail: `expected auto-rewrap >= 1, got ${rewrapped}` });
  if (!converged) out.push({ invariant: 'epoch-rewrap-enforced', slug, detail: 'sessions failed to converge after epoch rotation' });
  return out;
}

export function checkBranchSwitch({ slug, tab, errors, restoredHash }) {
  const out = [];
  if (errors?.length) out.push({ invariant: 'branch-switch-clean', slug, tab, detail: 'unhandled page error during #~branch switch', errors });
  if (restoredHash === false) out.push({ invariant: 'branch-switch-clean', slug, tab, detail: 'failed to restore hash route after #~branch switch' });
  return out;
}

export const UNIFIED_ACTIONS = {
  'log.reconcile': {
    weight: 0,
    checks: ['log-proof-valid'],
    description: 'Verifies `/_tendril/log/capabilities` and persistent LogService availability against the live page Durable Object.',
    pre: model => model.host === 'running' && model.config.pages.length > 0,
    plan: (rng, model) => ({ slug: rng.pick(model.config.pages), seq: model.counters.logReconcile ?? 0 }),
    effect(model, params) {
      model.counters.logReconcile = Math.max(model.counters.logReconcile ?? 0, params.seq + 1);
    },
  },
  'log.epochRewrap': {
    weight: 0,
    checks: ['epoch-rewrap-enforced'],
    description: 'Rotates a group epoch on an in-process/Node persistent LogService host and verifies an offline writer auto-rewraps queued edits and converges.',
    pre: model => model.host === 'running' && model.config.pages.length > 0,
    plan: (rng, model) => ({ slug: rng.pick(model.config.pages), epoch: (model.counters.logEpoch ?? 1) + 1 }),
    effect(model, params) {
      model.counters.logEpoch = Math.max(model.counters.logEpoch ?? 1, params.epoch);
    },
  },
  'branch.encryptedSwitch': {
    weight: 0,
    checks: ['branch-switch-clean'],
    description: 'Navigates a live browser tab through a confidential `#~chaos-<seq>/` branch route and back, checking zero unhandled page errors and intact UI state.',
    pre: model => model.host === 'running' && liveTabs(model).length > 0,
    plan: (rng, model) => {
      const { profile, tab } = rng.pick(liveTabs(model));
      return { profile: profile.id, tab: tab.id, slug: tab.slug, seq: model.counters.branchSwitch ?? 0 };
    },
    effect(model, params) {
      model.counters.branchSwitch = Math.max(model.counters.branchSwitch ?? 0, params.seq + 1);
    },
  },
};
