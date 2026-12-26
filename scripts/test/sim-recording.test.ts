// Recordings of shared simulations (templates/desktop/sim-recording.ts): a real Game of Life match
// played by two seats is saved, and playing the recording shows exactly the frames the players saw,
// tick for tick, checked against the digests the match sealed. It plays from a mid-match snapshot
// the same way, seeks back and forth, plays the same on the simulation worker, and a recording whose
// inputs or start were altered is caught.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import {
  encodeRuns,
  ledgerProfile,
  namedInputs,
  simulationLedger,
  simulationProfile,
  type LedgerFold,
  type SimMark,
  type SimRun,
  type SimSegment,
  type SimState,
  type SimWindow,
} from '../../docs/tutorial/shared/helpers/simulation-runtime.ts';
import { adoptRecording, recordMatch, recordedMatch, sealedFinals, stretchCheck } from '../../docs/tutorial/templates/desktop/sim-tape.ts';
import { createEngine } from '../../docs/tutorial/templates/desktop/life-engine.ts';
import { simulations } from '../../docs/tutorial/templates/desktop/simulation-catalog.ts';
import {
  RECORDING_KIND,
  captureRecording,
  createPlayback,
  digestCheckText,
  readRecording,
  recordingTitle,
  workerPlayback,
} from '../../docs/tutorial/templates/desktop/sim-recording.ts';
import type { WorkerCall } from '../../docs/tutorial/templates/desktop/sim/simulation-worker.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

type Win = SimWindow & { id: string; sim: SimState };
type Recorded = Parameters<typeof recordMatch>[0];

const spec = present(simulations.find(app => app.id === 'life'));
const profile = simulationProfile(spec);
const S = profile.segment;
const asset = JSON.parse(readFileSync(new URL('../../docs/tutorial/templates/desktop/life.json', import.meta.url), 'utf8')) as { data: string };
const board = new Uint8Array(gunzipSync(Buffer.from(asset.data, 'base64')));
const engineOf = () => createEngine({ board, seats: profile.seats });
const hash = (frame: { rgba: Uint8ClampedArray }): string => createHash('sha256').update(frame.rgba).digest('hex');
const app = { id: 'life', title: 'Game of Life' };
const profiles = { life: profile };
const fresh = { tick: 0, digest: null, point: null };
// A snapshot's drive point (the bytes themselves stay on the drive; a player reads them first)
const pointOf = (file: string) => ({ file, size: 100, length: 4096, digest: 'c'.repeat(64), gzip: true });
const stored = (recording: unknown) => readRecording(JSON.parse(JSON.stringify(recording)), { profiles });

// The real simulation worker module, its messages answered in this process
async function simulationWorker() {
  const posted: { id: number; error?: string; result?: unknown }[] = [];
  globalThis.self = fake({ postMessage: (message: { id: number; error?: string; result?: unknown }) => posted.push(message) });
  await import('../../docs/tutorial/templates/desktop/sim/simulation-worker.ts?' + Math.random());
  const { onmessage } = globalThis.self;
  let next = 0;
  return async (op: string, args: Record<string, unknown>) => {
    const id = ++next;
    await Reflect.apply(onmessage!, undefined, [{ data: { id, op, ...structuredClone(args) } }]);
    const reply = posted.find(message => message.id === id)!;
    if (reply.error) throw Error(reply.error);
    return reply.result;
  };
}

// Two people drawing: seat 0 draws a line, seat 1 stamps gliders, seats 2 and 3 are empty
function inputsAt(t: number): number[][] {
  const none = [0, 0, 0, 0, 0];
  const v0 = t % 9 === 0 ? [1, (10 + t) % 96, (5 + (t >> 1)) % 64, 0, 0] : none;
  const v1 = t % 17 === 5 ? [3, (40 + t) % 96, (30 + t) % 64, t % 4, 0] : none;
  return [v0, v1, none, none];
}

/** The match as its players saw it: every tick's frame, every boundary's state and digest. */
async function originalMatch(segments: number) {
  const engine = await engineOf();
  const frames: (string | null)[] = [null];
  const states = new Map<number, Uint8Array>([[0, engine.save()]]);
  const finals: [number, string][] = [];
  for (let t = 0; t < segments * S; t++) {
    engine.tick({ inputs: namedInputs(profile, inputsAt(t)), render: true });
    frames.push(hash(engine.frame()));
    if ((t + 1) % S === 0) {
      states.set(t + 1, engine.save());
      finals.push([t + 1, engine.stateDigest()]);
    }
  }
  // The log's sealed segments: each seat's runs, null for a seat that committed nothing
  const sealed: SimSegment[] = Array.from({ length: segments }, (_, k) => [
    k,
    Array.from({ length: profile.seats }, (_, seat) => {
      const vectors = Array.from({ length: S }, (_, i) => inputsAt(k * S + i)[seat]);
      return vectors.every(v => v.every(x => x === 0)) ? null : encodeRuns(vectors);
    }),
  ]);
  return { frames, states, finals, sealed, digestAt: (t: number) => finals.find(([tick]) => tick === t)?.[1] ?? null };
}

test('a recording plays the frames the players saw, tick for tick, and every sealed digest matches', async () => {
  const match = await originalMatch(6);
  const recording = captureRecording({
    app,
    profile,
    windowId: 'gui-life-1',
    base: fresh,
    segments: match.sealed,
    until: 6 * S,
    finals: match.finals,
    people: ['Calm Otter 3f', 'Brave Fox 10'],
    savedBy: 'Ada',
    savedAtMs: 1_765_700_000_000,
  });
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
  assert.deepEqual(playback.check(), { checked: 6, total: 6, mismatch: null, against: 'recording' });
  // Seeking back replays from the start; forward again lands on the same frames
  playback.seek(2 * S + 5);
  assert.equal(hash(playback.frame()), match.frames[2 * S + 5]);
  playback.seek(4 * S);
  assert.equal(playback.digest(), match.digestAt(4 * S));
  assert.equal(hash(playback.frame()), match.frames[4 * S]);
});

test('a recording that starts at a mid-match snapshot plays the same frames from there', async () => {
  const match = await originalMatch(5);
  const recording = captureRecording({
    app,
    profile,
    windowId: null,
    base: { tick: 2 * S, digest: match.digestAt(2 * S), point: pointOf('snap-1') },
    segments: match.sealed,
    until: 5 * S,
    finals: match.finals,
    savedBy: 'Ada',
    savedAtMs: 1,
  });
  assert.equal(recording.segments.length, 3, 'only the segments it covers');
  assert.equal(recording.finals.length, 3);
  assert.throws(() => createPlayback({ profile, engine: fake({}), recording }), (error: Error & { code?: string }) => error.code === 'recording:no_state');
  const playback = createPlayback({ profile, engine: await engineOf(), recording: stored(recording), state: match.states.get(2 * S) });
  assert.equal(playback.tick, 2 * S);
  for (const t of [2 * S + 1, 3 * S, 4 * S + 7, 5 * S]) {
    playback.seek(t);
    assert.equal(hash(playback.frame()), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 3, total: 3, mismatch: null, against: 'recording' });
});

test('the simulation worker plays a recording to the same frames, forward and back, and never takes a seat', async () => {
  const match = await originalMatch(5);
  const recording = stored(captureRecording({
    app,
    profile,
    windowId: null,
    base: { tick: S, digest: match.digestAt(S), point: pointOf('snap-2') },
    segments: match.sealed,
    until: 5 * S,
    finals: match.finals,
    savedBy: 'Ada',
    savedAtMs: 1,
  }));
  const call = await simulationWorker() as unknown as WorkerCall;
  const playback = workerPlayback({ call, spec, bytes: board, recording, state: match.states.get(S) });
  assert.equal(playback.live, false);
  for (const t of [S + 1, S + 2, 3 * S, 4 * S + 3, 2 * S + 9, 5 * S, S]) {
    const { tick, frame } = present(await playback.seek(t));
    assert.equal(tick, t);
    if (t > S) assert.equal(hash(present(frame)), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 4, total: 4, mismatch: null, against: 'recording' });
  // A burst of seeks (a dragged slider) ends on the newest
  const burst = [S + 3, 2 * S, 3 * S + 1].map(t => playback.seek(t));
  const results = await Promise.all(burst);
  assert.deepEqual(results.slice(0, 2), [null, null]);
  assert.equal(hash(present(present(results[2]).frame)), match.frames[3 * S + 1]);
});

test('an altered recording is caught: changed inputs differ from the sealed digests, a changed start is refused', async () => {
  const match = await originalMatch(5);
  const honest = captureRecording({
    app,
    profile,
    windowId: null,
    base: fresh,
    segments: match.sealed,
    until: 5 * S,
    finals: match.finals,
    savedBy: 'Ada',
    savedAtMs: 1,
  });
  // Someone rewrote seat 0's inputs in segment 2: the frames change from there, and the first
  // boundary after it no longer matches what the match sealed
  const forged = JSON.parse(JSON.stringify(honest)) as typeof honest;
  forged.segments[2][1][0] = encodeRuns(Array.from({ length: S }, () => [9, 50, 30, 0, 0]));
  const playback = createPlayback({ profile, engine: await engineOf(), recording: readRecording(forged, { profiles }) });
  playback.seek(5 * S);
  const { checked, mismatch } = playback.check();
  assert.equal(checked, 5);
  assert.equal(mismatch?.tick, 3 * S, 'caught at the end of the altered segment');
  assert.equal(mismatch.expected, match.digestAt(3 * S));

  // A start snapshot that is not the state its digest names
  const snapshot = captureRecording({
    app,
    profile,
    windowId: null,
    base: { tick: S, digest: match.digestAt(S), point: pointOf('snap-3') },
    segments: match.sealed,
    until: 3 * S,
    finals: match.finals,
    savedBy: 'Ada',
    savedAtMs: 1,
  });
  await assert.rejects(
    async () => createPlayback({ profile, engine: await engineOf(), recording: stored(snapshot), state: match.states.get(2 * S) }),
    (error: Error & { code?: string }) => error.code === 'recording:base_mismatch',
    'a start that is not the state its digest names is refused',
  );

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
  for (const value of bad) {
    assert.throws(() => readRecording(JSON.parse(JSON.stringify(value)), { profiles }), (error: Error & { code?: string }) => error.code === 'recording:invalid');
  }
  assert.throws(
    () => captureRecording({ app, profile, windowId: null, base: { ...fresh, tick: 1 }, segments: [], until: S, savedBy: 'x' }),
    /segment boundary/u,
  );
});

test("a copy rewritten with its own digests agrees only with itself: it is held to the match's ledger while the match is in the log", async () => {
  const match = await originalMatch(5);
  const honest = captureRecording({
    app,
    profile,
    windowId: 'w1',
    base: fresh,
    segments: match.sealed,
    until: 5 * S,
    finals: match.finals,
    savedBy: 'Ada',
    savedAtMs: 1,
  });
  // Seat 0's inputs in segment 2 rewritten, and the digests saved with the copy rewritten to fit
  const altered = JSON.parse(JSON.stringify(honest)) as { segments: SimSegment[]; finals: [number, string][] };
  altered.segments[2][1][0] = encodeRuns(Array.from({ length: S }, () => [9, 50, 30, 0, 0]));
  const replay = createPlayback({ profile, engine: await engineOf(), recording: readRecording(altered, { profiles }) });
  altered.finals = [];
  for (let t = S; t <= 5 * S; t += S) { replay.seek(t); altered.finals.push([t, replay.digest()]); }
  const forged = readRecording(altered, { profiles });
  const clock = (t: number) => String(t);

  const alone = createPlayback({ profile, engine: await engineOf(), recording: forged });
  alone.seek(5 * S);
  const self = alone.check();
  assert.deepEqual([self.mismatch, self.against, self.checked], [null, 'recording', 5], 'the copy agrees with the digests saved in it');
  assert.doesNotMatch(digestCheckText(self, clock), /match's sealed state/u, 'agreeing with itself is not matching the match');

  const held = createPlayback({ profile, engine: await engineOf(), recording: forged, sealed: match.finals });
  held.seek(5 * S);
  const checked = held.check();
  assert.equal(checked.against, 'match');
  assert.equal(checked.mismatch?.tick, 3 * S, "held to the match's ledger, the rewritten segment is caught");
  assert.equal(checked.mismatch.expected, match.digestAt(3 * S));
  assert.match(digestCheckText(checked, clock), new RegExp(`differs from the match at ${3 * S}:`, 'u'));

  const honestHeld = createPlayback({ profile, engine: await engineOf(), recording: stored(honest), sealed: [...match.finals, [6 * S, 'ab']] });
  honestHeld.seek(5 * S);
  const ok = honestHeld.check();
  assert.deepEqual([ok.mismatch, ok.checked, ok.total, ok.against], [null, 5, 5, 'match'], 'the honest copy matches the ledger within its range');
  assert.equal(digestCheckText(ok, clock), "Matches the match's sealed state at 5 of 5 checkpoints so far.");
});

test("a recording of another window is held to that window's sealed digests while the window is in the log, and says so when it is not", async () => {
  const match = await originalMatch(5);
  const honest = captureRecording({
    app,
    profile,
    windowId: 'w1',
    base: fresh,
    segments: match.sealed,
    until: 5 * S,
    finals: match.finals,
    savedBy: 'Ada',
    savedAtMs: 1,
  });
  // Seat 0's inputs in segment 2 rewritten, and the digests saved with the copy rewritten to fit
  const altered = JSON.parse(JSON.stringify(honest)) as { segments: SimSegment[]; finals: [number, string][] };
  altered.segments[2][1][0] = encodeRuns(Array.from({ length: S }, () => [9, 50, 30, 0, 0]));
  const replay = createPlayback({ profile, engine: await engineOf(), recording: readRecording(altered, { profiles }) });
  altered.finals = [];
  for (let t = S; t <= 5 * S; t += S) { replay.seek(t); altered.finals.push([t, replay.digest()]); }
  const forged = readRecording(altered, { profiles });
  // The log's window list: w1 is the recorded match, still open; the one shown is another window of the app
  const recorded = { id: 'w1', appName: 'life', sim: { snaps: [] as never[], marks: match.finals.map(([tick, digest]): SimMark => [tick, digest, 0]) } };
  const shown = { id: 'w2', appName: 'life', sim: { snaps: [] as never[], marks: [] as never[] } };
  const list = new Map<string, object>([[recorded.id, recorded], [shown.id, shown]]);
  // Partial windows: only the id, the app and the simulation's record are read
  const where = (current: object) => ({
    current: () => current,
    windowOf: (id: string) => list.get(id) ?? null,
    appId: 'life',
  }) as unknown as Parameters<typeof recordedMatch>[1];
  const clock = (t: number) => String(t);

  assert.equal(recordedMatch(forged, where(shown)), recorded, "another open window's recording is held to that window's record");
  assert.equal(recordedMatch(forged, where(recorded)), recorded, "this window's recording is held to this window");
  const held = createPlayback({ profile, engine: await engineOf(), recording: forged, sealed: sealedFinals(present(recordedMatch(forged, where(shown))).sim) });
  held.seek(5 * S);
  const caught = held.check();
  assert.deepEqual([caught.against, caught.mismatch?.tick], ['match', 3 * S], "the rewritten copy of another window's match is caught by that match's ledger");
  assert.match(digestCheckText(caught, clock), /differs from the match/u);

  // Not in the log here: closed, another app's, or no match at all: nothing holds the copy to what was played
  list.delete('w1');
  assert.equal(recordedMatch(forged, where(shown)), null, 'a closed window has no ledger in the log');
  list.set('w1', { ...recorded, appName: 'chess' });
  assert.equal(recordedMatch(forged, where(shown)), null, "a window of another app is not this recording's match");
  list.set('w1', { id: 'w1', appName: 'life' });
  assert.equal(recordedMatch(forged, where(shown)), null, 'a window with no match has no ledger');
  list.set('w1', { ...recorded, id: 'w9' });
  assert.equal(recordedMatch(forged, where(shown)), null, 'a record under another id is not the recorded window');
  const alone = createPlayback({ profile, engine: await engineOf(), recording: forged, sealed: null });
  alone.seek(5 * S);
  const self = alone.check();
  assert.deepEqual([self.against, self.mismatch], ['recording', null]);
  assert.match(digestCheckText(self, clock), /Its match is not in the log here/u);

  // The honest copy of an open window's match matches its ledger
  list.set('w1', recorded);
  const ok = createPlayback({ profile, engine: await engineOf(), recording: stored(honest), sealed: sealedFinals(present(recordedMatch(honest, where(shown))).sim) });
  ok.seek(5 * S);
  assert.deepEqual([ok.check().against, ok.check().mismatch, ok.check().checked], ['match', null, 5]);
});

test("a simulation's Verify is verified only when a sealed digest was compared and all agreed", () => {
  const replayed: [number, string][] = [[10, 'a1'], [20, 'a2'], [30, 'a3']];
  const check = (marks: [number, string, string][]) => stretchCheck(replayed, marks);
  const ok = check([[10, 'a1', 'snapshot'], [20, 'a2', 'this replica'], [40, 'zz', 'snapshot']]);
  assert.deepEqual([ok.outcome, ok.compared, ok.wrong], ['verified', 2, null], 'ticks the replay did not reach are not compared');
  const bad = check([[10, 'a1', 'snapshot'], [20, 'b2', 'the red player'], [30, 'b3', 'this replica']]);
  assert.deepEqual([bad.outcome, bad.wrong], ['mismatch', [20, 'b2', 'the red player']], 'the first difference is named');
  assert.equal(check([[40, 'a4', 'snapshot']]).outcome, 'nothing', 'a stretch where nothing was compared is not verified');
  assert.equal(stretchCheck([], []).outcome, 'nothing', 'an empty replay verified nothing');
});

test('a match saved from the log (inline segments, a compacted tape file, the players\' marks) plays as it was played', async () => {
  const match = await originalMatch(6);
  const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
  const ledger = simulationLedger({ life: ledgerProfile(spec) }, sha);
  // The shared drive: tape files are staged in chunks, as the window writes them
  const cas = new Map<string, Uint8Array<ArrayBuffer>>();
  let casSeq = 0;
  const disk = {
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: {
      unpublished: 0,
      async put(bytes: Uint8Array) {
        const hashKey = String(++casSeq).padStart(64, '0');
        cas.set(hashKey, new Uint8Array(bytes));
        return { visibility: 'public', hash: hashKey, bytes: bytes.byteLength };
      },
      async get(ref: unknown) {
        // null for a reference it does not hold, as the reader expects
        return (cas.get((ref as { hash?: string } | undefined)?.hash ?? '') ?? null) as Uint8Array<ArrayBuffer>;
      },
    },
  };
  const session = fake<Recorded['session']>(disk);
  const os = fake<Recorded['os']>({});
  const seats = [{ author: 'ada', client: 'tab' }, { author: 'bo', client: 'tab' }, null, null];
  let w: Win = { id: 'gui-life-1', appName: 'life', epoch: 0, seats, sim: present(ledger.open('life')) };
  const windowOf = (record: object) => fake<Recorded['win']>(record);
  const apply = (result: LedgerFold) => {
    assert.ok(result.ok, (result as { code?: string }).code);
    w = result.w as Win;
  };
  for (let k = 0; k < 6 + profile.lag; k++) {
    for (const [seat, author] of [[0, 'ada'], [1, 'bo']] as const) {
      const runs: SimRun[] = k < 6
        ? encodeRuns(Array.from({ length: S }, (_, i) => inputsAt(k * S + i)[seat]))
        : [[S, [0, 0, 0, 0, 0]]];
      // Each player marks the digest of the newest boundary it has sealed
      const sealedTick = (k - profile.lag + 1) * S;
      const mark = sealedTick > 0 && sealedTick <= 6 * S ? [sealedTick, present(match.digestAt(sealedTick))] as [number, string] : undefined;
      apply(ledger.input(w, { seat, k, runs, ...(mark && { mark }) }, author));
    }
    if (k === 4) {
      // Compact the first sealed segments into a CAS-backed tape blob
      const to = w.sim.sealed;
      const text = ledger.tapeText(w.sim.base, to, w.sim.tail);
      const content = await disk.content.put(new TextEncoder().encode(text));
      apply(ledger.tape(w, { from: w.sim.base, to, point: { file: 'tape-1', size: text.length, digest: sha(text), content } }, 'ada'));
    }
  }
  assert.ok(w.sim.tape.length === 1 && w.sim.sealed >= 6, 'part on a tape file, part inline');
  assert.equal(sealedFinals(w.sim).length, 6);
  const recording = stored(await recordMatch({ os, session, app, profile, win: windowOf(w), people: ['Ada', 'Bo'], savedBy: 'Ada', savedAtMs: 1 }));
  assert.equal(recording.until, w.sim.sealed * S);
  const playback = createPlayback({ profile, engine: await engineOf(), recording });
  for (const t of [1, S, 2 * S + 3, 6 * S]) {
    playback.seek(t);
    assert.equal(hash(playback.frame()), match.frames[t], `frame at tick ${t}`);
  }
  assert.deepEqual(playback.check(), { checked: 6, total: 6, mismatch: null, against: 'recording' });

  // Where the players' digests disagree, the recording stops before it
  const split = { ...w, sim: { ...w.sim, split: 3 * S, marks: [...w.sim.marks, [3 * S, 'ffff', 1] as SimMark] } };
  const shorter = await recordMatch({ os, session, app, profile, win: windowOf(split), savedBy: 'Ada', savedAtMs: 1 });
  assert.equal(shorter.until, 3 * S, 'the recording stops where the replicas disagree');
  assert.deepEqual(shorter.finals.map(([t]) => t), [S, 2 * S], 'a disputed digest is not kept');
});

test('a recording whose window is closed is taken over: its inputs are staged as a tape, and the new match starts where the recording was', async () => {
  const match = await originalMatch(5);
  const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
  const ledger = simulationLedger({ life: ledgerProfile(spec) }, sha);
  const cas = new Map<string, Uint8Array<ArrayBuffer>>();
  let casSeq = 0;
  const disk = {
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: {
      unpublished: 0,
      async put(bytes: Uint8Array) {
        const hashKey = String(++casSeq).padStart(64, '0');
        cas.set(hashKey, new Uint8Array(bytes));
        return { visibility: 'public', hash: hashKey, bytes: bytes.byteLength };
      },
      async get(ref: unknown) {
        // null for a reference it does not hold, as the reader expects
        return (cas.get((ref as { hash?: string } | undefined)?.hash ?? '') ?? null) as Uint8Array<ArrayBuffer>;
      },
    },
  };
  const session = fake<Recorded['session']>(disk);
  const os = fake<Recorded['os']>({});
  const starts: [Parameters<typeof captureRecording>[0]['base'], object | null][] = [
    [fresh, null],
    [{ tick: S, digest: match.digestAt(S), point: pointOf('snap-4') }, pointOf('snap-4')],
  ];
  for (const [base, point] of starts) {
    const recording = stored(captureRecording({ app, profile, windowId: 'gui-closed', base, segments: match.sealed, until: 5 * S, finals: match.finals, savedBy: 'Ada', savedAtMs: 1 }));
    await assert.rejects(adoptRecording({ os, session, profile, recording, tick: base.tick }), /Play a little further/u);
    const origin = await adoptRecording({ os, session, profile, recording, tick: 4 * S });
    const r = ledger.adopt('life', JSON.parse(JSON.stringify(origin)));
    assert.ok(r.ok, (r as { code?: string }).code);
    assert.equal(r.origin.recorded, true, 'the new match says it came from a recording');
    const win = { id: 'gui-new', appName: 'life', epoch: 0, seats: [null, null, null, null], sim: present(ledger.open('life', r.origin)) };
    assert.equal(win.sim.start, 4, 'the new match starts at the moment taken over');
    // Anyone joining rebuilds it from the same inputs: the frames are the recording's
    const again = stored(await recordMatch({ os, session, app, profile, win: fake<Recorded['win']>(win), savedBy: 'Bo', savedAtMs: 2 }));
    assert.deepEqual([again.base.tick, again.until], [base.tick, 4 * S]);
    const playback = createPlayback({ profile, engine: await engineOf(), recording: again, ...(point && { state: match.states.get(S) }) });
    playback.seek(4 * S);
    assert.equal(hash(playback.frame()), match.frames[4 * S], 'the new match continues from the frame the players saw');
  }
  // The window manager refuses an origin that does not fit together
  const ok = await adoptRecording({
    os,
    session,
    profile,
    recording: stored(captureRecording({ app, profile, windowId: null, base: fresh, segments: match.sealed, until: 3 * S, savedBy: 'Ada', savedAtMs: 1 })),
    tick: 3 * S,
  });
  for (const bad of [
    { ...ok, to: ok.to + 1 },
    { ...ok, parts: [] },
    { ...ok, parts: [{ ...ok.parts[0], from: 1 }] },
    { ...ok, parts: [{ ...ok.parts[0], digest: 'x' }] },
    { ...ok, from: 1 },
    { ...ok, snap: { ...pointOf('s'), tick: 0, state: 'zz' } },
  ]) assert.equal(ledger.adopt('life', bad as unknown as Parameters<typeof ledger.adopt>[1]).ok, false, JSON.stringify(bad).slice(0, 120));
  assert.equal((ledger.adopt('doom', ok as unknown as Parameters<typeof ledger.adopt>[1]) as { code?: string }).code, 'wm:sim_missing');
});

test('merged tapes read back exactly as sealed, for the match and for a take-over of it, after a sweep that roots only what the window names; a changed file is caught', async () => {
  const { linkTapes, simTape } = await import('../../docs/tutorial/templates/desktop/sim-tape.ts');
  const { putContentBlob, writeChunked } = await import('../../docs/tutorial/templates/desktop/shared-points.ts');
  const { seatFacts, tapeMerge } = await import('../../docs/tutorial/shared/helpers/simulation-runtime.ts');
  const { ContentAddressedStore, MemoryBytesStore, putBlobDag, readBlobDag } = await import('@chronolog/peer-session/kernel');
  const { contentExtensions } = await import('../../session/log-admission.ts');
  const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
  const ledger = simulationLedger({ life: ledgerProfile(spec) }, sha);
  // Chronolog's content-addressed store, its mark-and-sweep included; public content is a blob DAG in it
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const changed = new Map<string, Uint8Array<ArrayBuffer>>();
  let w: Win = { id: 'gui-life-2', appName: 'life', epoch: 0, seats: [{ author: 'ada', client: 'tab' }, null, null, null], sim: present(ledger.open('life')) };
  const apply = (r: LedgerFold): Win => {
    assert.ok(r.ok, (r as { code?: string }).code);
    return r.w as Win;
  };
  const hashOf = (ref: unknown): string => (ref as { hash: string }).hash;
  const declared: (readonly unknown[] | undefined)[] = [];
  const content = {
    put: async (bytes: Uint8Array) => ({
      profile: 'chronolog-blob-v2' as const,
      visibility: 'public' as const,
      mediaType: 'application/octet-stream',
      ...await putBlobDag(cas, bytes, 'public'),
    }),
    get: async (ref: unknown) => {
      const hashKey = (ref as { hash?: string } | undefined)?.hash ?? '';
      return (changed.get(hashKey) ?? await readBlobDag(cas, hashKey, 'public')) as Uint8Array<ArrayBuffer>;
    },
    unpublished: 0,
  };
  // The page's owner (its worker) puts the merge's node: the owner extension the page serves
  const { methods } = contentExtensions(fake<Parameters<typeof contentExtensions>[0]>({ cas, content: content as unknown as Parameters<typeof contentExtensions>[0]['content'] }));
  await assert.rejects(methods['content.link']('x', ['nothex']), { code: 'CONTENT_LINK_INVALID' });
  const log = {
    content,
    extensions: { call: async (name: string, args: unknown[]) => (methods as Record<string, (...a: unknown[]) => unknown>)[name](...args) },
    // The window manager's write, as the log folds it
    async submit({ updates: [{ input }], content: contentRefs }: {
      content?: readonly unknown[];
      updates: readonly { input: { command: string; arguments: Record<string, unknown> } }[];
    }) {
      declared.push(contentRefs);
      w = apply(input.command === 'simMerge' ? ledger.merge(w, input.arguments, 'ada') : ledger.tape(w, input.arguments, 'ada'));
      return { materialized: async () => ({ outcome: 'accepted' as const }) };
    },
  };
  const session = fake<Parameters<typeof linkTapes>[0] & Recorded['session']>(log as unknown as Parameters<typeof linkTapes>[0] & Recorded['session']);
  const write = (text: string, file: string, command: string, args: Record<string, unknown>, link: ((ref: unknown) => Promise<string | null | undefined>) | null = null) =>
    writeChunked({
      session,
      operationId: file,
      blob: new Blob([text]),
      visibility: 'public',
      link,
      wm: { command, arguments: { id: w.id, ...args, point: { file, size: text.length, digest: sha(text) } } },
    });
  // Ada draws in 60 of 150 segments; idle stretches go with her next fact. Compact often, merge eagerly
  const expected: [number, (SimRun[] | null)[]][] = [];
  let committed = 0;
  for (let k = 0; k < 150; k++) {
    if (k % 5 && k % 7) continue;
    const runs = encodeRuns(Array.from({ length: S }, (_, i) => (i === k % S ? [1, k % 96, k % 64, k % 96, k % 64] : [0, 0, 0, 0, 0])));
    for (const fact of seatFacts(committed, k, kk => kk === k)) w = apply(ledger.input(w, { seat: 0, k: fact.k, from: fact.from, runs }, 'ada'));
    committed = k + 1;
    expected.push([k, [runs, null, null, null]]);
    if (w.sim.tail.length >= 3) {
      await write(ledger.tapeText(w.sim.base, w.sim.sealed, w.sim.tail), 'tape-' + k, 'simTape', { from: w.sim.base, to: w.sim.sealed });
    }
    const plan = tapeMerge(w.sim.tape, { at: 4, run: 2, most: 3 });
    if (plan) {
      await write(
        ledger.indexText(plan.from, plan.to, plan.records),
        'tapes-' + k,
        'simMerge',
        { from: plan.from, to: plan.to },
        ref => linkTapes(session, ref as Parameters<typeof linkTapes>[1], plan.records),
      );
    }
  }
  assert.ok(w.sim.tape.some(r => (r.level ?? 0) >= 2), 'records merged more than once');
  // A merge declares its node (so the log holds it with the write); a compaction declares nothing beyond its file
  const nodes = w.sim.tape.filter(r => r.level).map(r => r.node);
  assert.ok(nodes.every(node => declared.some(d => d?.length === 1 && d[0] === node)), 'each merge declares its node');
  assert.ok(declared.some(d => d === undefined));
  // Sweep, rooting only what the window names: its records' retention roots (a merged one's node,
  // else its file). Every tape merged away below them survives; content nobody links does not
  const orphan = await putContentBlob(session, new TextEncoder().encode('nobody links this'), 'public');
  const roots = w.sim.tape.map(r => r.node ?? hashOf(r.content));
  const swept = await cas.collectGarbage(roots);
  assert.ok(swept.deleted >= 1, 'the sweep ran');
  assert.equal(await readBlobDag(cas, hashOf(orphan), 'public'), null, 'unlinked content is swept');
  const tape = simTape(null, S, session);
  assert.deepEqual(await tape.segmentsFrom(w.sim, 0), expected, 'the whole match, through every level, after the sweep');
  assert.deepEqual(await tape.segmentsFrom(w.sim, 40, 90 * S), expected.filter(([k]) => k >= 40 && k < 90), 'any stretch of it');
  // A take-over at the end starts from the same records; its replay reads the same inputs
  const tick = w.sim.sealed * S;
  const taken = ledger.fork(w, tick);
  assert.ok(taken.ok);
  const child = { ...w, id: 'gui-life-3', sim: present(ledger.open('life', (taken as Extract<typeof taken, { ok: true }>).origin)) };
  assert.deepEqual(await simTape(null, S, session).segmentsFrom(child.sim, 0), expected);
  // Only the newest, highest index rooted: everything it merged, at every level, is still there
  const top = w.sim.tape.reduce((a, r) => ((r.level ?? 0) > (a.level ?? 0) ? r : a));
  await cas.collectGarbage([top.node!]);
  assert.deepEqual(
    await simTape(null, S, session).readTape(top),
    expected.filter(([k]) => k >= top.from && k < top.to),
    'an index node retains every tape below it',
  );
  // A changed index file (or a file under it) is caught by its digest
  const index = new TextDecoder().decode((await readBlobDag(cas, hashOf(top.content), 'public'))!);
  changed.set(hashOf(top.content), new TextEncoder().encode(index.replace(/"digest":"(.)/u, (_, c: string) => '"digest":"' + (c === '0' ? '1' : '0'))));
  await assert.rejects(simTape(null, S, session).segmentsFrom(w.sim, 0), /does not match its digest/);
});
