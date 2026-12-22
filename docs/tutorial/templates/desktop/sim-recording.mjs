// Recordings of shared simulations (Game of Life drawn together, a Freedoom co-op run): a real
// match, saved so a visitor can play it like a video and take it over at any moment.
//
// A recording is a copy of a match's sealed facts: where it starts (the engine's fresh state, or one
// of the match's snapshots on the shared drive), every seat's sealed inputs from there (the segments
// the log folds, `simulationLedger`) and the final state digests the match's players sealed at
// segment boundaries (their marks and snapshots). Playing it runs the same engine on the same inputs
// through the same rollback core (`createRollback`), so every frame is the frame the players saw;
// each boundary's digest is checked against the sealed one as it plays. It is never live: no seat,
// no input, no peers. Wherever it shows, it is called "Recording".
//
//   captureRecording(match)                     the recording of a sealed range of a match
//   readRecording(value, { profiles })          a recording read from the drive (untrusted), checked
//   recordingTitle(recording, options)          "Recording · Game of Life · saved by Ada · 14 Dec, 09:30"
//   createPlayback({ profile, engine, recording, state })   seek frame by frame on an engine here
//   workerPlayback({ call, spec, bytes, recording, state })  the same on the simulation worker
//
// Pure apart from the engine or worker it is given: no DOM, no network.
import { acceptsInput, createRollback, decodeRuns } from '@tendriller/kit/helpers/simulation-runtime';

export const RECORDING_KIND = 'chronolog-sim-recording/v1';
/** A recording is one file on the shared drive; past this size it is refused. */
export const MAX_RECORDING_BYTES = 2 * 1024 * 1024;
/** Where recordings are kept on the shared drive. */
export const RECORDINGS_DIR = '/shared/recordings';

/** A catalog entry's validated simulation profile. @typedef {ReturnType<typeof import('@tendriller/kit/helpers/simulation-runtime').simulationProfile>} SimProfile */
/** @typedef {{ width: number, height: number, rgba: Uint8ClampedArray<ArrayBuffer> }} SimFrame */
/**
 * What an app's engine does (`createEngine` of the catalog entry's module). `players`, `sounds`
 * and `tic` are Freedoom's and Life's extras.
 * @typedef {object} SimEngine
 * @property {(args: { inputs: Record<string, number | boolean>[], render?: boolean }) => unknown} tick
 * @property {() => Uint8Array<ArrayBuffer>} save
 * @property {(bytes: Uint8Array) => void} restore
 * @property {() => string} stateDigest
 * @property {() => SimFrame} frame
 * @property {() => Record<string, unknown>[]} [players] heads-up values per seat
 * @property {() => unknown[]} [sounds]
 * @property {number} [tic]
 */
/** @typedef {import('./sim-tape.mjs').Segment} Segment */
/** @typedef {[tick: number, digest: string]} BoundaryDigest */
/** @typedef {{ id: string, title: string }} RecordedApp the catalog entry a recording is of */
/** @typedef {{ tick: number, digest: string | null, point: Readonly<import('./sim-tape.mjs').StatePoint> | null }} RecordingBase where it starts; both null for the engine's fresh state */
/**
 * @typedef {{ kind: string, app: string, appTitle: string, windowId: string | null, title: string, base: Readonly<RecordingBase>, until: number, segments: readonly Segment[], finals: readonly BoundaryDigest[], people: readonly string[], savedBy: string, savedAtMs: number }} RecordingData the file's contents
 * @typedef {Readonly<RecordingData & { live: false }>} Recording a checked recording
 */
/** @typedef {{ checked: number, total: number, mismatch: Readonly<{ tick: number, expected: string | undefined, got: string }> | null, against: 'match' | 'recording' }} DigestCheckResult */

const int = Number.isSafeInteger;
/** @returns {value is string} */
const text = (/** @type {unknown} */ value, /** @type {number} */ limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
// The ledger's own limits for a state digest, a drive point and its file
const DIGEST = /^[0-9a-f]{1,64}$/u, SHA = /^[0-9a-f]{64}$/u, FILE = /^[A-Za-z0-9._-]{1,64}$/u;
const CONTROL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/gu;
/** @type {(message: string) => never} */
const fail = message => { throw Object.assign(new TypeError(message), { code: 'recording:invalid' }); };

function validContent(/** @type {unknown} */ c) {
  if (c === undefined) return true;
  if (typeof c === 'string') return SHA.test(c);
  return Boolean(c && typeof c === 'object' && !Array.isArray(c) && JSON.stringify(c).length <= 1024);
}

function readPoint(/** @type {import('./sim-tape.mjs').StatePoint | null} */ point) { // as the file says; checked here
  if (point === null) return null;
  if (!point || typeof point !== 'object' || !FILE.test(point.file) || !SHA.test(point.digest) || !int(point.size) ||
      point.size < 1 || point.size > 4194304 || !int(point.length) || point.length < 1 || point.length > 33554432 ||
      typeof point.gzip !== 'boolean' || !validContent(point.content)) fail('A recording with an invalid start snapshot');
  return Object.freeze({
    file: point.file, size: point.size, length: point.length, digest: point.digest, gzip: point.gzip,
    ...(point.content !== undefined && { content: structuredClone(point.content) }),
  });
}

/**
 * The recording of a sealed range of a match.
 *   app        the catalog entry ({ id, title }), `profile` its simulationProfile
 *   windowId   the match's window (taking over from a moment continues that match while it exists)
 *   base       { tick, digest, point } where it starts: digest and point (the snapshot's drive
 *              point: file, size, length, digest, gzip) null for the engine's fresh state
 *   segments   [k, perSeat] sealed segments from base.tick / segment (others are dropped)
 *   until      the last sealed tick covered (a segment boundary)
 *   finals     [[tick, digest]] the boundary digests the match sealed (those in (base.tick, until] are kept)
 *   people     the players' names; savedBy, savedAtMs, title
 * @param {{ app: RecordedApp, profile: SimProfile, windowId?: string | null, base: { tick: number, digest?: string | null, point?: import('./sim-tape.mjs').StatePoint | null }, segments: readonly Segment[], until: number, finals?: readonly BoundaryDigest[], people?: readonly string[], savedBy?: string, savedAtMs?: number, title?: string }} options
 */
export function captureRecording({ app, profile, windowId, base, segments, until, finals = [], people = [], savedBy, savedAtMs = Date.now(), title }) {
  const S = profile.segment;
  if (!int(base?.tick) || base.tick < 0 || base.tick % S) fail('The recording must start at a segment boundary');
  if (!int(until) || until % S || until <= base.tick) fail('The recording must end at a sealed segment boundary after its start');
  const from = base.tick / S, to = until / S;
  /** @type {Map<number, Segment[1]>} */
  const byK = new Map();
  for (const [k, perSeat] of segments) if (k >= from && k < to && !byK.has(k)) byK.set(k, perSeat);
  /** @type {Map<number, string>} */
  const byTick = new Map();
  for (const [t, d] of finals) if (t > base.tick && t <= until && !byTick.has(t)) byTick.set(t, d);
  const recording = {
    kind: RECORDING_KIND,
    app: app.id,
    appTitle: app.title,
    windowId: windowId ?? null,
    title: title ?? `${app.title} together`,
    base: { tick: base.tick, digest: base.digest ?? null, point: base.point ?? null },
    until,
    // A segment no seat committed to is absent: every seat's neutral input
    segments: [...byK].sort((a, b) => a[0] - b[0]),
    finals: [...byTick].sort((a, b) => a[0] - b[0]),
    people: people.filter(name => text(name, 48)).slice(0, 16),
    savedBy: text(savedBy, 64) ? savedBy : 'Someone',
    savedAtMs,
  };
  if (new TextEncoder().encode(JSON.stringify(recording)).byteLength > MAX_RECORDING_BYTES) {
    fail('This match is too long to save as one recording. Save a shorter stretch.');
  }
  return readRecording(recording, { profiles: { [app.id]: profile } });
}

/**
 * Check a recording read from the drive (anyone who may write there could have written it).
 * `profiles` maps an app id to its simulationProfile. Returns a frozen copy, or throws
 * `recording:invalid`.
 * @param {unknown} input
 * @param {{ profiles: Record<string, SimProfile> }} options
 * @returns {Recording}
 */
export function readRecording(input, { profiles }) {
  const value = /** @type {RecordingData} */ (input); // every field read is checked below
  if (!value || typeof value !== 'object' || value.kind !== RECORDING_KIND) fail('Not a recording');
  const profile = text(value.app, 48) && Object.hasOwn(profiles, value.app) ? profiles[value.app] : null;
  if (!profile) fail('A recording of an app this desktop does not have');
  const S = profile.segment;
  const { base, until } = value;
  if (!base || !int(base.tick) || base.tick < 0 || base.tick % S) fail('A recording with an invalid start');
  if (!int(until) || until % S || until <= base.tick || until > profile.limit) fail('A recording with an invalid end');
  if (base.digest !== null && !(typeof base.digest === 'string' && DIGEST.test(base.digest))) fail('A recording with an invalid start digest');
  const point = readPoint(base.point);
  if ((point === null) !== (base.digest === null)) fail('A start snapshot needs its digest');
  if (!Array.isArray(value.segments) || value.segments.length > until / S - base.tick / S) fail('A recording with too many segments');
  let last = base.tick / S - 1;
  for (const entry of value.segments) {
    if (!Array.isArray(entry) || entry.length !== 2 || !int(entry[0]) || entry[0] <= last || entry[0] >= until / S) fail('Recording segments out of order');
    last = entry[0];
    const perSeat = entry[1];
    if (!Array.isArray(perSeat) || perSeat.length !== profile.seats) fail('A recording segment with the wrong number of players');
    for (const runs of perSeat) {
      if (runs === null) continue;
      let vectors = null;
      try { vectors = decodeRuns(profile, runs, S); } catch { /* refused below */ }
      if (!vectors || !vectors.every(v => acceptsInput(profile, v))) fail('A recording segment with invalid inputs');
    }
  }
  if (!Array.isArray(value.finals) || value.finals.length > until / S) fail('A recording with invalid digests');
  let prev = base.tick;
  for (const entry of value.finals) {
    if (!Array.isArray(entry) || entry.length !== 2 || !int(entry[0]) || entry[0] <= prev || entry[0] > until ||
        entry[0] % S || typeof entry[1] !== 'string' || !DIGEST.test(entry[1])) fail('A recording with invalid digests');
    prev = entry[0];
  }
  if (!Array.isArray(value.people) || value.people.length > 16 || !value.people.every(name => text(name, 48))) fail('A recording with invalid names');
  for (const field of /** @type {const} */ (['title', 'appTitle', 'savedBy'])) if (!text(value[field], 80) || !value[field].replace(CONTROL, '')) fail(`A recording without a ${field}`);
  if (value.windowId !== null && !(typeof value.windowId === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/u.test(value.windowId))) fail('A recording with an invalid window');
  if (!int(value.savedAtMs) || value.savedAtMs < 0) fail('A recording without its time');
  return Object.freeze({
    kind: RECORDING_KIND, app: value.app, appTitle: value.appTitle.replace(CONTROL, ''), windowId: value.windowId,
    title: value.title.replace(CONTROL, ''),
    base: Object.freeze({ tick: base.tick, digest: base.digest, point }), until,
    segments: Object.freeze(value.segments.map(entry => /** @type {Segment} */ (Object.freeze([entry[0], entry[1]])))),
    finals: Object.freeze(value.finals.map(entry => /** @type {BoundaryDigest} */ (Object.freeze([entry[0], entry[1]])))),
    people: Object.freeze(value.people.map(name => name.replace(CONTROL, ''))),
    savedBy: value.savedBy.replace(CONTROL, ''), savedAtMs: value.savedAtMs,
    // A recording is never live, whatever the file says
    live: false,
  });
}

/**
 * What a recording is called wherever it shows. It always starts with "Recording": a recording is
 * never shown as people playing now.
 * @param {Pick<Recording, 'appTitle' | 'savedBy' | 'savedAtMs'>} recording
 * @param {{ locale?: Intl.LocalesArgument, timeZone?: string }} [options]
 */
export function recordingTitle(recording, { locale, timeZone } = {}) {
  const when = new Date(recording.savedAtMs).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });
  return `Recording · ${recording.appTitle} · saved by ${recording.savedBy} · ${when}`;
}

/** The ticks a player shows as m:ss. */
export function recordingClock(/** @type {{ hz: number }} */ profile, /** @type {number} */ tick) {
  const seconds = Math.floor(tick / profile.hz);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/**
 * The boundary digests seen while playing, against the match's sealed ones. `sealed` is the match's
 * own ledger (sim-tape.mjs `sealedFinals` of its window, while the window is in the log): the copy
 * is held to what the players sealed. Without it the copy can only be held to the digests saved in
 * it, which whoever rewrote its inputs could have rewritten too: `against` says which (`match` or
 * `recording`). `add(finals)` takes [[tick, digest]]; `result()` is { checked, total, mismatch,
 * against } where mismatch is the first { tick, expected, got }, else null.
 * @param {Pick<Recording, 'finals' | 'until'> & { base: { tick: number } }} recording
 * @param {{ sealed?: BoundaryDigest[] | null }} [options]
 */
export function createDigestCheck(recording, { sealed = null } = {}) {
  const ledger = Array.isArray(sealed)
    ? new Map(sealed.filter(([t]) => t > recording.base.tick && t <= recording.until)) : null;
  const expected = ledger ?? new Map(recording.finals);
  /** @type {DigestCheckResult['against']} */
  const against = ledger ? 'match' : 'recording';
  /** @type {Map<number, string>} */
  const seen = new Map();
  return {
    add(/** @type {BoundaryDigest[] | undefined} */ finals) { for (const [t, d] of finals ?? []) if (expected.has(t)) seen.set(t, d); },
    /** @returns {DigestCheckResult} */
    result() {
      let mismatch = null;
      for (const [t, got] of [...seen].sort((a, b) => a[0] - b[0])) {
        if (expected.get(t) !== got) { mismatch = Object.freeze({ tick: t, expected: expected.get(t), got }); break; }
      }
      return Object.freeze({ checked: seen.size, total: expected.size, mismatch, against });
    },
  };
}

/**
 * The player's words for a digest check (`createDigestCheck`'s result), `clock(tick)` a moment as
 * m:ss: "the match's sealed state" only when held to the match's own ledger.
 * @param {DigestCheckResult} result
 * @param {(tick: number) => string} clock
 */
export function digestCheckText({ checked, total, mismatch, against }, clock) {
  if (mismatch) {
    return against === 'match'
      ? `This copy differs from the match at ${clock(mismatch.tick)}: it was changed after the match sealed it. What follows is not what was played.`
      : `This copy contradicts itself at ${clock(mismatch.tick)}: its inputs do not reach the state saved with it. What follows is not what was played.`;
  }
  if (!total) return 'This copy has no sealed checkpoints to compare against.';
  return against === 'match'
    ? `Matches the match's sealed state at ${checked} of ${total} checkpoints so far.`
    : `Agrees with the digests saved in this copy at ${checked} of ${total} checkpoints so far. Its match is not in the log here, so nothing holds the copy to what was played.`;
}

function needsState(/** @type {Recording} */ recording, /** @type {Uint8Array | null} */ state) {
  if (recording.base.point && !(state instanceof Uint8Array)) {
    throw Object.assign(Error('The recording starts at a snapshot: read it first'), { code: 'recording:no_state' });
  }
}
const clampTick = (/** @type {Recording} */ recording, /** @type {number} */ target) => Math.max(recording.base.tick, Math.min(recording.until, Math.floor(target)));

/**
 * Play `recording` on `engine`, a fresh engine of its app (`createEngine` of the catalog entry),
 * with simulation profile `profile`. `state` is the start snapshot's bytes when it starts at one.
 *   seek(t)   the state at tick t (from the start again when t is behind): { tick }
 *   frame()   the engine's frame now; digest() its state digest
 *   check()   createDigestCheck's result for the boundaries played so far (held to `sealed`, the
 *             match's ledger digests, when given)
 * `live` is false: a playback has no seat and takes no input.
 * @param {{ profile: SimProfile, engine: SimEngine, recording: Recording, state?: Uint8Array | null, sealed?: BoundaryDigest[] | null }} options
 */
export function createPlayback({ profile, engine, recording, state = null, sealed = null }) {
  needsState(recording, state);
  const fresh = engine.save();
  const check = createDigestCheck(recording, { sealed });
  let rb = start();
  function start() {
    // needsState: a recording with a start point has its state
    engine.restore(recording.base.point ? /** @type {Uint8Array} */ (state) : fresh);
    if (recording.base.digest && engine.stateDigest() !== recording.base.digest) {
      throw Object.assign(Error('The recording\'s start does not match its digest'), { code: 'recording:base_mismatch' });
    }
    const next = createRollback({ profile, engine, tick: recording.base.tick, finalsLimit: Infinity });
    next.durable({ sealed: recording.until, segments: recording.segments });
    return next;
  }
  return Object.freeze({
    live: false,
    start: recording.base.tick,
    end: recording.until,
    get tick() { return rb.tick; },
    seek(/** @type {number} */ target, { render = true } = {}) {
      const t = clampTick(recording, target);
      if (t < rb.tick) rb = start();
      if (t > rb.tick && rb.advance(t, { render }).lost) {
        throw Object.assign(Error('The recording does not cover this moment'), { code: 'recording:lost' });
      }
      check.add(rb.finals());
      return { tick: rb.tick };
    },
    frame: () => engine.frame(),
    digest: () => engine.stateDigest(),
    check: () => check.result(),
  });
}

/**
 * The same playback on the simulation worker (sim/simulation-worker.mjs), so a long match plays
 * off the page's thread. `call(op, args)` is the worker's call; `spec` the catalog entry, `bytes`
 * its data. `seek(t)` resolves to { tick, frame }: forward steps continue the match, a step back
 * rebuilds from the start. Seeks are serialized; the newest wins.
 * @param {{ call: import('./sim/simulation-worker.mjs').WorkerCall, spec: import('./sim/simulation-worker.mjs').EngineSpec, bytes: Uint8Array | undefined, recording: Recording, state?: Uint8Array | null, sealed?: BoundaryDigest[] | null }} options
 */
export function workerPlayback({ call, spec, bytes, recording, state = null, sealed = null }) {
  needsState(recording, state);
  const check = createDigestCheck(recording, { sealed });
  const durable = { sealed: recording.until, segments: recording.segments };
  const start = { state: recording.base.point ? state : null, digest: recording.base.digest ?? undefined, tick: recording.base.tick };
  /** @type {Promise<unknown>} */
  let chain = Promise.resolve();
  let tick = /** @type {number | null} */ (null), wanted = /** @type {number | null} */ (null);
  /** @returns {Promise<{ tick: number, frame: import('./sim/simulation-worker.mjs').WorkerFrame | null }>} */
  async function to(/** @type {number} */ t) {
    if (tick === null) {
      await call('boot', { spec, seat: -1, bytes, ...start });
      await call('step', { durable, target: start.tick });
      tick = start.tick;
    }
    if (t < tick) {
      // Rebuild to t (the worker starts over from the start); everything after it stays sealed
      const r = await call('replay', { spec, ...start, segments: recording.segments, until: t });
      check.add(r.finals);
      await call('step', { durable: { sealed: recording.until, segments: [] }, target: r.tick });
      tick = r.tick;
      return { tick, frame: r.frame };
    }
    const r = await call('step', { target: t });
    check.add(r.finals);
    if (r.lost) throw Object.assign(Error('The recording does not cover this moment'), { code: 'recording:lost' });
    tick = r.tick;
    return { tick, frame: r.frame ?? null };
  }
  return Object.freeze({
    live: false,
    start: recording.base.tick,
    end: recording.until,
    get tick() { return tick ?? recording.base.tick; },
    seek(/** @type {number} */ target) {
      const t = clampTick(recording, target);
      wanted = t;
      const job = chain.then(() => (wanted === t ? to(t) : null));
      chain = job.catch(() => {});
      return job;
    },
    check: () => check.result(),
  });
}
