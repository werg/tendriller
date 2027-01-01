// Pure parts of the open-write actions (the `open` preset; executors in open.ts). The fixture's
// open page (`--access write-anonymous`: a public log anyone reads and writes) is created by the agent
// program, which is its administrator. Visitors are anonymous browser profiles (no account cookie).
//
// The open page is not a notes page of the model (`config.pages`): anonymous authors are nobody's
// enrolled device, so the notes invariants never read it. Its own state lives in `model.open`.
import { allocate, bump, type Model, type ModelOpenState } from './model.ts';
import type { Rng } from './prng.ts';
import { generateNoteText, noteToken } from './text.ts';

const agentRunning = (model: Model): boolean => model.agent === 'running';
const hasOpen = (model: Model): boolean => (model.config.open ?? []).length > 0;
const visitors = (model: Model) => model.open?.visitors ?? [];
const MAX_VISITORS = 3;

/** The open-page state of a model (created on first use; never part of createModel's notes state). */
export function openState(model: Model): ModelOpenState {
  model.open ??= { visitors: [], notes: Object.fromEntries((model.config.open ?? []).map(slug => [slug, []])) };
  return model.open;
}

/**
 * Open-page notes that must converge everywhere at heal: every accepted agent (member) note, and
 * every anonymous note a visitor stored locally.
 */
export const requiredOpenNotes = (model: Model, slug: string) => (model.open?.notes?.[slug] ?? []).filter(note => note.status === 'saved');

/** open-peers-agree: the token sets of every view of the open page against the agent's. */
export function compareTokenSets(views: Array<{ id: string; tokens: string[] }>) {
  const [reference, ...others] = views;
  if (!reference) return [];
  const want = new Set(reference.tokens);
  return others.flatMap(view => {
    const have = new Set(view.tokens);
    const missing = [...want].filter(token => !have.has(token)), extra = [...have].filter(token => !want.has(token));
    return missing.length || extra.length ? [{ view: view.id, missing, extra }] : [];
  });
}

export const OPEN_ACTIONS = {
  'open.visit': {
    weight: 0,
    description: 'An anonymous visitor (a browser profile with no account) opens the open-write page through its link.',
    pre: (model: Model) => hasOpen(model) && model.host === 'running' && visitors(model).length < MAX_VISITORS,
    plan: (rng: Rng, model: Model) => ({ profile: allocate(model, 'profile', 'a'), tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.open) }),
    effect(model: Model, params: Record<string, unknown>) {
      const profile = String(params.profile), tab = String(params.tab), slug = String(params.slug);
      bump(model, 'profile', profile); bump(model, 'tab', tab);
      openState(model).visitors.push({ id: profile, tab, slug, online: true });
    },
  },
  'open.anonWrite': {
    weight: 0,
    description: 'An anonymous visitor saves a note (online or offline; an offline save is delivered when it is back).',
    pre: (model: Model) => visitors(model).length > 0,
    plan(rng: Rng, model: Model, context: { runId?: string }) {
      const visitor = rng.pick(visitors(model)), n = model.counters.note, token = noteToken(context.runId ?? '', n);
      return { profile: visitor.id, tab: visitor.tab, slug: visitor.slug, n, token, ...generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji'])), offline: !visitor.online };
    },
    effect(model: Model, params: Record<string, unknown>, result?: Record<string, unknown>) {
      model.counters.note = Math.max(model.counters.note, Number(params.n) + 1);
      if (result?.operationId) {
        openState(model).notes[String(params.slug)].push({
          token: params.token,
          text: result.retained,
          origin: 'anonymous',
          profile: params.profile,
          step: model.step,
          operationId: result.operationId,
          status: result.saved ? 'saved' : 'uncertain',
          at: result.at ?? null,
          offline: params.offline,
        });
      }
    },
  },
  'open.memberWrite': {
    weight: 0,
    description: 'The agent program (the open page\'s administrator) saves a note there.',
    pre: (model: Model) => hasOpen(model) && agentRunning(model),
    plan(rng: Rng, model: Model, context: { runId?: string }) {
      const n = model.counters.note, token = noteToken(context.runId ?? '', n);
      return { slug: rng.pick(model.config.open), n, token, text: generateNoteText(rng, token, rng.pick(['plain', 'unicode'])).text.trim(), operation: `chaos-open-${context.runId}-${n}` };
    },
    effect(model: Model, params: Record<string, unknown>, result?: Record<string, unknown>) {
      model.counters.note = Math.max(model.counters.note, Number(params.n) + 1);
      if (result?.outcome || result?.uncertain) {
        openState(model).notes[String(params.slug)].push({
          token: params.token,
          text: params.text,
          origin: 'member',
          step: model.step,
          operationId: result.operationId ?? null,
          status: result.outcome === 'accepted' ? 'saved' : 'uncertain',
          at: result.at ?? null,
        });
      }
    },
  },
  'open.anonOffline': {
    weight: 0,
    description: 'An anonymous visitor goes offline (its later saves wait on the device).',
    pre: (model: Model) => visitors(model).some(item => item.online),
    plan: (rng: Rng, model: Model) => ({ profile: rng.pick(visitors(model).filter(item => item.online)).id }),
    effect(model: Model, params: Record<string, unknown>) {
      const visitor = visitors(model).find(item => item.id === params.profile);
      if (visitor) visitor.online = false;
    },
  },
  'open.anonOnline': {
    weight: 0,
    description: 'An offline anonymous visitor comes back online.',
    pre: (model: Model) => visitors(model).some(item => !item.online),
    plan: (rng: Rng, model: Model) => ({ profile: rng.pick(visitors(model).filter(item => !item.online)).id }),
    effect(model: Model, params: Record<string, unknown>) {
      const visitor = visitors(model).find(item => item.id === params.profile);
      if (visitor) visitor.online = true;
    },
  },
};

export const OPEN_INVARIANTS = Object.freeze({
  'open-peers-agree': 'At a heal phase the agent program and every anonymous visitor tab of the open page show the same set of notes.',
  'open-member-writes-kept': 'At a heal phase every note the agent program (a member) saved on the open page, and every anonymous note a visitor saved, is shown by the agent and every visitor tab.',
  'open-readiness-settles': 'At a heal phase every visitor tab of the open page is locally ready with a current snapshot.',
});
