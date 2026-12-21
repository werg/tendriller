// Recordings of shared simulations (templates/desktop/sim-recording.mjs): a real Game of Life match
// played by two seats is saved, and playing the recording shows exactly the frames the players saw,
// tick for tick, checked against the digests the match sealed. It plays from a mid-match snapshot
// the same way, seeks back and forth, plays the same on the simulation worker, and a recording whose
// inputs or start were altered is caught.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import { encodeRuns, ledgerProfile, namedInputs, simulationLedger, simulationProfile } from '../../docs/tutorial/shared/helpers/simulation-runtime.mjs';
import { adoptRecording, recordMatch, sealedFinals } from '../../docs/tutorial/templates/desktop/sim-tape.mjs';
import { createEngine } from '../../docs/tutorial/templates/desktop/life-engine.mjs';
import { simulations } from '../../docs/tutorial/templates/desktop/simulation-catalog.mjs';
import {
  RECORDING_KIND, captureRecording, createPlayback, readRecording, recordingTitle, workerPlayback,
} from '../../docs/tutorial/templates/desktop/sim-recording.mjs';

const spec = simulations.find(app => app.id === 'life');
const profile = simulationProfile(spec);
const S = profile.segment;
const asset = JSON.parse(readFileSync(new URL('../../docs/tutorial/templates/desktop/life.json', import.meta.url), 'utf8'));
const board = new Uint8Array(gunzipSync(Buffer.from(asset.data, 'base64')));
const engineOf = () => createEngine({ board, seats: profile.seats });
const hash = frame => createHash('sha256').update(frame.rgba).digest('hex');
const app = { id: 'life', title: 'Game of Life' };
const profiles = { life: profile };
const fresh = { tick: 0, digest: null, point: null };
// A snapshot's drive point (the bytes themselves stay on the drive; a player reads them first)
const pointOf = file => ({ file, size: 100, length: 4096, digest: 'c'.repeat(64), gzip: true });
const stored = recording => readRecording(JSON.parse(JSON.stringify(recording)), { profiles });

// The real simulation worker module, its messages answered in this process
async function simulationWorker() {
  const posted = [];
  globalThis.self = { postMessage: message => posted.push(message) };
  await import('../../docs/tutorial/templates/desktop/sim/simulation-worker.mjs?' + Math.random());
  const { onmessage } = globalThis.self;
  let next = 0;
  return async (op, args) => {
    const id = ++next;
    await onmessage({ data: { id, op, ...structuredClone(args) } });
    const reply = posted.find(message => message.id === id);
    if (reply.error) throw Error(reply.error);
    return reply.result;
  };
}

// Two people drawing: seat 0 draws a line, seat 1 stamps gliders, seats 2 and 3 are empty
function inputsAt(t) {
  const none = [0, 0, 0, 0, 0];
  const v0 = t % 9 === 0 ? [1, (10 + t) % 96, (5 + (t >> 1)) % 64, 0, 0] : none;
  const v1 = t % 17 === 5 ? [3, (40 + t) % 96, (30 + t) % 64, t % 4, 0] : none;
  return [v0, v1, none, none];
}

/** The match as its players saw it: every tick's frame, every boundary's state and digest. */
async function originalMatch(segments) {
  const engine = await engineOf();
  const frames = [null], states = new Map([[0, engine.save()]]), finals = [];
  for (let t = 0; t < segments * S; t++) {
    engine.tick({ inputs: namedInputs(profile, inputsAt(t)), render: true });
    frames.push(hash(engine.frame()));
    if ((t + 1) % S === 0) {
      states.set(t + 1, engine.save());
      finals.push([t + 1, engine.stateDigest()]);
    }
  }
  // The log's sealed segments: each seat's runs, null for a seat that committed nothing
  const sealed = Array.from({ length: segments }, (_, k) => [k, Array.from({ length: profile.seats }, (_, seat) => {
    const vectors = Array.from({ length: S }, (_, i) => inputsAt(k * S + i)[seat]);
    return vectors.every(v => v.every(x => x === 0)) ? null : encodeRuns(vectors);
  })]);
  return { frames, states, finals, sealed, digestAt: t => finals.find(([tick]) => tick === t)?.[1] ?? null };
}

test('a recording plays the frames the players saw, tick for tick, and every sealed digest matches', async () => {
  const match = await originalMatch(6);
  const recording = captureRecording({ app, profile, windowId: 'gui-life-1', base: fresh,
    segments: match.sealed, until: 6 * S, finals: match.finals, people: ['Calm Otter 3f', 'Brave Fox 10'], savedBy: 'Ada', savedAtMs: 1_765_700_000_000 });
  // Stored as JSON on the drive and read back, as a visitor's Desktop reads it; a file that claims
  // to be live is still a recording
  const read = readRecording({ ...JSON.parse(JSON.stringify(recording)), live: true }, { profiles });
  assert.equal(read.kind, RECORDING_KIND);
  assert.equal(read.live, false, 'a file that claims to be live is still a recording');
  assert.match(recordingTitle(read, { locale: 'en-GB', timeZone: 'UTC' }), /^Recording · Game of Life · saved by Ada · /u, 'its title always says Recording');

  const playback = createPlayback({ profile, engine: await engineOf(), recording: read });
  assert.equal(playback.live, false, 'a playback has no seat and takes no input');
  for (let t = 1; t <= 6 * S; t++) {
    playback.seek(t);
    assert.equal(hash(playback.frame()), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 6, total: 6, mismatch: null });
  // Seeking back replays from the start; forward again lands on the same frames
  playback.seek(2 * S + 5);
  assert.equal(hash(playback.frame()), match.frames[2 * S + 5]);
  playback.seek(4 * S);
  assert.equal(playback.digest(), match.digestAt(4 * S));
  assert.equal(hash(playback.frame()), match.frames[4 * S]);
});

test('a recording that starts at a mid-match snapshot plays the same frames from there', async () => {
  const match = await originalMatch(5);
  const recording = captureRecording({ app, profile, windowId: null,
    base: { tick: 2 * S, digest: match.digestAt(2 * S), point: pointOf('snap-1') },
    segments: match.sealed, until: 5 * S, finals: match.finals, savedBy: 'Ada', savedAtMs: 1 });
  assert.equal(recording.segments.length, 3, 'only the segments it covers');
  assert.equal(recording.finals.length, 3);
  assert.throws(() => createPlayback({ profile, engine: {}, recording }), error => error.code === 'recording:no_state');
  const playback = createPlayback({ profile, engine: await engineOf(), recording: stored(recording), state: match.states.get(2 * S) });
  assert.equal(playback.tick, 2 * S);
  for (const t of [2 * S + 1, 3 * S, 4 * S + 7, 5 * S]) {
    playback.seek(t);
    assert.equal(hash(playback.frame()), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 3, total: 3, mismatch: null });
});

test('the simulation worker plays a recording to the same frames, forward and back, and never takes a seat', async () => {
  const match = await originalMatch(5);
  const recording = stored(captureRecording({ app, profile, windowId: null, base: { tick: S, digest: match.digestAt(S), point: pointOf('snap-2') },
    segments: match.sealed, until: 5 * S, finals: match.finals, savedBy: 'Ada', savedAtMs: 1 }));
  const call = await simulationWorker();
  const playback = workerPlayback({ call, spec, bytes: board, recording, state: match.states.get(S) });
  assert.equal(playback.live, false);
  for (const t of [S + 1, S + 2, 3 * S, 4 * S + 3, 2 * S + 9, 5 * S, S]) {
    const { tick, frame } = await playback.seek(t);
    assert.equal(tick, t);
    if (t > S) assert.equal(hash(frame), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 4, total: 4, mismatch: null });
  // A burst of seeks (a dragged slider) ends on the newest
  const burst = [S + 3, 2 * S, 3 * S + 1].map(t => playback.seek(t));
  const results = await Promise.all(burst);
  assert.deepEqual(results.slice(0, 2), [null, null]);
  assert.equal(hash(results[2].frame), match.frames[3 * S + 1]);
});

test('an altered recording is caught: changed inputs differ from the sealed digests, a changed start is refused', async () => {
  const match = await originalMatch(5);
  const honest = captureRecording({ app, profile, windowId: null, base: fresh,
    segments: match.sealed, until: 5 * S, finals: match.finals, savedBy: 'Ada', savedAtMs: 1 });
  // Someone rewrote seat 0's inputs in segment 2: the frames change from there, and the first
  // boundary after it no longer matches what the match sealed
  const forged = JSON.parse(JSON.stringify(honest));
  forged.segments[2][1][0] = encodeRuns(Array.from({ length: S }, () => [9, 50, 30, 0, 0]));
  const playback = createPlayback({ profile, engine: await engineOf(), recording: readRecording(forged, { profiles }) });
  playback.seek(5 * S);
  const { checked, mismatch } = playback.check();
  assert.equal(checked, 5);
  assert.equal(mismatch?.tick, 3 * S, 'caught at the end of the altered segment');
  assert.equal(mismatch.expected, match.digestAt(3 * S));

  // A start snapshot that is not the state its digest names
  const snapshot = captureRecording({ app, profile, windowId: null, base: { tick: S, digest: match.digestAt(S), point: pointOf('snap-3') },
    segments: match.sealed, until: 3 * S, finals: match.finals, savedBy: 'Ada', savedAtMs: 1 });
  await assert.rejects(async () => createPlayback({ profile, engine: await engineOf(), recording: stored(snapshot), state: match.states.get(2 * S) }),
    error => error.code === 'recording:base_mismatch', 'a start that is not the state its digest names is refused');

  // Malformed files are refused before anything runs
  const bad = [
    { ...honest, kind: 'something-else' },
    { ...honest, app: 'doom' },
    { ...honest, until: honest.until + 1 },
    { ...honest, segments: [honest.segments[1], honest.segments[0]] },
    { ...honest, segments: [[0, [null]]] },
    { ...honest, segments: [[0, [[[S, [99, 0, 0, 0, 0]]], null, null, null]]] },
    { ...honest, finals: [[S + 1, 'ab'.repeat(8)]] },
    { ...honest, savedBy: '' },
    { ...honest, savedBy: '\u202e' },
    { ...honest, base: { tick: 0, digest: 'ab', point: null } },
    { ...honest, base: { tick: S, digest: 'ab', point: { ...pointOf('x'), file: '../etc' } } },
  ];
  for (const value of bad) assert.throws(() => readRecording(JSON.parse(JSON.stringify(value)), { profiles }), error => error.code === 'recording:invalid');
  assert.throws(() => captureRecording({ app, profile, windowId: null, base: { ...fresh, tick: 1 }, segments: [], until: S, savedBy: 'x' }),
    /segment boundary/u);
});

test('a match saved from the log (inline segments, a compacted tape file, the players\' marks) plays as it was played', async () => {
  const match = await originalMatch(6);
  const sha = text => createHash('sha256').update(text).digest('hex');
  const ledger = simulationLedger({ life: ledgerProfile(spec) }, sha);
  // The shared drive: tape files are staged in chunks, as the window writes them
  const cas = new Map();
  let casSeq = 0;
  const session = {
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: {
      unpublished: 0,
      async put(bytes) {
        const hash = String(++casSeq).padStart(64, '0');
        cas.set(hash, new Uint8Array(bytes));
        return { visibility: 'public', hash, bytes: bytes.byteLength };
      },
      async get(ref) { return cas.get(ref?.hash) ?? null; },
    },
  };
  const os = {};
  let w = { id: 'gui-life-1', appName: 'life', seats: [{ author: 'ada' }, { author: 'bo' }, null, null], sim: ledger.open('life') };
  const apply = result => { assert.equal(result.ok, true, result.code); w = result.w; };
  for (let k = 0; k < 6 + profile.lag; k++) {
    for (const [seat, author] of [[0, 'ada'], [1, 'bo']]) {
      const runs = k < 6 ? encodeRuns(Array.from({ length: S }, (_, i) => inputsAt(k * S + i)[seat])) : [[S, [0, 0, 0, 0, 0]]];
      // Each player marks the digest of the newest boundary it has sealed
      const sealedTick = (k - profile.lag + 1) * S;
      const mark = sealedTick > 0 && sealedTick <= 6 * S ? [sealedTick, match.digestAt(sealedTick)] : undefined;
      apply(ledger.input(w, { seat, k, runs, ...(mark && { mark }) }, author));
    }
    if (k === 4) {
      // Compact the first sealed segments into a CAS-backed tape blob
      const to = w.sim.sealed, text = ledger.tapeText(w.sim.base, to, w.sim.tail);
      const content = await session.content.put(new TextEncoder().encode(text));
      apply(ledger.tape(w, { from: w.sim.base, to, point: { file: 'tape-1', size: text.length, digest: sha(text), content } }, 'ada'));
    }
  }
  assert.ok(w.sim.tape.length === 1 && w.sim.sealed >= 6, 'part on a tape file, part inline');
  assert.equal(sealedFinals(w.sim).length, 6);
  const recording = stored(await recordMatch({ os, session, app, profile, win: w, people: ['Ada', 'Bo'], savedBy: 'Ada', savedAtMs: 1 }));
  assert.equal(recording.until, w.sim.sealed * S);
  const playback = createPlayback({ profile, engine: await engineOf(), recording });
  for (const t of [1, S, 2 * S + 3, 6 * S]) {
    playback.seek(t);
    assert.equal(hash(playback.frame()), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 6, total: 6, mismatch: null });

  // Where the players' digests disagree, the recording stops before it
  const split = { ...w, sim: { ...w.sim, split: 3 * S, marks: [...w.sim.marks, [3 * S, 'ffff', 1]] } };
  const shorter = await recordMatch({ os, session, app, profile, win: split, savedBy: 'Ada', savedAtMs: 1 });
  assert.equal(shorter.until, 3 * S, 'the recording stops where the replicas disagree');
  assert.deepEqual(shorter.finals.map(([t]) => t), [S, 2 * S], 'a disputed digest is not kept');
});

test('a recording whose window is closed is taken over: its inputs are staged as a tape, and the new match starts where the recording was', async () => {
  const match = await originalMatch(5);
  const sha = text => createHash('sha256').update(text).digest('hex');
  const ledger = simulationLedger({ life: ledgerProfile(spec) }, sha);
  const cas = new Map();
  let casSeq = 0;
  const session = {
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: {
      unpublished: 0,
      async put(bytes) {
        const hash = String(++casSeq).padStart(64, '0');
        cas.set(hash, new Uint8Array(bytes));
        return { visibility: 'public', hash, bytes: bytes.byteLength };
      },
      async get(ref) { return cas.get(ref?.hash) ?? null; },
    },
  };
  const os = {};
  for (const [base, point] of [[fresh, null], [{ tick: S, digest: match.digestAt(S), point: pointOf('snap-4') }, pointOf('snap-4')]]) {
    const recording = stored(captureRecording({ app, profile, windowId: 'gui-closed', base, segments: match.sealed, until: 5 * S, finals: match.finals, savedBy: 'Ada', savedAtMs: 1 }));
    await assert.rejects(adoptRecording({ os, session, profile, recording, tick: base.tick }), /Play a little further/u);
    const origin = await adoptRecording({ os, session, profile, recording, tick: 4 * S });
    const r = ledger.adopt('life', JSON.parse(JSON.stringify(origin)));
    assert.equal(r.ok, true, r.code);
    assert.equal(r.origin.recorded, true, 'the new match says it came from a recording');
    const win = { id: 'gui-new', appName: 'life', seats: [null, null, null, null], sim: ledger.open('life', r.origin) };
    assert.equal(win.sim.start, 4, 'the new match starts at the moment taken over');
    // Anyone joining rebuilds it from the same inputs: the frames are the recording's
    const again = stored(await recordMatch({ os, session, app, profile, win, savedBy: 'Bo', savedAtMs: 2 }));
    assert.deepEqual([again.base.tick, again.until], [base.tick, 4 * S]);
    const playback = createPlayback({ profile, engine: await engineOf(), recording: again, ...(point && { state: match.states.get(S) }) });
    playback.seek(4 * S);
    assert.equal(hash(playback.frame()), match.frames[4 * S], 'the new match continues from the frame the players saw');
  }
  // The window manager refuses an origin that does not fit together
  const ok = await adoptRecording({ os, session, profile, recording: stored(captureRecording({ app, profile, windowId: null, base: fresh, segments: match.sealed, until: 3 * S, savedBy: 'Ada', savedAtMs: 1 })), tick: 3 * S });
  for (const bad of [
    { ...ok, to: ok.to + 1 },
    { ...ok, parts: [] },
    { ...ok, parts: [{ ...ok.parts[0], from: 1 }] },
    { ...ok, parts: [{ ...ok.parts[0], digest: 'x' }] },
    { ...ok, from: 1 },
    { ...ok, snap: { ...pointOf('s'), tick: 0, state: 'zz' } },
  ]) assert.equal(ledger.adopt('life', bad).ok, false, JSON.stringify(bad).slice(0, 120));
  assert.equal(ledger.adopt('doom', ok).code, 'wm:sim_missing');
});

test('merged tapes read back exactly as sealed, for the match and for a take-over of it; a changed file is caught', async () => {
  const { simTape } = await import('../../docs/tutorial/templates/desktop/sim-tape.mjs');
  const { seatFacts, tapeMerge } = await import('../../docs/tutorial/shared/helpers/simulation-runtime.mjs');
  const sha = text => createHash('sha256').update(text).digest('hex');
  const ledger = simulationLedger({ life: ledgerProfile(spec) }, sha);
  const cas = new Map();
  const session = { content: { get: async ref => cas.get(ref?.hash) ?? null } };
  const store = (text, file) => {
    const bytes = new TextEncoder().encode(text), hash = sha(text);
    cas.set(hash, bytes);
    return { file, size: bytes.length, digest: hash, content: { hash } };
  };
  const apply = r => { assert.ok(r.ok, r.code); return r.w; };
  let w = { id: 'gui-life-2', appName: 'life', seats: [{ author: 'ada' }, null, null, null], sim: ledger.open('life') };
  // Ada draws in 60 of 150 segments; idle stretches go with her next fact. Compact often, merge eagerly
  const expected = [];
  let committed = 0;
  for (let k = 0; k < 150; k++) {
    if (k % 5 && k % 7) continue;
    const runs = encodeRuns(Array.from({ length: S }, (_, i) => i === k % S ? [1, k % 96, k % 64, k % 96, k % 64] : [0, 0, 0, 0, 0]));
    for (const fact of seatFacts(committed, k, kk => kk === k)) w = apply(ledger.input(w, { seat: 0, k: fact.k, from: fact.from, runs }, 'ada'));
    committed = k + 1;
    expected.push([k, [runs, null, null, null]]);
    if (w.sim.tail.length >= 3) {
      const to = w.sim.sealed;
      w = apply(ledger.tape(w, { from: w.sim.base, to, point: store(ledger.tapeText(w.sim.base, to, w.sim.tail), 'tape-' + k) }, 'ada'));
    }
    const plan = tapeMerge(w.sim.tape, { at: 4, run: 2, most: 3 });
    if (plan) w = apply(ledger.merge(w, { from: plan.from, to: plan.to, point: store(ledger.indexText(plan.from, plan.to, plan.records), 'tapes-' + k) }, 'ada'));
  }
  assert.ok(w.sim.tape.some(r => r.level >= 2), 'records merged more than once');
  const tape = simTape(null, S, session);
  assert.deepEqual(await tape.segmentsFrom(w.sim, 0), expected, 'the whole match, through every level');
  assert.deepEqual(await tape.segmentsFrom(w.sim, 40, 90 * S), expected.filter(([k]) => k >= 40 && k < 90), 'any stretch of it');
  // A take-over at the end starts from the same records; its replay reads the same inputs
  const tick = w.sim.sealed * S;
  const child = { ...w, id: 'gui-life-3', sim: ledger.open('life', ledger.fork(w, tick).origin) };
  assert.deepEqual(await simTape(null, S, session).segmentsFrom(child.sim, 0), expected);
  // A changed index file (or a file under it) is caught by its digest
  const merged = w.sim.tape.find(r => r.level >= 2);
  const changed = new TextDecoder().decode(cas.get(merged.content.hash)).replace(/"digest":"(.)/u, (_, c) => '"digest":"' + (c === '0' ? '1' : '0'));
  cas.set(merged.content.hash, new TextEncoder().encode(changed));
  await assert.rejects(simTape(null, S, session).segmentsFrom(w.sim, 0), /does not match its digest/);
});
