// Pure parts of the history actions (the `history` preset; executors in history.mjs): action
// definitions, invariant claims and the checks over decoded history manifests.
import { allocate, bump, isOwnerProfile, liveTabs } from './model.mjs';
import { generateNoteText, noteToken } from './text.mjs';

const agentRunning = model => model.agent === 'running';
/** Notes `history.seal` may save to wake the checkpoint writer (one per 12 s of its 120 s wait). */
export const SEAL_POKES = 9;
const onlineOwnerTabs = (model, slug) => liveTabs(model).filter(({ profile, tab }) => isOwnerProfile(profile) && profile.online && (!slug || tab.slug === slug));

/**
 * The parts of a manifest the invariants use: segments ({ hash, kind, firstSeq, lastSeq, count, bytes, covered }),
 * the state snapshot (outputRef, coversThroughSeq, opCount) and coverage, all JSON-safe.
 */
export function summarizeManifest(manifest) {
  if (!manifest || !Array.isArray(manifest.segments)) return { error: 'no history manifest' };
  const number = value => typeof value === 'bigint' ? Number(value) : value;
  const snapshot = manifest.stateSnapshot ?? null;
  return {
    revision: number(manifest.revision) ?? null,
    segments: manifest.segments.map(segment => ({ hash: segment.hash, kind: segment.kind, firstSeq: number(segment.firstSeq), lastSeq: number(segment.lastSeq),
      count: number(segment.count), bytes: number(segment.bytes), ...(segment.covered === true ? { covered: true } : {}) })),
    snapshot: snapshot ? { outputRef: snapshot.outputRef ?? null, coversThroughSeq: number(snapshot.coversThroughSeq) ?? null, opCount: number(snapshot.bundle?.opCount) ?? null } : null,
    closedThroughMs: number(manifest.coverage?.ops?.closedThroughMs) ?? null,
  };
}

/** Segments a device that adopted the manifest's snapshot as trusted never needs (they hold covered history). */
export function coveredSegments(manifest) {
  if (!manifest || manifest.error) return [];
  const through = manifest.snapshot?.coversThroughSeq;
  return manifest.segments.filter(segment => segment.covered === true || (segment.kind === 'ops' && Number.isFinite(through) && segment.lastSeq <= through));
}

/**
 * checkpoint-boot-no-covered-download: segment fetches (`hashes`) of a device that adopted a trusted
 * snapshot, against the covered segments of every manifest seen since (`manifests`).
 */
export function checkCoveredDownloads({ device, slug, hashes, manifests, trusted }) {
  if (!trusted) return [];
  const covered = new Map(manifests.flatMap(coveredSegments).map(segment => [segment.hash, segment]));
  const fetched = [...new Set(hashes)].filter(hash => covered.has(hash));
  return fetched.length ? [{ invariant: 'checkpoint-boot-no-covered-download', device, slug, segments: fetched.map(hash => covered.get(hash)) }] : [];
}

export const HISTORY_ACTIONS = {
  'history.fill': {
    weight: 0,
    description: 'The agent program saves 16-64 notes on one page (one command-batch), or 256 (four), enough uncovered operations for an administrator tab\'s checkpoint writer to seal a snapshot and for the host to archive a whole segment it covers.',
    pre: model => agentRunning(model) && model.host === 'running',
    plan(rng, model, context) {
      // One batch of 16-64, or four of 64: 256 envelopes, a whole history archive segment once a snapshot covers them.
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
  'history.seal': {
    weight: 0,
    description: 'Keep an administrator tab open on a page until the host\'s history head names a newer sealed snapshot (or 120 s pass); every 12 s the agent saves a small note, because a checkpoint writer whose delay ran out during a quiet spell writes after the next completed sync. Records the archived segments.',
    pre: model => model.host === 'running' && onlineOwnerTabs(model).length > 0,
    plan(rng, model, context) {
      const { profile, tab } = rng.pick(onlineOwnerTabs(model));
      const n = model.counters.note;
      return { profile: profile.id, tab: tab.id, slug: tab.slug, pokes: Array.from({ length: SEAL_POKES }, (_, i) => ({ n: n + i, token: noteToken(context.runId, n + i),
        text: `${noteToken(context.runId, n + i)} seal`, operation: `chaos-seal-${context.runId}-${n + i}` })) };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.pokes.at(-1).n + 1);
      for (const poke of result?.pokes ?? []) {
        const item = params.pokes.find(entry => entry.operation === poke.operation);
        if (item) model.notes[params.slug].push({ token: item.token, text: item.text, origin: 'native', step: model.step, operationId: poke.operationId ?? null,
          status: poke.outcome === 'accepted' ? 'saved' : 'uncertain', at: poke.at ?? null });
      }
    },
  },
  'history.join': {
    weight: 0,
    checks: ['checkpoint-boot-converges', 'checkpoint-boot-no-covered-download', 'checkpoint-boot-survives-reload'],
    description: 'A brand-new owner-account browser opens a page (admitted by an online member) and boots from its sealed snapshot (waiting up to 90 s for one, with the same agent pokes as history.seal); it must converge, never fetch covered history segments, and keep working after a reload.',
    pre: model => agentRunning(model) && model.host === 'running' && model.profiles.length < model.config.browsers,
    plan(rng, model, context) {
      const n = model.counters.note;
      return { profile: allocate(model, 'profile', 'b'), tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.pages),
        pokes: Array.from({ length: SEAL_POKES }, (_, i) => ({ n: n + i, token: noteToken(context.runId, n + i), text: `${noteToken(context.runId, n + i)} seal`, operation: `chaos-seal-${context.runId}-${n + i}` })) };
    },
    effect(model, params, result) {
      if (params.pokes) HISTORY_ACTIONS['history.seal'].effect(model, params, result);
      bump(model, 'profile', params.profile); bump(model, 'tab', params.tab);
      model.profiles.push({ id: params.profile, open: true, online: true, enrolled: [params.slug], checkpointJoin: params.slug,
        tabs: [{ id: params.tab, slug: params.slug, draft: '' }] });
    },
  },
  'history.lateOp': {
    weight: 0,
    checks: ['late-earlier-op-converges'],
    description: 'The agent program saves a note whose author time lies 20 s to 10 min in the past (never before its own admission, so usually before the latest checkpoint); every open tab of the page must show it.',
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
  'history.bigState': {
    weight: 0,
    description: 'A tab saves an operation on a page\'s `big` topic (installed by the agent program on first use) that appends a 256 KiB-3 MiB string to the topic state, driving it toward (and past) the 16 MiB topic state cap; snapshots grow with it.',
    pre: model => model.agent === 'running' && model.host === 'running' && liveTabs(model).some(({ profile }) => profile.online),
    plan(rng, model) {
      const { profile, tab } = rng.pick(liveTabs(model).filter(({ profile }) => profile.online));
      return { profile: profile.id, tab: tab.id, slug: tab.slug, kib: rng.pick([256, 1024, 2048, 3072]), seq: model.counters.big ?? 0 };
    },
    effect(model, params) {
      model.counters.big = Math.max(model.counters.big ?? 0, params.seq + 1);
      (model.bigState ??= {})[params.slug] = true;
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
  'checkpoint-boot-converges': 'A brand-new device that joins a page with a sealed snapshot shows every saved note within 120 s.',
  'checkpoint-boot-no-covered-download': 'A device that adopted a trusted snapshot never fetches a history segment that snapshot covers (covered control or envelope segments, op segments through coversThroughSeq).',
  'checkpoint-boot-survives-reload': 'After a reload, a device that booted from a snapshot is ready again, shows every saved note, and still fetches no covered segment.',
  'late-earlier-op-converges': 'A note saved with an author time before the latest checkpoint reaches every open online tab of its page within 60 s.',
  'pruned-release-recovers': 'Every older UI release of a page, pruned by the host or not, is recovered complete (every file found and verified against its SHA-256) and is a chaos UI version.',
  'large-state-converges': 'At a heal phase every member tab of a page holds the same multi-megabyte `big` topic state as the agent program (operations past the 16 MiB cap rejected the same way everywhere).',
});

/** large-state-converges over one heal's observations: every view's summary of the `big` topic equals the agent's. */
export function compareBigState(agent, tabs) {
  if (!agent || agent.error) return [];
  return Object.entries(tabs).filter(([, view]) => !view || view.error || view.digest !== agent.digest)
    .map(([id, view]) => ({ invariant: 'large-state-converges', view: id, agent, observed: view ?? null }));
}
