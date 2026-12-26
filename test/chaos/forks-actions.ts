// Pure parts of the fork actions (the `forks` preset; executors in forks.ts). Forks are independent
// copies of the fixture's open page, whose history the hosted and open presets push into the
// archive: a new page log seeded with the data the agent program can read. The agent program
// creates, serves and edits each copy. Copies that follow their parent and merges back are not on
// the page log yet.
import type { Violation } from './invariants.ts';
import type { Model } from './model.ts';
import type { Rng } from './prng.ts';
import { generateNoteText, noteToken } from './text.ts';

const MAX_FORKS = 2;
const hasOpen = (model: Model): boolean => (model.config.open ?? []).length > 0;
const forksOf = (model: Model) => model.forks ?? [];

/** Fork notes the fork must show: accepted agent writes on it. */
export const requiredForkNotes = (model: Model, slug: string) => (model.forkNotes?.[slug] ?? []).filter(note => note.status === 'saved');

/** fork-bootstrap over the fork's first agent read: it opened, and holds only notes its parent held when it was forked. */
export function checkForkBootstrap({
  fork,
  error,
  forkTokens,
  parentTokens,
}: {
  fork: string;
  error?: unknown;
  forkTokens: string[];
  parentTokens: string[];
}): Violation[] {
  if (error) return [{ invariant: 'fork-bootstrap', fork, error }];
  const parent = new Set(parentTokens), foreign = forkTokens.filter(token => !parent.has(token));
  return foreign.length ? [{ invariant: 'fork-bootstrap', fork, detail: 'the fork holds notes its parent did not', foreign: foreign.slice(0, 10) }] : [];
}

export const FORK_ACTIONS = {
  'fork.create': {
    weight: 0,
    checks: ['fork-bootstrap'],
    description: 'The agent program makes an independent copy of the open page (`page fork`: a new page log seeded with the data it can read).',
    pre: (model: Model) => hasOpen(model) && model.agent === 'running' && model.host === 'running' && forksOf(model).length < MAX_FORKS,
    plan: (rng: Rng, model: Model) => ({ parent: rng.pick(model.config.open), slug: `fork${forksOf(model).length}`, mode: 'closed' }),
    effect(model: Model, params: Record<string, unknown>) {
      (model.forks ??= []).push({ slug: String(params.slug), parent: String(params.parent), mode: String(params.mode ?? 'closed'), step: model.step });
      (model.forkNotes ??= {})[String(params.slug)] = [];
    },
  },
  'fork.edit': {
    weight: 0,
    description: 'The agent program saves a note on a fork (concurrently with edits on its parent).',
    pre: (model: Model) => model.agent === 'running' && forksOf(model).length > 0,
    plan(rng: Rng, model: Model, context: { runId?: string }) {
      const n = model.counters.note, token = noteToken(context.runId ?? '', n);
      return { slug: rng.pick(forksOf(model)).slug, n, token, text: generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji'])).text.trim(), operation: `chaos-fork-${context.runId}-${n}` };
    },
    effect(model: Model, params: Record<string, unknown>, result?: Record<string, unknown>) {
      model.counters.note = Math.max(model.counters.note, Number(params.n) + 1);
      if (result?.outcome || result?.uncertain) {
        (model.forkNotes ??= {})[String(params.slug)]?.push({
          token: String(params.token),
          text: String(params.text),
          operationId: String(result.operationId ?? params.operation),
          status: result.outcome === 'accepted' ? 'saved' : 'uncertain',
        });
      }
    },
  },
  'source.publish': {
    weight: 0,
    checks: ['served-release-is-derived'],
    description: 'The agent program commits the open page\'s folder into its source topic and publishes it with a signed derivation (`source publish --from-dir`); the served release must be that derivation\'s output when re-derived.',
    pre: (model: Model) => (model.config.open ?? []).length > 0 && model.agent === 'running' && model.host === 'running',
    plan: (rng: Rng, model: Model) => ({ slug: rng.pick(model.config.open), seq: Number((model.counters as Record<string, number>).source ?? 0) }),
    effect(model: Model, params: Record<string, unknown>) {
      (model.counters as Record<string, number>).source = Math.max(Number((model.counters as Record<string, number>).source ?? 0), Number(params.seq) + 1);
    },
  },
};

export const FORK_INVARIANTS = Object.freeze({
  'fork-bootstrap': 'A fork of the open page (whose history may be archived) is created and opens without a history or excluded-dependency failure, holding only notes its parent held.',
  'fork-converges': 'At a heal phase the agent program shows every note it saved on each fork.',
  'served-release-is-derived': 'After a source publish, the page\'s served release names the published tree, and re-deriving its derivation yields exactly that tree root.',
});

/** served-release-is-derived over one source publish: the published, served and re-derived tree roots agree. */
export function checkDerivedRelease({
  slug,
  published,
  served,
  derived,
}: {
  slug: string;
  published: unknown;
  served: unknown;
  derived?: unknown;
}): Violation[] {
  const hex = (value: unknown): string | null => /([0-9a-f]{64})/.exec(String(value ?? ''))?.[1] ?? null;
  const out: Violation[] = [];
  if (!hex(published) || hex(published) !== hex(served)) out.push({ invariant: 'served-release-is-derived', slug, detail: 'the served release is not the published tree', published, served });
  else if (derived !== undefined && hex(derived) !== hex(served)) out.push({ invariant: 'served-release-is-derived', slug, detail: 're-deriving the release yields another tree', served, derived });
  return out;
}
