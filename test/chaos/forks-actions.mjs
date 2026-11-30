// Pure parts of the fork and merge actions (the `forks` preset; executors in forks.mjs). Forks are
// made from the fixture's open page, where the agent program is the administrator (it can enable
// branching, announce a fork and include it), and whose history the hosted and open presets push into
// the archive. Each fork is a closed (private) page with the parent's state as its starter; the agent
// program creates, serves and edits it. A merge imports the fork's own operations into the parent in
// one atomic history inclusion.
import { generateNoteText, noteToken } from './text.mjs';
import { openState } from './open-actions.mjs';

const MAX_FORKS = 2;
const hasOpen = model => (model.config.open ?? []).length > 0;
const forksOf = model => model.forks ?? [];

/** Fork notes the fork must show: accepted agent writes on it. */
export const requiredForkNotes = (model, slug) => (model.forkNotes?.[slug] ?? []).filter(note => note.status === 'saved');

/**
 * merge-matches-model over a merge: the dry-run preview selects exactly the fork's own accepted
 * writes (`expected` operation IDs; no copied parent history, nothing missing), and after the real
 * merge the parent shows every one of their notes (`missingAfter`: tokens the parent still lacks).
 */
export function checkMerge({ fork, expected, previewed, missingAfter = [] }) {
  const out = [], want = new Set(expected), have = new Set(previewed);
  const missing = [...want].filter(id => !have.has(id)), extra = [...have].filter(id => !want.has(id));
  if (missing.length || extra.length) out.push({ invariant: 'merge-matches-model', fork, detail: 'preview selection differs from the fork\'s own writes', missing, extra });
  if (missingAfter.length) out.push({ invariant: 'merge-matches-model', fork, detail: 'the parent lacks merged notes', missing: missingAfter.slice(0, 20) });
  return out;
}

/** fork-bootstrap over the fork's first agent read: it opened, and holds only notes its parent held when it was forked. */
export function checkForkBootstrap({ fork, error, forkTokens, parentTokens }) {
  if (error) return [{ invariant: 'fork-bootstrap', fork, error }];
  const parent = new Set(parentTokens), foreign = forkTokens.filter(token => !parent.has(token));
  return foreign.length ? [{ invariant: 'fork-bootstrap', fork, detail: 'the fork holds notes its parent did not', foreign: foreign.slice(0, 10) }] : [];
}

export const FORK_ACTIONS = {
  'fork.create': {
    weight: 0,
    checks: ['fork-bootstrap'],
    description: 'The agent program forks the open page (`page fork --announce`: a closed copy of its current state, possibly over archived history), and the parent includes the fork so it can merge back.',
    pre: model => hasOpen(model) && model.agent === 'running' && model.host === 'running' && forksOf(model).length < MAX_FORKS,
    plan: (rng, model) => ({ parent: rng.pick(model.config.open), slug: `fork${forksOf(model).length}` }),
    effect(model, params) {
      (model.forks ??= []).push({ slug: params.slug, parent: params.parent, step: model.step });
      (model.forkNotes ??= {})[params.slug] = [];
    },
  },
  'fork.edit': {
    weight: 0,
    description: 'The agent program saves a note on a fork (concurrently with edits on its parent).',
    pre: model => model.agent === 'running' && forksOf(model).length > 0,
    plan(rng, model, context) {
      const n = model.counters.note, token = noteToken(context.runId, n);
      return { slug: rng.pick(forksOf(model)).slug, n, token, text: generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji'])).text.trim(), operation: `chaos-fork-${context.runId}-${n}` };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.n + 1);
      if (result?.outcome || result?.uncertain) (model.forkNotes ??= {})[params.slug]?.push({ token: params.token, text: params.text, operationId: result.operationId ?? params.operation,
        status: result.outcome === 'accepted' ? 'saved' : 'uncertain', merged: false, step: model.step });
    },
  },
  'fork.merge': {
    weight: 0,
    checks: ['merge-matches-model'],
    description: 'The agent program previews (`page merge --dry-run`) and merges a fork\'s own writes back into its parent in one atomic inclusion.',
    pre: model => model.agent === 'running' && model.host === 'running' && forksOf(model).length > 0,
    plan: (rng, model) => { const fork = rng.pick(forksOf(model)); return { slug: fork.slug, parent: fork.parent, seq: model.counters.merge ?? 0 }; },
    effect(model, params, result) {
      model.counters.merge = Math.max(model.counters.merge ?? 0, params.seq + 1);
      if (!result?.mergedTokens) return;
      const merged = new Set(result.mergedTokens);
      const notes = openState(model).notes[params.parent];
      for (const note of model.forkNotes?.[params.slug] ?? []) {
        if (!merged.has(note.token) || note.merged) continue;
        note.merged = true;
        notes.push({ token: note.token, text: note.text, origin: 'merge', step: model.step, operationId: null, status: 'saved', from: params.slug });
      }
    },
  },
};

export const FORK_INVARIANTS = Object.freeze({
  'fork-bootstrap': 'A fork of the open page (whose history may be archived) is created and opens without a history or excluded-dependency failure, holding only notes its parent held.',
  'merge-matches-model': 'A merge preview selects exactly the fork\'s own accepted writes, and within 60 s of the merge the parent shows every one of their notes.',
  'fork-converges': 'At a heal phase the agent program shows every note it saved on each fork.',
});
