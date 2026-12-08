// Pure parts of the history actions (the `history` preset; executors in history.mjs): action
// definitions and invariant claims.
import { allocate, bump } from './model.mjs';
import { generateNoteText, noteToken } from './text.mjs';

const agentRunning = model => model.agent === 'running';

export const HISTORY_ACTIONS = {
  'history.fill': {
    weight: 0,
    description: 'The agent program saves 16-64 notes on one page (one command-batch), or 256 (four), so the page log holds a long history for devices that join later.',
    pre: model => agentRunning(model) && model.host === 'running',
    plan(rng, model, context) {
      // One batch of 16-64, or four of 64.
      const slug = rng.pick(model.config.pages), count = rng.next() < 0.3 ? 256 : rng.int(16, 64), n = model.counters.note;
      const items = Array.from({ length: count }, (_, i) => {
        const token = noteToken(context.runId, n + i);
        return { n: n + i, token, text: generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji'])).text.trim(), operation: `chaos-fill-${context.runId}-${n + i}` };
      });
      return { slug, items };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.items.at(-1).n + 1);
      params.items.forEach((item, i) => {
        const outcome = result?.results?.[i];
        if (!outcome && !result?.uncertain) return;
        model.notes[params.slug].push({ token: item.token, text: item.text, origin: 'native', step: model.step, operationId: outcome?.operationId ?? null,
          status: outcome?.outcome === 'accepted' ? 'saved' : 'uncertain', at: result?.at ?? null });
      });
    },
  },
  'history.join': {
    weight: 0,
    checks: ['late-join-converges', 'late-join-survives-reload'],
    description: 'A brand-new owner-account browser opens a page with a long history; it must show every saved note and keep working after a reload.',
    pre: model => agentRunning(model) && model.host === 'running' && model.profiles.length < model.config.browsers,
    plan(rng, model) {
      return { profile: allocate(model, 'profile', 'b'), tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.pages) };
    },
    effect(model, params) {
      bump(model, 'profile', params.profile); bump(model, 'tab', params.tab);
      model.profiles.push({ id: params.profile, open: true, online: true, enrolled: [params.slug], lateJoin: params.slug,
        tabs: [{ id: params.tab, slug: params.slug, draft: '' }] });
    },
  },
  'history.lateOp': {
    weight: 0,
    checks: ['late-earlier-op-converges'],
    description: 'The agent program saves a note whose author time lies 20 s to 10 min in the past (never before its own admission, so usually before operations other devices already hold); every open tab of the page must show it.',
    pre: agentRunning,
    plan(rng, model, context) {
      const n = model.counters.note, token = noteToken(context.runId, n);
      return { slug: rng.pick(model.config.pages), n, token, text: generateNoteText(rng, token, 'plain').text.trim(),
        operation: `chaos-late-${context.runId}-${n}`, backMs: rng.int(20_000, 600_000) };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.n + 1);
      if (result?.outcome || result?.uncertain) model.notes[params.slug].push({ token: params.token, text: params.text, origin: 'native', late: true,
        step: model.step, operationId: result.operationId ?? null, status: result.outcome === 'accepted' ? 'saved' : 'uncertain', at: result.authorTimeMs ?? null });
    },
  },
  'release.recover': {
    weight: 0,
    checks: ['pruned-release-recovers'],
    description: 'The agent program recovers an older UI release of a page (`publication-recover`: files found through the release treeRoot from local CAS, peers or the host CAS mirror, verified by SHA-256), including ones the host pruned (it keeps three).',
    pre: model => model.agent === 'running' && model.host === 'running',
    plan: (rng, model) => ({ slug: rng.pick(model.config.pages), pick: rng.int(0, 1_000_000), seq: model.counters.recover ?? 0 }),
    effect(model, params) { model.counters.recover = Math.max(model.counters.recover ?? 0, params.seq + 1); },
  },
};

export const HISTORY_INVARIANTS = Object.freeze({
  'late-join-converges': 'A brand-new device that joins a page with a long history shows every saved note within 120 s.',
  'late-join-survives-reload': 'After a reload, a device that joined late is ready again and shows every saved note.',
  'late-earlier-op-converges': 'A note saved with an author time in the past reaches every open online tab of its page within 60 s.',
  'pruned-release-recovers': 'Every older UI release of a page, pruned by the host or not, is recovered complete (every file found and verified against its SHA-256) and is a chaos UI version.',
});
