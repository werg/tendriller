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
    description: 'The agent program forks the open page (`page fork --announce`, following the parent or closed, a copy of its current state possibly over archived history), and the parent includes the fork so it can merge back.',
    pre: model => hasOpen(model) && model.agent === 'running' && model.host === 'running' && forksOf(model).length < MAX_FORKS,
    // `open` (--follow-parent) forks of the public open page stay public and may merge back; a `closed`
    // fork is a private log, whose history the public parent must refuse.
    plan: (rng, model) => ({ parent: rng.pick(model.config.open), slug: `fork${forksOf(model).length}`, mode: rng.pick(['open', 'open', 'closed']) }),
    effect(model, params) {
      (model.forks ??= []).push({ slug: params.slug, parent: params.parent, mode: params.mode ?? 'closed', step: model.step });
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
    plan: (rng, model) => { const fork = rng.pick(forksOf(model)); return { slug: fork.slug, parent: fork.parent, mode: fork.mode ?? 'closed', seq: model.counters.merge ?? 0 }; },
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
  'source.publish': {
    weight: 0,
    checks: ['served-release-is-derived'],
    description: 'The agent program commits the open page\'s folder into its source topic and publishes it with a signed derivation (`source publish --from-dir`); the served release must be that derivation\'s output when re-derived.',
    pre: model => (model.config.open ?? []).length > 0 && model.agent === 'running' && model.host === 'running',
    plan: (rng, model) => ({ slug: rng.pick(model.config.open), seq: model.counters.source ?? 0 }),
    effect(model, params) { model.counters.source = Math.max(model.counters.source ?? 0, params.seq + 1); },
  },
};

export const FORK_INVARIANTS = Object.freeze({
  'fork-bootstrap': 'A fork of the open page (whose history may be archived) is created and opens without a history or excluded-dependency failure, holding only notes its parent held.',
  'merge-matches-model': 'A merge preview of a public (--follow-parent) fork selects exactly its own accepted writes, and within 60 s of the merge the parent shows every one of their notes; a closed (private) fork\'s history is refused by the public parent and never shows there.',
  'fork-converges': 'At a heal phase the agent program shows every note it saved on each fork.',
  'served-release-is-derived': 'After a source publish, the page\'s served release names the published tree, and re-deriving its derivation yields exactly that tree root.',
});

/** served-release-is-derived over one source publish: the published, served and re-derived tree roots agree. */
export function checkDerivedRelease({ slug, published, served, derived }) {
  const hex = value => /([0-9a-f]{64})/.exec(String(value ?? ''))?.[1] ?? null;
  const out = [];
  if (!hex(published) || hex(published) !== hex(served)) out.push({ invariant: 'served-release-is-derived', slug, detail: 'the served release is not the published tree', published, served });
  else if (derived !== undefined && hex(derived) !== hex(served)) out.push({ invariant: 'served-release-is-derived', slug, detail: 're-deriving the release yields another tree', served, derived });
  return out;
}
