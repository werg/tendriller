// The leaderless rollback runtime: replicas exchanging live inputs over a lossy, reordering,
// duplicating network and committing them to a simulated log must converge to the state the log's
// sealed facts define, refuse the same late facts, and resume identically from a snapshot or a fork.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  createLiveLink, createRollback, decodeRuns, encodeRuns, foldSegments, ledgerProfile, seatFacts, simulationLedger,
  simulationProfile, tapeMerge,
} from '../../docs/tutorial/shared/helpers/simulation-runtime.ts';
import type {
  LedgerFold, SimEngine, SimHolder, SimRun, SimState, SimWindow, TapeRecord,
} from '../../docs/tutorial/shared/helpers/simulation-runtime.ts';
import { simulations } from '../../docs/tutorial/templates/desktop/simulation-catalog.ts';
import { computeCasHash } from '@chronolog/peer-session/kernel';

interface TestSpec {
  hz: number;
  seats: number;
  maxSeconds: number;
  delay: number;
  segment: number;
  lag: number;
  every: number;
  window: number;
  predict: 'repeat';
  fields: [string, number, number, ...('boolean')[]][];
}

const spec: TestSpec = {
  hz: 30, seats: 3, maxSeconds: 600, delay: 2, segment: 30, lag: 2, every: 2, window: 20, predict: 'repeat',
  fields: [['move', -3, 3], ['fire', 0, 1, 'boolean']],
};
const profile = simulationProfile(spec);
const S = profile.segment;
const sha = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
const ledger = simulationLedger({ test: ledgerProfile(spec) }, sha);
type SimLedger = typeof ledger;
const openedSim = (activeLedger: SimLedger, appName: string, origin?: Parameters<SimLedger['open']>[1]): SimState => {
  const sim = activeLedger.open(appName, origin);
  assert.ok(sim);
  return sim;
};

/** A window that has a simulation and seats. */
type Win = SimWindow & { sim: SimState; seats: (SimHolder | null)[] };

interface TestPeer {
  i: number;
  engine: TinyEngine;
  rb: ReturnType<typeof createRollback>;
  own: Map<number, number[]>;
  last: number;
  committed: number;
  phase: number;
  next: () => number[];
  depths: number[];
  resimulated: number;
  ticks: number;
  foldAt?: number;
  link: ReturnType<typeof createLiveLink>;
  setClock: (ms: number) => void;
}

interface TinyEngine extends SimEngine {
  readonly frames: number;
}

interface MatchOptions {
  inputSeed?: number;
  netSeed?: number;
  logSeed?: number;
  latency?: number;
  jitter?: number;
  drop?: number;
  dup?: number;
  logLatency?: number;
  lateSeat?: number;
  lateBy?: number;
  seconds?: number;
}

/** The refusal's code; undefined for an accepted fact. */
const code = (result: { ok: boolean; code?: string }): string | undefined => result.ok ? undefined : result.code;
/** The fact, asserted accepted. */
function accepted<R extends { ok: boolean }>(result: R): Extract<R, { ok: true }> {
  assert.ok(result.ok, code(result));
  return result as Extract<R, { ok: true }>;
}
/** The window after an accepted fact. */
const won = (result: LedgerFold): Win => accepted(result).w as Win;

// A tiny deterministic engine whose state depends on every input of every tick, in order.
function tinyEngine(seats: number): TinyEngine {
  let s = new Int32Array(seats + 1);
  let frames = 0;
  return {
    tick({ inputs, render }) {
      assert.equal(inputs.length, seats);
      for (let i = 0; i < seats; i++) {
        const v = inputs[i] as { move: number; fire: boolean };
        assert.equal(typeof v.fire, 'boolean');
        s[i] = (Math.imul(s[i], 31) + v.move * 7 + (v.fire ? 3 : 0) + 1) | 0;
        s[seats] = Math.imul(s[seats] ^ s[i], 16777619) | 0;
      }
      if (render) frames++;
    },
    save: () => new Uint8Array(s.buffer.slice(0)),
    restore(bytes) { s = new Int32Array(bytes.slice().buffer); },
    stateDigest: () => Array.from(s, x => (x >>> 0).toString(16).padStart(8, '0')).join(''),
    get frames() { return frames; },
  };
}

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

function heldInputs(rand: () => number): () => number[] {
  let move = 0, fire = 0;
  return () => {
    if (rand() < 0.12) move = Math.floor(rand() * 7) - 3;
    if (rand() < 0.06) fire = 1 - fire;
    return [move, fire];
  };
}

// The state the log defines: its sealed segments (a seat without a fact is neutral) from tick 0.
function reference(sim: SimState, until: number): string {
  const engine = tinyEngine(spec.seats);
  const segments = new Map(foldSegments(sim).map(([k, perSeat]) => [k, perSeat.map(r => r && decodeRuns(profile, r, S))]));
  for (let t = 0; t < until; t++) {
    const perSeat = segments.get(Math.floor(t / S));
    const vectors = Array.from({ length: spec.seats }, (_, s) => perSeat?.[s]?.[t % S] ?? profile.neutral);
    engine.tick({ inputs: vectors.map(([move, fire]) => ({ move, fire: fire === 1 })), render: false });
  }
  return engine.stateDigest();
}

/**
 * Three replicas play for `seconds`; live frames see `latency` ms plus up to `jitter`, are lost
 * with `drop` and duplicated with `dup`. Commits reach the log after `logLatency` (+ `lateBy` for
 * `lateSeat`), and the log's fold reaches every replica after the same delay. Signals and the log
 * draw from separate seeds so one log order can be replayed under different deliveries.
 */
function runMatch({ inputSeed = 1, netSeed = 2, logSeed = 3, latency = 60, jitter = 40, drop = 0.1, dup = 0.05,
  logLatency = 80, lateSeat = -1, lateBy = 0, seconds = 10 }: MatchOptions = {}) {
  const net = rng(netSeed), logRand = rng(logSeed), inputsRand = rng(inputSeed);
  let win: Win = { appName: 'test', epoch: 0, sim: openedSim(ledger, 'test'),
    seats: Array.from({ length: spec.seats }, (_, i) => ({ author: 'dev' + i, client: 'tab', since: 0, last: null })) };
  const outcomes: [number, number, string | undefined][] = [];
  const queue = new Map<number, (() => void)[]>();
  const schedule = (at: number, run: () => void): void => { const list = queue.get(at) ?? []; list.push(run); queue.set(at, list); };
  const peers: TestPeer[] = Array.from({ length: spec.seats }, (_, i) => {
    let clock = 0;
    const engine = tinyEngine(spec.seats);
    return {
      i, engine, rb: createRollback({ profile, engine }), own: new Map<number, number[]>(), last: -1, committed: 0,
      phase: Math.floor(inputsRand() * 16), next: heldInputs(rng(inputSeed * 31 + i)), depths: [], resimulated: 0, ticks: 0,
      link: createLiveLink({ profile, seat: i, now: () => clock }), setClock: (ms: number) => { clock = ms; },
    };
  });
  const endTick = seconds * profile.hz;
  const totalMs = Math.ceil((seconds + (profile.lag + 4) * S / profile.hz) * 1000);
  let ms = 0;
  function fold(action: { seat: number; k: number; runs: SimRun[] }, seat: number): void {
    const result = ledger.input(win, action, 'dev' + seat);
    outcomes.push([seat, action.k, result.ok ? 'ok' : code(result)]);
    if (!result.ok) return;
    win = result.w as Win;
    const sim = win.sim;
    // A replica sees the log's folds in log order
    for (const peer of peers) {
      peer.foldAt = Math.max(peer.foldAt ?? 0, ms + logLatency + Math.floor(logRand() * jitter));
      schedule(peer.foldAt, () => peer.rb.durable({ sealed: sim.sealed * S, segments: foldSegments(sim) }));
    }
  }
  for (; ms <= totalMs; ms++) {
    for (const run of queue.get(ms) ?? []) run();
    queue.delete(ms);
    for (const peer of peers) {
      peer.setClock(ms);
      if (ms < peer.phase || (ms - peer.phase) % 16) continue;
      const target = Math.floor((ms - peer.phase) * profile.hz / 1000);
      while (peer.last < target) {
        const at = ++peer.last + profile.delay;
        const vector = peer.last < endTick ? peer.next() : [...profile.neutral];
        peer.own.set(at, vector);
        peer.link.push(at, vector);
        peer.rb.receive(peer.i, at, vector);
      }
      const result = peer.rb.advance(target);
      assert.equal(result.lost, false);
      if (result.rolledBack) peer.depths.push(result.rolledBack);
      peer.resimulated += result.resimulated;
      peer.ticks = result.tick;
      const packet = peer.link.packet(target, peer.rb.sealed);
      for (const other of peers) {
        if (other === peer || net() < drop) continue;
        for (let copy = net() < dup ? 2 : 1; copy > 0; copy--) {
          const frame = structuredClone(packet);
          schedule(ms + latency + Math.floor(net() * jitter), () => {
            for (const [s, t, v] of other.link.receive('dev' + peer.i, peer.i, frame)) other.rb.receive(s, t, v);
          });
        }
      }
      while ((peer.committed + 1) * S <= target) {
        const k = peer.committed++;
        const vectors = Array.from({ length: S }, (_, x) => peer.own.get(k * S + x) ?? profile.neutral);
        const wait = logLatency + Math.floor(logRand() * jitter) + (peer.i === lateSeat ? lateBy : 0);
        schedule(ms + wait, () => fold({ seat: peer.i, k, runs: encodeRuns(vectors) }, peer.i));
      }
    }
  }
  // Deliver everything still in flight, including what a late fold schedules
  while (queue.size) {
    const at = Math.min(...queue.keys());
    const runs = queue.get(at) ?? [];
    queue.delete(at);
    ms = at;
    for (const run of runs) run();
  }
  const final = Math.max(...peers.map((p) => p.rb.tick));
  for (const peer of peers) assert.equal(peer.rb.advance(final).lost, false);
  return { peers, sim: win.sim, outcomes };
}

test('replicas converge to the sealed fold under random delivery, loss and duplication', () => {
  for (const seed of [11, 12, 13, 14]) {
    const run = runMatch({ inputSeed: seed, netSeed: seed * 7, logSeed: seed * 13, seconds: 8 });
    const sealedTick = run.sim.sealed * S;
    assert.ok(sealedTick >= 8 * profile.hz, 'the whole match is sealed');
    const expected = reference(run.sim, sealedTick);
    for (const peer of run.peers) {
      const finals = new Map(peer.rb.finals());
      assert.equal(finals.get(sealedTick), expected, `seed ${seed}: replica ${peer.i} at tick ${sealedTick}`);
    }
    assert.ok(run.outcomes.every(([, , code]) => code === 'ok'), 'no fact was late');
    assert.ok(run.peers.some(p => p.depths.length), 'predictions were corrected');
  }
});

test('a late seat is refused identically everywhere and the replicas converge without its inputs', () => {
  const runs = [5, 6, 7].map(netSeed => runMatch({ inputSeed: 21, netSeed, logSeed: 99, lateSeat: 2, lateBy: 3500, seconds: 8 }));
  const [first] = runs;
  const refused = first.outcomes.filter(([, , code]) => code !== 'ok');
  assert.ok(refused.length > 3, 'some of the late seat\'s facts were refused');
  assert.ok(refused.every(([seat, , code]) => seat === 2 && code === 'wm:sim_sealed'));
  const sealedTick = first.sim.sealed * S;
  const expected = reference(first.sim, sealedTick);
  for (const run of runs) {
    // The same log order: the same refusals and the same fold, whatever the live network did
    assert.deepEqual(run.outcomes, first.outcomes);
    assert.deepEqual(run.sim, first.sim);
    for (const peer of run.peers) assert.equal(new Map(peer.rb.finals()).get(sealedTick), expected);
  }
  // A refused segment counts as neutral for that seat on every replica
  const k = refused[0][1];
  const found = foldSegments(first.sim).find(([kk]) => kk === k);
  assert.ok(found);
  assert.equal(found[1][2], null);
});

// Compact every inline sealed segment onto a tape, as a seat's client does (its file is not kept)
function compact(activeLedger: SimLedger, w: Win, author: string): Win {
  const to = w.sim.sealed, text = activeLedger.tapeText(w.sim.base, to, w.sim.tail);
  const r = activeLedger.tape(w, { from: w.sim.base, to, point: { file: 'tape-' + to, size: text.length, digest: sha(text) } }, author);
  assert.ok(r.ok, code(r));
  return r.w as Win;
}

test('the log refuses facts out of turn: unseated, sealed, duplicate or malformed', () => {
  let w: Win = { appName: 'test', epoch: 0, sim: openedSim(ledger, 'test'),
    seats: [{ author: 'a', client: 't', since: 0, last: null }, null, { author: 'c', client: 't', since: 0, last: null }] };
  const runs: SimRun[] = [[S, [0, 0]]];
  const apply = (action: { seat: number; k: number; runs: SimRun[] }, author: string): string | undefined => {
    const r = ledger.input(w, action, author);
    if (r.ok) w = r.w as Win;
    return r.ok ? 'ok' : code(r);
  };
  assert.equal(apply({ seat: 1, k: 0, runs }, 'a'), 'wm:sim_not_seated');
  assert.equal(apply({ seat: 0, k: 0, runs }, 'c'), 'wm:sim_not_seated');
  assert.equal(apply({ seat: 0, k: 0, runs: [[S - 1, [0, 0]]] }, 'a'), 'wm:sim_invalid');
  assert.equal(apply({ seat: 0, k: 0, runs: [[S, [4, 0]]] }, 'a'), 'wm:sim_invalid');
  assert.equal(apply({ seat: 0, k: 0, runs }, 'a'), 'ok');
  assert.equal(apply({ seat: 0, k: 0, runs }, 'a'), 'wm:sim_duplicate');
  assert.equal(apply({ seat: 0, k: 1, runs }, 'a'), 'ok');
  assert.equal(w.sim.sealed, 0);
  assert.equal(apply({ seat: 0, k: 2, runs }, 'a'), 'ok');
  assert.equal(w.sim.sealed, 1, 'a fact for segment 2 seals segment 0');
  assert.equal(apply({ seat: 2, k: 0, runs }, 'c'), 'wm:sim_sealed');
  assert.deepEqual(w.sim.tail, [[0, [runs, null, null]]]);
  assert.equal(apply({ seat: 2, k: 1, runs: [[S, [-3, 1]]] }, 'c'), 'ok');
  assert.equal(w.seats[2]?.last, 1);
});

// Game of Life as the catalog has it (20 s segments, lag 1). Ada pauses and steps; her client
// commits the segment at once, the rest of it idle, and its clock skips to the segment's end
// (simulation-view.mjs). Returns nothing; each check names what it shows.
function checkPausedMoments(makeLedger: typeof simulationLedger): void {
  const life = simulations.find(s => s.id === 'life');
  assert.ok(life);
  const LS = life.segment;
  const lifeLedger = makeLedger({ life: ledgerProfile(life) }, sha);
  const holder = (author: string): SimHolder => ({ author, client: 't', since: 0, last: null });
  const idle: SimRun[] = [[LS, [0, 0, 0, 0, 0]]];
  const draw: SimRun[] = [[40, [0, 0, 0, 0, 0]], [1, [1, 3, 3, 3, 3]], [LS - 41, [0, 0, 0, 0, 0]]];
  const stepped = (_k: number): SimRun[] => [[100, [0, 0, 0, 0, 0]], [1, [5, 0, 0, 0, 0]], [29, [0, 0, 0, 0, 0]], [1, [7, 0, 0, 0, 0]], [LS - 131, [0, 0, 0, 0, 0]]];
  const input = (w: Win, seat: number, k: number, runs: SimRun[], author: string): Win => {
    const r = lifeLedger.input(w, { seat, k, runs }, author);
    assert.ok(r.ok, `${author} commits segment ${k}: ${code(r)}`);
    return r.w as Win;
  };

  // Alone at the board (Bob watches): the step's own fact seals the stepped moment
  let w: Win = { appName: 'life', epoch: 0, seats: [holder('ada'), null, null, null], sim: openedSim(lifeLedger, 'life') };
  w = input(w, 0, 0, stepped(0), 'ada');
  assert.equal(w.sim.sealed * LS, LS, 'the stepped moment is sealed as soon as the step\'s fact folds');
  assert.equal(lifeLedger.fork(w, LS).ok, true, 'a take-over at the stepped moment is accepted');
  // Bob sits down and sends an input for a tick before it: refused like any late fact
  w = won(lifeLedger.seat(w, { slot: 1, join: true, client: 't' }, 'bob', false));
  assert.equal(code(lifeLedger.input(w, { seat: 1, k: 0, runs: draw }, 'bob')), 'wm:sim_sealed', 'a late input for the stepped tick is refused');

  // Bob drew in the same segment before Ada stepped: her fact waits for his, nothing of his is lost
  w = input(w, 0, 1, stepped(1), 'ada');
  assert.equal(w.sim.sealed, 1, 'another holder\'s inputs for the segment are still welcome');
  w = input(w, 1, 1, draw, 'bob');
  assert.equal(w.sim.sealed, 2, 'the last holder\'s fact seals the stepped moment');
  assert.deepEqual(w.sim.tail.find(([kk]) => kk === 1), [1, [stepped(1), draw, null, null]], 'both holders\' inputs are in the sealed segment');

  // After resume Bob's tab is gone, his seat still held: the lag rule seals each segment a segment late
  w = input(w, 0, 2, idle, 'ada');
  assert.equal(w.sim.sealed, 2, 'a silent holder is waited for');
  w = input(w, 0, 3, idle, 'ada');
  assert.equal(w.sim.sealed, 3, 'a silent holder holds the seal up for one segment, no longer');
  // Once his seat is stale (free to take), he holds nobody up
  let k = 4;
  while (w.seats[1] && !lifeLedger.stale(w, w.seats[1])) w = input(w, 0, k++, idle, 'ada');
  assert.equal(w.sim.sealed, k - 1);
  w = input(w, 0, k, stepped(k), 'ada');
  assert.equal(w.sim.sealed, k + 1, 'a stale holder is not waited for');
}

test('a paused or stepped moment is sealed as soon as the last holder\'s fact folds; late inputs are refused', () => {
  checkPausedMoments(simulationLedger);
});

// How long a match may run. Life is an open-ended sandbox: pausing or stepping skips to a segment's
// end, so a match end counted in ticks would come sooner the more someone steps. It has none; a
// game with a set length (the dungeon, 30 minutes) still ends there.
function checkMatchLength(makeLedger: typeof simulationLedger): void {
  const life = simulations.find(s => s.id === 'life');
  const dungeon = simulations.find(s => s.id !== 'life' && s.maxSeconds);
  assert.ok(life && dungeon && dungeon.maxSeconds);
  const LS = life.segment;
  const activeLedger = makeLedger({ life: ledgerProfile(life), [dungeon.id]: ledgerProfile(dungeon) }, sha);
  const holder: SimHolder = { author: 'ada', client: 't', since: 0, last: null };
  // Each step on a paused board: the step, then the rest of its segment idle. Ten hours of them
  let w: Win = { appName: 'life', epoch: 0, seats: [holder, null, null, null], sim: openedSim(activeLedger, 'life') };
  const step: SimRun[] = [[1, [7, 0, 0, 0, 0]], [LS - 1, [0, 0, 0, 0, 0]]];
  for (let k = 0; k < 1800; k++) {
    const r = activeLedger.input(w, { seat: 0, k, runs: step }, 'ada');
    assert.ok(r.ok, `a paused Life stepped ${k + 1} times never ends (${code(r)})`);
    w = r.w as Win;
    if (w.sim.tail.length >= 24) w = compact(activeLedger, w, 'ada');
  }
  assert.equal(activeLedger.fork(w, w.sim.sealed * LS).ok, true, 'its newest moment can be taken over');
  // The dungeon's match ends after its set length, however it got there
  const DS = dungeon.segment, last = dungeon.hz * dungeon.maxSeconds / DS - 1;
  const d: Win = { appName: dungeon.id, epoch: 0, seats: [holder, null, null, null], sim: { ...openedSim(activeLedger, dungeon.id), sealed: last, base: last } };
  const idle: SimRun[] = [[DS, dungeon.fields.map(() => 0)]];
  assert.equal(activeLedger.input(d, { seat: 0, k: last, runs: idle }, 'ada').ok, true);
  assert.equal(code(activeLedger.input(d, { seat: 0, k: last + 1, runs: idle }, 'ada')), 'wm:sim_over', 'a match with a set length ends there');
}

test('a paused Life stepped for hours never reaches a match end; a game with a set length still ends there', () => {
  checkMatchLength(simulationLedger);
  // The replicas' runtime has no end for it either
  const life = simulations.find(s => s.id === 'life');
  assert.ok(life);
  const lifeProfile = simulationProfile(life);
  const engine = { tick() {}, save: () => new Uint8Array(1), restore() {}, stateDigest: () => '0' };
  const rb = createRollback({ profile: lifeProfile, engine, tick: 200_000 });
  assert.equal(rb.receive(0, 200_010, [7, 0, 0, 0, 0]), true, 'a replica takes a step ten hours in');
  assert.equal(rb.advance(200_020).tick, 200_020, 'and runs past it');
});

// Catching up after an idle stretch: a seat's fact for k stands for its idle segments [from, k).
// Game of Life as the catalog has it (lag 1, 20 s segments, 3 idle minutes per 9 segments).
function checkIdleCatchUp(makeLedger: typeof simulationLedger): void {
  const life = simulations.find(s => s.id === 'life');
  assert.ok(life);
  const LS = life.segment;
  const lifeLedger = makeLedger({ life: ledgerProfile(life) }, sha);
  const holder = (author: string): SimHolder => ({ author, client: 't', since: 0, last: null });
  const idle: SimRun[] = [[LS, [0, 0, 0, 0, 0]]];
  const draw: SimRun[] = [[9, [0, 0, 0, 0, 0]], [1, [1, 5, 5, 6, 6]], [LS - 10, [0, 0, 0, 0, 0]]];
  const apply = (w: Win, fact: { seat: number; k: number; from?: number; runs: SimRun[] }, author: string) => lifeLedger.input(w, fact, author);
  const ok = (w: Win, fact: { seat: number; k: number; from?: number; runs: SimRun[] }, author: string): Win => {
    const r = apply(w, fact, author);
    assert.ok(r.ok, `${author} commits segment ${fact.k}: ${code(r)}`);
    return r.w as Win;
  };

  // Alone: Ada draws, leaves the board open and idle for 500 segments (almost three hours), draws again
  let w: Win = { appName: 'life', epoch: 0, seats: [holder('ada'), null, null, null], sim: openedSim(lifeLedger, 'life') };
  w = ok(w, { seat: 0, k: 0, runs: draw }, 'ada');
  const r = apply(w, { seat: 0, k: 500, from: 1, runs: draw }, 'ada');
  assert.equal(r.ok && (r.w as Win).sim.sealed, 501, 'one write catches a lone holder up after any idle stretch');
  w = won(r);
  assert.deepEqual(w.sim.tail.map(([k]) => k), [0, 500], 'idle segments take no room');
  assert.deepEqual([w.sim.open, w.sim.idle], [[], []]);

  // Two at the board, both idle since segment 1: Ada's catch-up fact speaks for her seat only
  w = { appName: 'life', epoch: 0, seats: [holder('ada'), holder('bob'), null, null], sim: openedSim(lifeLedger, 'life') };
  w = ok(ok(w, { seat: 0, k: 0, runs: draw }, 'ada'), { seat: 1, k: 0, runs: idle }, 'bob');
  w = ok(w, { seat: 0, k: 300, from: 1, runs: draw }, 'ada');
  assert.equal(w.sim.sealed, 2, 'one fact never seals far past what a live holder covered');
  assert.equal(code(apply(w, { seat: 0, k: 150, runs: draw }, 'ada')), 'wm:sim_duplicate', 'a seat that declared a segment idle cannot add to it');
  // Bob drew late in the stretch; his one catch-up fact keeps it and seals the stretch
  w = ok(w, { seat: 1, k: 299, from: 2, runs: draw }, 'bob');
  assert.equal(w.sim.sealed, 300, 'the last holder\'s catch-up fact seals the stretch they both covered');
  assert.deepEqual(w.sim.tail.map(([k, perSeat]) => [k, perSeat.map(Boolean)]),
    [[0, [true, true, false, false]], [299, [false, true, false, false]]], 'a live holder\'s inputs in the stretch are kept');

  // However a seat writes ahead, what it leaves open on the log stays bounded
  w = { appName: 'life', epoch: 0, seats: [holder('ada'), holder('bob'), null, null], sim: openedSim(lifeLedger, 'life') };
  let refused: string | undefined;
  for (let i = 0; i < 80 && !refused; i++) {
    const r2 = apply(w, { seat: 0, k: 400 + 3 * i, runs: draw }, 'ada');
    if (r2.ok) w = r2.w as Win; else refused = r2.code;
  }
  assert.equal(refused, 'wm:sim_ahead', 'open facts stay bounded');
  assert.ok(w.sim.open.length + w.sim.idle.length <= 64);
}

test('after any idle stretch a seat catches up with one fact; it never seals past a live holder\'s inputs', () => {
  checkIdleCatchUp(simulationLedger);
  // The client's plan: one fact per segment with inputs, one for a trailing idle stretch, none for
  // what the seat covers already
  const active = new Set([3, 9]);
  assert.deepEqual(seatFacts(1, 500, k => active.has(k)), [{ k: 3, from: 1 }, { k: 9, from: 4 }, { k: 500, from: 10 }]);
  assert.deepEqual(seatFacts(1, 9, k => active.has(k)), [{ k: 3, from: 1 }, { k: 9, from: 4 }]);
  assert.deepEqual(seatFacts(1, 8, k => active.has(k), k => k === 6), [{ k: 3, from: 1 }, { k: 5, from: 4 }, { k: 8, from: 7 }]);
  assert.deepEqual(seatFacts(5, 4, () => true), []);
});

// A match that never ends piles up no state: the client's compaction and merges (tapeMerge) keep
// the inline tail and the tape records bounded, and the reducer checks every file's text itself,
// and that a merge's CAS node (Chronolog's own hash) links its index file and every tape it merged
function checkMerging(makeLedger: typeof simulationLedger): Win {
  const life = simulations.find(s => s.id === 'life');
  assert.ok(life);
  const LS = life.segment;
  const lifeLedger = makeLedger({ life: ledgerProfile(life) }, sha);
  const holder: SimHolder = { author: 'ada', client: 't', since: 0, last: null };
  const step: SimRun[] = [[1, [7, 0, 0, 0, 0]], [LS - 1, [0, 0, 0, 0, 0]]];
  const point = (text: string, file: string) => ({ file, size: text.length, digest: sha(text), content: sha(text) });
  // What retains each file, as this test made it: a merged record's node, else its own file
  const nodes = new Map<string, string>();
  const tag = new TextEncoder().encode('chronolog-sim-tape-links/v1');
  const nodeOf = (text: string, records: readonly TapeRecord[]): string =>
    computeCasHash(tag, [...new Set([sha(text), ...records.map(r => nodes.get(r.file) ?? String(r.content ?? ''))])].sort());
  const linked = "a merged tape's node links its index file and every tape it merged";
  let w: Win = { appName: 'life', epoch: 0, seats: [holder, null, null, null], sim: openedSim(lifeLedger, 'life') };
  // A seat that never compacts is held at TAIL_MAX inline segments
  for (let k = 0; k < 32; k++) w = won(lifeLedger.input(w, { seat: 0, k, runs: step }, 'ada'));
  assert.equal(code(lifeLedger.input(w, { seat: 0, k: 32, runs: step }, 'ada')), 'wm:sim_full', 'inline segments stay bounded until a seat compacts');
  assert.equal(code(lifeLedger.tape(w, { from: 0, to: 0, point: point(lifeLedger.tapeText(0, 0, []), 'empty') }, 'ada')), 'wm:sim_stale');
  // A day of stepping (two steps a minute), compacted and merged as the client does
  let most = 0, merges = 0;
  for (let k = 32; k < 4400; k++) {
    if (w.sim.tail.length >= 24) {
      const inside = w.sim.tail.slice(0, 24), to = w.sim.tail.length > 24 ? w.sim.tail[24][0] : w.sim.sealed;
      const r = lifeLedger.tape(w, { from: w.sim.base, to, point: { ...point(lifeLedger.tapeText(w.sim.base, to, inside), 'tape-' + k), node: 'f'.repeat(64) } }, 'ada');
      assert.ok(r.ok, code(r));
      assert.equal((r.w as Win).sim.tape.at(-1)?.node, undefined, 'a compacted tape names no node, whatever its writer says');
      w = r.w as Win;
    }
    const plan = tapeMerge(w.sim.tape);
    if (plan) {
      const text = lifeLedger.indexText(plan.from, plan.to, plan.records), node = nodeOf(text, plan.records);
      if (!merges) {
        assert.equal(code(lifeLedger.merge(w, { from: plan.from, to: plan.to, point: { ...point(text, 'x'), digest: sha(text + ' '), node } }, 'ada')),
          'wm:sim_tape_mismatch', 'a merge whose index differs from the records is refused');
        assert.equal(code(lifeLedger.merge(w, { from: plan.from + 1, to: plan.to, point: { ...point(text, 'x'), node } }, 'ada')), 'wm:sim_stale');
      }
      if (merges < 3) {
        // A node that leaves out what it merged (an index file alone, say) would let a sweep take them
        for (const bad of [computeCasHash(tag, [sha(text)]), nodeOf(text, plan.records.slice(1)), undefined]) {
          assert.equal(code(lifeLedger.merge(w, { from: plan.from, to: plan.to, point: { ...point(text, 'x'), ...(bad && { node: bad }) } }, 'ada')),
            'wm:sim_tape_mismatch', linked);
        }
      }
      const r = lifeLedger.merge(w, { from: plan.from, to: plan.to, point: { ...point(text, 'tapes-' + k), node } }, 'ada');
      assert.ok(r.ok, `${linked} (${code(r)})`);
      assert.equal((r.w as Win).sim.tape.find(t => t.file === 'tapes-' + k)?.node, node, linked);
      nodes.set('tapes-' + k, node);
      w = r.w as Win;
      merges++;
    }
    const r = lifeLedger.input(w, { seat: 0, k, runs: step }, 'ada');
    assert.ok(r.ok, `input is never refused however long the match runs (segment ${k}: ${code(r)})`);
    w = r.w as Win;
    most = Math.max(most, w.sim.tape.length);
  }
  assert.ok(most <= 24, `tape records stay bounded (${most})`);
  assert.ok(w.sim.tape.some(r => (r.level ?? 0) >= 2), 'a merge of merged records sits a level above them');
  // A merge holds MERGE_MAX records at most, and nests LEVEL_MAX deep at most
  const rec = (i: number, level?: number): TapeRecord => ({ from: i, to: i + 1, file: 'f' + i, size: 1, digest: 'a'.repeat(64), ...(level !== undefined ? { level } : {}) });
  const many: Win = { ...w, sim: { ...w.sim, tape: Array.from({ length: 33 }, (_, i) => rec(i)) } };
  const all = lifeLedger.indexText(0, 33, many.sim.tape);
  assert.equal(code(lifeLedger.merge(many, { from: 0, to: 33, point: point(all, 'all') }, 'ada')), 'wm:sim_stale', 'a merge holds MERGE_MAX records at most');
  const deep: Win = { ...w, sim: { ...w.sim, tape: [rec(0, 16), rec(1, 16)] } };
  const two = lifeLedger.indexText(0, 2, deep.sim.tape);
  assert.equal(code(lifeLedger.merge(deep, { from: 0, to: 2, point: point(two, 'two') }, 'ada')), 'wm:sim_invalid', 'merges nest LEVEL_MAX deep at most');
  return w;
}

test('a match that runs for a day keeps bounded state and never refuses input: tapes merge into index files', () => {
  const w = checkMerging(simulationLedger);
  // The records still cover the day in order; a take-over at its end starts from them, merged ones whole
  const life = simulations.find(s => s.id === 'life');
  assert.ok(life);
  const lifeLedger = simulationLedger({ life: ledgerProfile(life) }, sha);
  const LS = life.segment;
  const { origin } = accepted(lifeLedger.fork(w, w.sim.sealed * LS));
  let at = 0;
  for (const part of origin.parts) { assert.equal(part.from, at); at = part.to; }
  assert.equal(at, w.sim.sealed);
  assert.ok(origin.parts.some(part => (part.level ?? 0) >= 2));
});

test('tape compaction must match the reducer\'s own digest; snapshots and marks flag a split', () => {
  let w: Win = { appName: 'test', epoch: 0, sim: openedSim(ledger, 'test'), seats: [{ author: 'a', client: 't', since: 0, last: null }, null, null] };
  for (let k = 0; k < 12; k++) w = won(ledger.input(w, { seat: 0, k, runs: [[S, [k % 3, 0]]] }, 'a'));
  assert.equal(w.sim.sealed, 12, 'a lone holder\'s facts seal their segments at once');
  const text = ledger.tapeText(0, 8, w.sim.tail.slice(0, 8));
  const point = { file: 'tape-1', size: text.length, digest: sha(text) };
  assert.equal(code(ledger.tape(w, { from: 0, to: 8, point: { ...point, digest: sha(text + ' ') } }, 'a')), 'wm:sim_tape_mismatch');
  assert.equal(code(ledger.tape(w, { from: 1, to: 8, point }, 'a')), 'wm:sim_stale');
  assert.equal(code(ledger.tape(w, { from: 0, to: 8, point }, 'b')), 'wm:sim_not_seated');
  w = won(ledger.tape(w, { from: 0, to: 8, point: { ...point, level: 3 } }, 'a'));
  assert.deepEqual([w.sim.base, w.sim.tail.length, w.sim.tape.length], [8, 4, 1]);
  assert.equal(w.sim.tape[0].level, undefined, 'a compacted tape is level 0, whatever its writer says');
  const snap = { file: 'snap-1', size: 10, length: 20, digest: 'a'.repeat(64), gzip: true };
  assert.equal(code(ledger.snapshot(w, { tick: 5, state: 'ab', point: snap }, 'a', 1, null)), 'wm:sim_invalid');
  assert.equal(code(ledger.snapshot(w, { tick: 13 * S, state: 'ab', point: snap }, 'a', 1, null)), 'wm:sim_invalid', 'not yet sealed');
  w = won(ledger.snapshot(w, { tick: 4 * S, state: 'ab', point: snap }, 'a', 1, 'sim.snap.snap-1'));
  assert.deepEqual(w.sim.snaps.at(-1), { tick: 4 * S, state: 'ab', file: 'snap-1', size: 10, length: 20,
    digest: 'a'.repeat(64), gzip: true, time: 1, write: 'sim.snap.snap-1' }, 'a snapshot names the write that made it');
  assert.equal(code(ledger.snapshot(w, { tick: 3 * S, state: 'ab', point: snap }, 'a', 1, null)), 'wm:sim_stale');
  w = won(ledger.input(w, { seat: 0, k: 12, runs: [[S, [0, 0]]], mark: [4 * S, 'cd'] }, 'a'));
  assert.equal(w.sim.split, 4 * S, 'a replica attested a different state at the snapshot tick');
});

test('a stale seat is free to take; a live one is not', () => {
  let w: Win = { appName: 'test', epoch: 0, sim: openedSim(ledger, 'test'), seats: [null, null, null] };
  const claim = (slot: number, author: string): string | undefined => {
    const r = ledger.seat(w, { slot, join: true, client: 'tab', epoch: w.epoch }, author, false);
    if (r.ok) w = r.w as Win;
    return r.ok ? 'ok' : code(r);
  };
  assert.equal(claim(0, 'a'), 'ok');
  assert.equal(claim(1, 'b'), 'ok');
  assert.equal(claim(0, 'c'), 'wm:seat_taken');
  assert.equal(code(ledger.seat(w, { slot: 0, join: true, client: 'tab', epoch: w.epoch - 1 }, 'c')), 'wm:seat_taken', 'a join is decided on the seats as they are, whatever epoch it saw');
  for (let k = 0; k < 20; k++) w = won(ledger.input(w, { seat: 1, k, runs: [[S, [0, 0]]] }, 'b'));
  assert.equal(claim(0, 'c'), 'ok', 'seat 0 committed nothing for more than 15 sealed segments');
  assert.equal(claim(1, 'd'), 'wm:seat_taken');
});

test('a seat holder marks itself ready; nobody else can, and a spectator never writes a seat\'s inputs', () => {
  let w: Win = { appName: 'test', epoch: 0, sim: openedSim(ledger, 'test'), seats: [null, null, null] };
  w = won(ledger.seat(w, { slot: 0, join: true, client: 'tab', epoch: 0 }, 'a', false));
  w = won(ledger.seat(w, { slot: 1, join: true, client: 'tab', epoch: 1 }, 'b', false));
  assert.deepEqual(w.seats, [{ author: 'a', client: 'tab', since: 0, last: null, ready: false },
    { author: 'b', client: 'tab', since: 0, last: null, ready: false }, null]);
  assert.equal(w.epoch, 2);
  // Ready changes no claim: no epoch needed, none bumped, and only the holder's own flag
  const ready = ledger.seat(w, { slot: 0, ready: true }, 'a', false);
  assert.ok(ready.ok);
  const readyWin = ready.w as Win;
  assert.deepEqual([readyWin.seats[0]?.ready, readyWin.seats[1]?.ready, readyWin.epoch], [true, false, 2]);
  assert.equal(code(ledger.seat(w, { slot: 0, ready: true }, 'b', false)), 'wm:seat_owner', 'only the holder readies its seat');
  assert.equal(code(ledger.seat(w, { slot: 0, ready: true }, 'b', true)), 'wm:seat_owner', 'even the owner cannot ready a seat for someone');
  assert.equal(code(ledger.seat(w, { slot: 2, ready: true }, 'c', false)), 'wm:seat_owner');
  assert.equal(code(ledger.seat(w, { slot: 3, ready: true }, 'a', false)), 'wm:invalid_seat');
  assert.equal(code(ledger.seat(w, { slot: 0, ready: 'yes' as unknown as boolean }, 'a', false)), 'wm:invalid_seat');
  w = readyWin;
  // Taking a seat again (another tab of the same device) starts it not ready
  w = won(ledger.seat(w, { slot: 0, join: true, client: 'other', epoch: 2 }, 'a', false));
  assert.deepEqual([w.seats[0]?.client, w.seats[0]?.ready, w.epoch], ['other', false, 3]);
  // A spectator ('s', holding no seat) and a player writing for another seat are both refused,
  // and the refused facts leave the fold untouched
  const runs: SimRun[] = [[S, [1, 0]]];
  for (const [seat, author] of [[0, 's'], [1, 's'], [2, 's'], [1, 'a'], [0, 'b']] as const)
    assert.equal(code(ledger.input(w, { seat, k: 0, runs }, author)), 'wm:sim_not_seated', `seat ${seat} by ${author}`);
  assert.equal(code(ledger.tape(w, { from: 0, to: 1, point: { file: 'f', digest: 'a'.repeat(64), size: 1 } }, 's')), 'wm:sim_not_seated');
  assert.deepEqual(w.sim.open, []);
  const own = ledger.input(w, { seat: 1, k: 0, runs }, 'b');
  assert.ok(own.ok);
  assert.deepEqual((own.w as Win).sim.open, [[0, [null, runs, null]]]);
});

test('the snapshot ring restores the newest snapshot before a correction; corrections behind the seal are lost', () => {
  const engine = tinyEngine(spec.seats);
  const rb = createRollback({ profile, engine });
  const restores: number[] = [];
  const restore = engine.restore;
  engine.restore = bytes => { restores.push(rb.tick); restore(bytes); };
  rb.advance(10);
  assert.equal(rb.receive(1, 5, [2, 1]), true);
  assert.equal(rb.receive(1, 5, [3, 1]), false, 'the first live value for a tick wins');
  const result = rb.advance(12);
  assert.deepEqual([result.rolledBack, result.resimulated, result.tick, result.rendered], [6, 6, 12, true]);
  // Straight-line replay of the same facts gives the same state
  const check = tinyEngine(spec.seats);
  for (let t = 0; t < 12; t++) {
    const vectors = rb.inputs(t);
    check.tick({ inputs: vectors.map(([move, fire]) => ({ move, fire: fire === 1 })), render: false });
  }
  assert.equal(rb.digest(), check.stateDigest());
  assert.equal(rb.inputs(9)[1][0], 2, 'the late fact is repeated as the prediction for later ticks');
  // A correction for an unchanged input costs nothing
  assert.equal(rb.receive(0, 3, profile.neutral), true);
  assert.equal(rb.advance(12).rolledBack, 0);
  // Seal past a boundary: the boundary's state is final; a later change below it cannot be applied
  rb.advance(3 * S + 5);
  rb.durable({ sealed: 2 * S, segments: [[0, [null, [[S, [1, 0]]], null]], [1, [null, null, null]]] });
  const sealedRun = rb.advance(3 * S + 5);
  assert.ok(sealedRun.rolledBack > 0);
  assert.equal(new Map(rb.finals()).has(2 * S), true);
  assert.equal(rb.receive(2, 2 * S - 1, [1, 1]), false, 'a sealed tick takes no live fact');
  rb.durable({ sealed: 2 * S, segments: [[0, [[[S, [3, 0]]], null, null]]] });
  assert.equal(rb.advance(3 * S + 6).lost, true, 'the change is behind every retained snapshot');
});

test('joining from a final snapshot equals the full replay, and a fork continues from its origin alone', () => {
  const run = runMatch({ inputSeed: 41, netSeed: 42, logSeed: 43, seconds: 6 });
  const [host] = run.peers;
  const sealedTick = run.sim.sealed * S;
  const at = sealedTick - 2 * S;
  // Join: a new replica starts from the final state at `at` plus the fold, not from tick 0
  let w: Win = { appName: 'test', epoch: 0, seats: [null, null, null], sim: run.sim };
  const fullReplay = reference(run.sim, sealedTick);
  const engine = tinyEngine(spec.seats);
  const replica = createRollback({ profile, engine, tick: 0 });
  replica.durable({ sealed: sealedTick, segments: foldSegments(run.sim) });
  replica.advance(at);
  const snapshot = replica.finalState(at);
  assert.ok(snapshot, 'the boundary state is final and retained');
  const joiner = createRollback({ profile, engine: tinyEngine(spec.seats), tick: at, state: snapshot.bytes });
  joiner.durable({ sealed: sealedTick, segments: foldSegments(run.sim) });
  joiner.advance(sealedTick);
  assert.equal(joiner.digest(), fullReplay);
  assert.equal(new Map(host.rb.finals()).get(sealedTick), fullReplay);
  // Take over: snapshot at `at` on the log, fork at a later sealed boundary
  w = code(ledger.snapshot(w, { tick: at, state: snapshot.digest, point: { file: 'snap', size: 1, length: 1,
    digest: 'b'.repeat(64), gzip: true } }, 'x', 1, null)) === 'wm:sim_not_seated' ? w : assert.fail('unseated snapshot');
  w = { ...w, seats: [{ author: 'x', client: 't', since: 0, last: null }, null, null] };
  w = won(ledger.snapshot(w, { tick: at, state: snapshot.digest, point: { file: 'snap', size: 1, length: 1,
    digest: 'b'.repeat(64), gzip: true } }, 'x', 1, null));
  const forkTick = sealedTick - S;
  assert.equal(code(ledger.fork(w, forkTick + 1)), 'wm:sim_unsealed');
  assert.equal(code(ledger.fork(w, sealedTick + S)), 'wm:sim_unsealed');
  const { origin } = accepted(ledger.fork(w, forkTick));
  assert.ok(origin.snap);
  assert.equal(origin.snap.tick, at);
  assert.deepEqual(origin.parts.flatMap(p => p.segs ? [[p.from, p.to]] : []), [[at / S, forkTick / S]]);
  const child = { appName: 'test', epoch: 0, seats: [null, null, null], sim: openedSim(ledger, 'test', origin) };
  assert.deepEqual([child.sim.start, child.sim.sealed, child.sim.base], [forkTick / S, forkTick / S, forkTick / S]);
  // The fork's replica: the origin snapshot plus the origin's inline segments reach the fork tick
  const forked = createRollback({ profile, engine: tinyEngine(spec.seats), tick: at, state: snapshot.bytes });
  forked.durable({ sealed: forkTick, segments: origin.parts.flatMap(p => p.segs ?? []) });
  forked.advance(forkTick);
  assert.equal(forked.digest(), reference(run.sim, forkTick));
  // Play on in the fork: the original's history does not change
  let c: Win = { ...child, seats: [{ author: 'y', client: 't', since: forkTick / S, last: null }, null, null] };
  const before = structuredClone(w.sim);
  for (let k = forkTick / S; k < forkTick / S + 3; k++) c = won(ledger.input(c, { seat: 0, k, runs: [[S, [-3, 1]]] }, 'y'));
  assert.equal(code(ledger.input(c, { seat: 0, k: forkTick / S - 1, runs: [[S, [0, 0]]] }, 'y')), 'wm:sim_sealed');
  forked.durable({ sealed: c.sim.sealed * S, segments: foldSegments(c.sim) });
  forked.advance(c.sim.sealed * S);
  assert.notEqual(forked.digest(), reference(run.sim, c.sim.sealed * S));
  assert.deepEqual(w.sim, before);
});
