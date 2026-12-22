// The leaderless rollback runtime: replicas exchanging live inputs over a lossy, reordering,
// duplicating network and committing them to a simulated log must converge to the state the log's
// sealed facts define, refuse the same late facts, and resume identically from a snapshot or a fork.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  createLiveLink, createRollback, decodeRuns, encodeRuns, foldSegments, ledgerProfile, seatFacts, simulationLedger,
  simulationProfile, tapeMerge,
} from '../../docs/tutorial/shared/helpers/simulation-runtime.mjs';
import { simulations } from '../../docs/tutorial/templates/desktop/simulation-catalog.mjs';
import { computeCasHash } from '@chronolog/peer-session/kernel';

const spec = {
  hz: 30, seats: 3, maxSeconds: 600, delay: 2, segment: 30, lag: 2, every: 2, window: 20, predict: 'repeat',
  fields: [['move', -3, 3], ['fire', 0, 1, 'boolean']],
};
const profile = simulationProfile(spec);
const S = profile.segment;
const sha = text => createHash('sha256').update(text).digest('hex');
const ledger = simulationLedger({ test: ledgerProfile(spec) }, sha);

// A tiny deterministic engine whose state depends on every input of every tick, in order.
function tinyEngine(seats) {
  let s = new Int32Array(seats + 1);
  let frames = 0;
  return {
    tick({ inputs, render }) {
      assert.equal(inputs.length, seats);
      for (let i = 0; i < seats; i++) {
        const v = inputs[i];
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

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
}

function heldInputs(rand) {
  let move = 0, fire = 0;
  return () => {
    if (rand() < 0.12) move = Math.floor(rand() * 7) - 3;
    if (rand() < 0.06) fire = 1 - fire;
    return [move, fire];
  };
}

// The state the log defines: its sealed segments (a seat without a fact is neutral) from tick 0.
function reference(sim, until) {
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
  logLatency = 80, lateSeat = -1, lateBy = 0, seconds = 10 } = {}) {
  const net = rng(netSeed), logRand = rng(logSeed), inputsRand = rng(inputSeed);
  let win = { appName: 'test', epoch: 0, sim: ledger.open('test'),
    seats: Array.from({ length: spec.seats }, (_, i) => ({ author: 'dev' + i, client: 'tab', since: 0, last: null })) };
  const outcomes = [];
  const queue = new Map();
  const schedule = (at, run) => { const list = queue.get(at) ?? []; list.push(run); queue.set(at, list); };
  const /** @type {any[]} */ peers = Array.from({ length: spec.seats }, (_, i) => {
    let clock = 0;
    return {
      i, engine: null, own: new Map(), last: -1, committed: 0, phase: Math.floor(inputsRand() * 16),
      next: heldInputs(rng(inputSeed * 31 + i)), depths: [], resimulated: 0, ticks: 0,
      link: createLiveLink({ profile, seat: i, now: () => clock }), setClock: ms => { clock = ms; },
    };
  });
  for (const peer of peers) {
    peer.engine = tinyEngine(spec.seats);
    peer.rb = createRollback({ profile, engine: peer.engine });
  }
  const endTick = seconds * profile.hz;
  const totalMs = Math.ceil((seconds + (profile.lag + 4) * S / profile.hz) * 1000);
  let ms = 0;
  function fold(action, seat) {
    const result = ledger.input(win, action, 'dev' + seat);
    outcomes.push([seat, action.k, result.ok ? 'ok' : result.code]);
    if (!result.ok) return;
    win = result.w;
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
        const vector = peer.last < endTick ? peer.next() : profile.neutral;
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
    const runs = queue.get(at);
    queue.delete(at);
    ms = at;
    for (const run of runs) run();
  }
  const final = Math.max(...peers.map((/** @type {any} */ p) => p.rb.tick));
  for (const peer of peers) assert.equal(peer.rb.advance(final).lost, false);
  return { peers, sim: win.sim, outcomes };
}

const percentile = (values, p) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
};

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
  assert.equal(foldSegments(first.sim).find(([kk]) => kk === k)[1][2], null);
});

// Compact every inline sealed segment onto a tape, as a seat's client does (its file is not kept)
function compact(ledger, w, author) {
  const to = w.sim.sealed, text = ledger.tapeText(w.sim.base, to, w.sim.tail);
  const r = ledger.tape(w, { from: w.sim.base, to, point: { file: 'tape-' + to, size: text.length, digest: sha(text) } }, author);
  assert.ok(r.ok, r.code);
  return r.w;
}

test('the log refuses facts out of turn: unseated, sealed, duplicate or malformed', () => {
  let w = { appName: 'test', epoch: 0, sim: ledger.open('test'),
    seats: [{ author: 'a', client: 't', since: 0, last: null }, null, { author: 'c', client: 't', since: 0, last: null }] };
  const runs = [[S, [0, 0]]];
  const apply = (action, author) => {
    const r = ledger.input(w, action, author);
    if (r.ok) w = r.w;
    return r.ok ? 'ok' : r.code;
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
  assert.equal(w.seats[2].last, 1);
});

// Game of Life as the catalog has it (20 s segments, lag 1). Ada pauses and steps; her client
// commits the segment at once, the rest of it idle, and its clock skips to the segment's end
// (simulation-view.mjs). Returns nothing; each check names what it shows.
function checkPausedMoments(makeLedger) {
  const life = simulations.find(s => s.id === 'life'), LS = life.segment;
  const ledger = makeLedger({ life: ledgerProfile(life) }, sha);
  const holder = author => ({ author, client: 't', since: 0, last: null });
  const idle = [[LS, [0, 0, 0, 0, 0]]], draw = [[40, [0, 0, 0, 0, 0]], [1, [1, 3, 3, 3, 3]], [LS - 41, [0, 0, 0, 0, 0]]];
  const stepped = _k => [[100, [0, 0, 0, 0, 0]], [1, [5, 0, 0, 0, 0]], [29, [0, 0, 0, 0, 0]], [1, [7, 0, 0, 0, 0]], [LS - 131, [0, 0, 0, 0, 0]]];
  const input = (w, seat, k, runs, author) => {
    const r = ledger.input(w, { seat, k, runs }, author);
    assert.ok(r.ok, `${author} commits segment ${k}: ${r.code}`);
    return r.w;
  };

  // Alone at the board (Bob watches): the step's own fact seals the stepped moment
  let w = { appName: 'life', epoch: 0, seats: [holder('ada'), null, null, null], sim: ledger.open('life') };
  w = input(w, 0, 0, stepped(0), 'ada');
  assert.equal(w.sim.sealed * LS, LS, 'the stepped moment is sealed as soon as the step\'s fact folds');
  assert.equal(ledger.fork(w, LS).ok, true, 'a take-over at the stepped moment is accepted');
  // Bob sits down and sends an input for a tick before it: refused like any late fact
  w = ledger.seat(w, { slot: 1, join: true, client: 't' }, 'bob', false).w;
  assert.equal(ledger.input(w, { seat: 1, k: 0, runs: draw }, 'bob').code, 'wm:sim_sealed', 'a late input for the stepped tick is refused');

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
  while (!ledger.stale(w, w.seats[1])) w = input(w, 0, k++, idle, 'ada');
  assert.equal(w.sim.sealed, k - 1);
  w = input(w, 0, k, stepped(k), 'ada');
  assert.equal(w.sim.sealed, k + 1, 'a stale holder is not waited for');
}

test('a paused or stepped moment is sealed as soon as the last holder\'s fact folds; late inputs are refused', () => {
  checkPausedMoments(simulationLedger);
});

// Each sealing rule, mutated, must fail the assertion named for it (fragment must match exactly once)
const SEAL_MUTATIONS = [
  ['if (end <= sealed) break;', 'break;', 'the stepped moment is sealed as soon as the step\'s fact folds'],
  ['const live = seats.flatMap((h, s) => h && !stale(w, h) ? [s] : []);', 'const live = [seat];', 'another holder\'s inputs for the segment are still welcome'],
  ['const live = seats.flatMap((h, s) => h && !stale(w, h) ? [s] : []);', 'const live = seats.flatMap((h, s) => h ? [s] : []);', 'a stale holder is not waited for'],
  ['let sealed = Math.max(sim.sealed, Math.min(k - p.lag + 1, sim.sealed + 1));', 'let sealed = sim.sealed;', 'a silent holder holds the seal up for one segment, no longer'],
];
test('sealing rules: every mutation fails its designated assertion', () => {
  const source = simulationLedger.toString();
  for (const [fragment, replacement, designated] of SEAL_MUTATIONS) {
    assert.equal(source.split(fragment).length - 1, 1, `the fragment for "${designated}" matches exactly once`);
    const mutant = new Function(`return (${source.replace(fragment, replacement)});`)();
    let error = null;
    try { checkPausedMoments(mutant); } catch (e) { error = e; }
    assert.ok(error, `the mutation for "${designated}" survived`);
    assert.equal(error.code, 'ERR_ASSERTION', `the mutation for "${designated}" failed another way: ${error.message}`);
    assert.ok(error.message.includes(designated), `the mutation for "${designated}" failed another assertion: ${error.message.split('\n')[0]}`);
  }
});

// How long a match may run. Life is an open-ended sandbox: pausing or stepping skips to a segment's
// end, so a match end counted in ticks would come sooner the more someone steps. It has none; a
// game with a set length (the dungeon, 30 minutes) still ends there.
function checkMatchLength(makeLedger) {
  const life = simulations.find(s => s.id === 'life'), LS = life.segment;
  const dungeon = simulations.find(s => s.id !== 'life' && s.maxSeconds);
  const ledger = makeLedger({ life: ledgerProfile(life), [dungeon.id]: ledgerProfile(dungeon) }, sha);
  const holder = { author: 'ada', client: 't', since: 0, last: null };
  // Each step on a paused board: the step, then the rest of its segment idle. Ten hours of them
  let w = { appName: 'life', epoch: 0, seats: [holder, null, null, null], sim: ledger.open('life') };
  const step = [[1, [7, 0, 0, 0, 0]], [LS - 1, [0, 0, 0, 0, 0]]];
  for (let k = 0; k < 1800; k++) {
    const r = ledger.input(w, { seat: 0, k, runs: step }, 'ada');
    assert.ok(r.ok, `a paused Life stepped ${k + 1} times never ends (${r.code})`);
    w = r.w;
    if (w.sim.tail.length >= 24) w = compact(ledger, w, 'ada');
  }
  assert.equal(ledger.fork(w, w.sim.sealed * LS).ok, true, 'its newest moment can be taken over');
  // The dungeon's match ends after its set length, however it got there
  const DS = dungeon.segment, last = dungeon.hz * dungeon.maxSeconds / DS - 1;
  const d = { appName: dungeon.id, epoch: 0, seats: [holder, null, null, null], sim: { ...ledger.open(dungeon.id), sealed: last, base: last } };
  const idle = [[DS, dungeon.fields.map(() => 0)]];
  assert.equal(ledger.input(d, { seat: 0, k: last, runs: idle }, 'ada').ok, true);
  assert.equal(ledger.input(d, { seat: 0, k: last + 1, runs: idle }, 'ada').code, 'wm:sim_over', 'a match with a set length ends there');
}

test('a paused Life stepped for hours never reaches a match end; a game with a set length still ends there', () => {
  checkMatchLength(simulationLedger);
  // The replicas' runtime has no end for it either
  const profile = simulationProfile(simulations.find(s => s.id === 'life'));
  const engine = { tick() {}, save: () => new Uint8Array(1), restore() {}, stateDigest: () => '0' };
  const rb = createRollback({ profile, engine, tick: 200_000 });
  assert.equal(rb.receive(0, 200_010, [7, 0, 0, 0, 0]), true, 'a replica takes a step ten hours in');
  assert.equal(rb.advance(200_020).tick, 200_020, 'and runs past it');
});

const LENGTH_MUTATIONS = [
  ['if (p.limit !== null && (k + 1) * p.segment > p.limit) return fail(\'wm:sim_over\');', 'if ((k + 1) * p.segment > p.limit) return fail(\'wm:sim_over\');', 'a paused Life stepped 1 times never ends'],
  ['if (p.limit !== null && (k + 1) * p.segment > p.limit) return fail(\'wm:sim_over\');', '', 'a match with a set length ends there'],
];
test('match length rules: every mutation fails its designated assertion', () => {
  const source = simulationLedger.toString();
  for (const [fragment, replacement, designated] of LENGTH_MUTATIONS) {
    assert.equal(source.split(fragment).length - 1, 1, `the fragment for "${designated}" matches exactly once`);
    const mutant = new Function(`return (${source.replace(fragment, replacement)});`)();
    let error = null;
    try { checkMatchLength(mutant); } catch (e) { error = e; }
    assert.ok(error, `the mutation for "${designated}" survived`);
    assert.equal(error.code, 'ERR_ASSERTION', `the mutation for "${designated}" failed another way: ${error.message}`);
    assert.ok(error.message.includes(designated), `the mutation for "${designated}" failed another assertion: ${error.message.split('\n')[0]}`);
  }
});

// Catching up after an idle stretch: a seat's fact for k stands for its idle segments [from, k).
// Game of Life as the catalog has it (lag 1, 20 s segments, 3 idle minutes per 9 segments).
function checkIdleCatchUp(makeLedger) {
  const life = simulations.find(s => s.id === 'life'), LS = life.segment;
  const ledger = makeLedger({ life: ledgerProfile(life) }, sha);
  const holder = author => ({ author, client: 't', since: 0, last: null });
  const idle = [[LS, [0, 0, 0, 0, 0]]], draw = [[9, [0, 0, 0, 0, 0]], [1, [1, 5, 5, 6, 6]], [LS - 10, [0, 0, 0, 0, 0]]];
  const apply = (w, fact, author) => ledger.input(w, fact, author);
  const ok = (w, fact, author) => {
    const r = apply(w, fact, author);
    assert.ok(r.ok, `${author} commits segment ${fact.k}: ${r.code}`);
    return r.w;
  };

  // Alone: Ada draws, leaves the board open and idle for 500 segments (almost three hours), draws again
  let w = { appName: 'life', epoch: 0, seats: [holder('ada'), null, null, null], sim: ledger.open('life') };
  w = ok(w, { seat: 0, k: 0, runs: draw }, 'ada');
  const r = apply(w, { seat: 0, k: 500, from: 1, runs: draw }, 'ada');
  assert.equal(r.ok && r.w.sim.sealed, 501, 'one write catches a lone holder up after any idle stretch');
  w = r.w;
  assert.deepEqual(w.sim.tail.map(([k]) => k), [0, 500], 'idle segments take no room');
  assert.deepEqual([w.sim.open, w.sim.idle], [[], []]);

  // Two at the board, both idle since segment 1: Ada's catch-up fact speaks for her seat only
  w = { appName: 'life', epoch: 0, seats: [holder('ada'), holder('bob'), null, null], sim: ledger.open('life') };
  w = ok(ok(w, { seat: 0, k: 0, runs: draw }, 'ada'), { seat: 1, k: 0, runs: idle }, 'bob');
  w = ok(w, { seat: 0, k: 300, from: 1, runs: draw }, 'ada');
  assert.equal(w.sim.sealed, 2, 'one fact never seals far past what a live holder covered');
  assert.equal(apply(w, { seat: 0, k: 150, runs: draw }, 'ada').code, 'wm:sim_duplicate', 'a seat that declared a segment idle cannot add to it');
  // Bob drew late in the stretch; his one catch-up fact keeps it and seals the stretch
  w = ok(w, { seat: 1, k: 299, from: 2, runs: draw }, 'bob');
  assert.equal(w.sim.sealed, 300, 'the last holder\'s catch-up fact seals the stretch they both covered');
  assert.deepEqual(w.sim.tail.map(([k, perSeat]) => [k, perSeat.map(Boolean)]),
    [[0, [true, true, false, false]], [299, [false, true, false, false]]], 'a live holder\'s inputs in the stretch are kept');

  // However a seat writes ahead, what it leaves open on the log stays bounded
  w = { appName: 'life', epoch: 0, seats: [holder('ada'), holder('bob'), null, null], sim: ledger.open('life') };
  let refused = null;
  for (let i = 0; i < 80 && !refused; i++) {
    const r2 = apply(w, { seat: 0, k: 400 + 3 * i, runs: draw }, 'ada');
    if (r2.ok) w = r2.w; else refused = r2.code;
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

const IDLE_MUTATIONS = [
  ['if (r) { kk = r[2]; continue; }', '', 'one write catches a lone holder up after any idle stretch'],
  ['let sealed = Math.max(sim.sealed, Math.min(k - p.lag + 1, sim.sealed + 1));', 'let sealed = Math.max(sim.sealed, k - p.lag + 1);',
    'one fact never seals far past what a live holder covered'],
  ["if (entry?.[1][seat] || idleAt(seat, k, sim.idle)) return fail('wm:sim_duplicate');", "if (entry?.[1][seat]) return fail('wm:sim_duplicate');",
    'a seat that declared a segment idle cannot add to it'],
  ["if (pending.length + idle.length > OPEN_MAX) return fail('wm:sim_ahead');", '', 'open facts stay bounded'],
];

// A match that never ends piles up no state: the client's compaction and merges (tapeMerge) keep
// the inline tail and the tape records bounded, and the reducer checks every file's text itself,
// and that a merge's CAS node (Chronolog's own hash) links its index file and every tape it merged
function checkMerging(makeLedger) {
  const life = simulations.find(s => s.id === 'life'), LS = life.segment;
  const ledger = makeLedger({ life: ledgerProfile(life) }, sha);
  const holder = { author: 'ada', client: 't', since: 0, last: null };
  const step = [[1, [7, 0, 0, 0, 0]], [LS - 1, [0, 0, 0, 0, 0]]];
  const point = (text, file) => ({ file, size: text.length, digest: sha(text), content: sha(text) });
  // What retains each file, as this test made it: a merged record's node, else its own file
  const nodes = new Map();
  const tag = new TextEncoder().encode('chronolog-sim-tape-links/v1');
  const nodeOf = (text, records) => computeCasHash(tag, [...new Set([sha(text), ...records.map(r => nodes.get(r.file) ?? r.content)])].sort());
  const linked = "a merged tape's node links its index file and every tape it merged";
  let w = { appName: 'life', epoch: 0, seats: [holder, null, null, null], sim: ledger.open('life') };
  // A seat that never compacts is held at TAIL_MAX inline segments
  for (let k = 0; k < 32; k++) w = ledger.input(w, { seat: 0, k, runs: step }, 'ada').w;
  assert.equal(ledger.input(w, { seat: 0, k: 32, runs: step }, 'ada').code, 'wm:sim_full', 'inline segments stay bounded until a seat compacts');
  assert.equal(ledger.tape(w, { from: 0, to: 0, point: point(ledger.tapeText(0, 0, []), 'empty') }, 'ada').code, 'wm:sim_stale');
  // A day of stepping (two steps a minute), compacted and merged as the client does
  let most = 0, merges = 0;
  for (let k = 32; k < 4400; k++) {
    if (w.sim.tail.length >= 24) {
      const inside = w.sim.tail.slice(0, 24), to = w.sim.tail.length > 24 ? w.sim.tail[24][0] : w.sim.sealed;
      const r = ledger.tape(w, { from: w.sim.base, to, point: { ...point(ledger.tapeText(w.sim.base, to, inside), 'tape-' + k), node: 'f'.repeat(64) } }, 'ada');
      assert.ok(r.ok, r.code);
      assert.equal(r.w.sim.tape.at(-1).node, undefined, 'a compacted tape names no node, whatever its writer says');
      w = r.w;
    }
    const plan = tapeMerge(w.sim.tape);
    if (plan) {
      const text = ledger.indexText(plan.from, plan.to, plan.records), node = nodeOf(text, plan.records);
      if (!merges) {
        assert.equal(ledger.merge(w, { from: plan.from, to: plan.to, point: { ...point(text, 'x'), digest: sha(text + ' '), node } }, 'ada').code,
          'wm:sim_tape_mismatch', 'a merge whose index differs from the records is refused');
        assert.equal(ledger.merge(w, { from: plan.from + 1, to: plan.to, point: { ...point(text, 'x'), node } }, 'ada').code, 'wm:sim_stale');
      }
      if (merges < 3) {
        // A node that leaves out what it merged (an index file alone, say) would let a sweep take them
        for (const bad of [computeCasHash(tag, [sha(text)]), nodeOf(text, plan.records.slice(1)), undefined]) {
          assert.equal(ledger.merge(w, { from: plan.from, to: plan.to, point: { ...point(text, 'x'), ...(bad && { node: bad }) } }, 'ada').code,
            'wm:sim_tape_mismatch', linked);
        }
      }
      const r = ledger.merge(w, { from: plan.from, to: plan.to, point: { ...point(text, 'tapes-' + k), node } }, 'ada');
      assert.ok(r.ok, `${linked} (${r.code})`);
      assert.equal(r.w.sim.tape.find(t => t.file === 'tapes-' + k)?.node, node, linked);
      nodes.set('tapes-' + k, node);
      w = r.w;
      merges++;
    }
    const r = ledger.input(w, { seat: 0, k, runs: step }, 'ada');
    assert.ok(r.ok, `input is never refused however long the match runs (segment ${k}: ${r.code})`);
    w = r.w;
    most = Math.max(most, w.sim.tape.length);
  }
  assert.ok(most <= 24, `tape records stay bounded (${most})`);
  assert.ok(w.sim.tape.some(r => r.level >= 2), 'a merge of merged records sits a level above them');
  // A merge holds MERGE_MAX records at most, and nests LEVEL_MAX deep at most
  const rec = (i, level) => ({ from: i, to: i + 1, file: 'f' + i, size: 1, digest: 'a'.repeat(64), ...(level && { level }) });
  const many = { ...w, sim: { ...w.sim, tape: Array.from({ length: 33 }, (_, i) => rec(i)) } };
  const all = ledger.indexText(0, 33, many.sim.tape);
  assert.equal(ledger.merge(many, { from: 0, to: 33, point: point(all, 'all') }, 'ada').code, 'wm:sim_stale', 'a merge holds MERGE_MAX records at most');
  const deep = { ...w, sim: { ...w.sim, tape: [rec(0, 16), rec(1, 16)] } };
  const two = ledger.indexText(0, 2, deep.sim.tape);
  assert.equal(ledger.merge(deep, { from: 0, to: 2, point: point(two, 'two') }, 'ada').code, 'wm:sim_invalid', 'merges nest LEVEL_MAX deep at most');
  return w;
}

test('a match that runs for a day keeps bounded state and never refuses input: tapes merge into index files', () => {
  const w = checkMerging(simulationLedger);
  // The records still cover the day in order; a take-over at its end starts from them, merged ones whole
  const lifeLedger = simulationLedger({ life: ledgerProfile(simulations.find(s => s.id === 'life')) }, sha);
  const LS = simulations.find(s => s.id === 'life').segment;
  const { origin } = lifeLedger.fork(w, w.sim.sealed * LS);
  let at = 0;
  for (const part of origin.parts) { assert.equal(part.from, at); at = part.to; }
  assert.equal(at, w.sim.sealed);
  assert.ok(origin.parts.some(part => part.level >= 2));
});

const MERGE_MUTATIONS = [
  ["node = indexNode(point.content, records);\n    if (point.digest !== sha256(text) || point.size !== text.length) return fail('wm:sim_tape_mismatch');",
    'node = indexNode(point.content, records);', 'a merge whose index differs from the records is refused'],
  ['if (i < 0 || j <= i || j - i + 1 > MERGE_MAX || !validPoint(point))', 'if (i < 0 || j <= i || !validPoint(point))', 'a merge holds MERGE_MAX records at most'],
  ['const level = 1 + Math.max(...records.map(r => r.level ?? 0));', 'const level = 1;', 'a merge of merged records sits a level above them'],
  ["if (level > LEVEL_MAX) return fail('wm:sim_invalid');", '', 'merges nest LEVEL_MAX deep at most'],
  ["if (sim.tail.length >= TAIL_MAX) return fail('wm:sim_full');", '', 'inline segments stay bounded until a seat compacts'],
  ["    if (!node || point.node !== casHash(node.bytes, node.links)) return fail('wm:sim_tape_mismatch');\n", '', "a merged tape's node links its index file"],
  ['const links = [contentRoot(content), ...records.map(r => r.node ?? contentRoot(r.content))];', 'const links = [contentRoot(content)];',
    "a merged tape's node links its index file"],
  ['records.map(r => r.node ?? contentRoot(r.content))', 'records.map(r => contentRoot(r.content))', "a merged tape's node links its index file"],
  ['level, node: point.node });', 'level });', "a merged tape's node links its index file"],
];

test('idle catch-up and merge rules: every mutation fails its designated assertion', () => {
  const source = simulationLedger.toString();
  for (const [check, list] of /** @type {[(ledger: any) => void, string[][]][]} */ ([[checkIdleCatchUp, IDLE_MUTATIONS], [checkMerging, MERGE_MUTATIONS]])) {
    for (const [fragment, replacement, designated] of list) {
      assert.equal(source.split(fragment).length - 1, 1, `the fragment for "${designated}" matches exactly once`);
      const mutant = new Function(`return (${source.replace(fragment, replacement)});`)();
      let error = null;
      try { check(mutant); } catch (e) { error = e; }
      assert.ok(error, `the mutation for "${designated}" survived`);
      assert.equal(error.code, 'ERR_ASSERTION', `the mutation for "${designated}" failed another way: ${error.message}`);
      assert.ok(error.message.includes(designated), `the mutation for "${designated}" failed another assertion: ${error.message.split('\n')[0]}`);
    }
  }
});

test('tape compaction must match the reducer\'s own digest; snapshots and marks flag a split', () => {
  let w = { appName: 'test', epoch: 0, sim: ledger.open('test'), seats: [{ author: 'a', client: 't', since: 0, last: null }, null, null] };
  for (let k = 0; k < 12; k++) w = ledger.input(w, { seat: 0, k, runs: [[S, [k % 3, 0]]] }, 'a').w;
  assert.equal(w.sim.sealed, 12, 'a lone holder\'s facts seal their segments at once');
  const text = ledger.tapeText(0, 8, w.sim.tail.slice(0, 8));
  const point = { file: 'tape-1', size: text.length, digest: sha(text) };
  assert.equal(ledger.tape(w, { from: 0, to: 8, point: { ...point, digest: sha(text + ' ') } }, 'a').code, 'wm:sim_tape_mismatch');
  assert.equal(ledger.tape(w, { from: 1, to: 8, point }, 'a').code, 'wm:sim_stale');
  assert.equal(ledger.tape(w, { from: 0, to: 8, point }, 'b').code, 'wm:sim_not_seated');
  w = ledger.tape(w, { from: 0, to: 8, point: { ...point, level: 3 } }, 'a').w;
  assert.deepEqual([w.sim.base, w.sim.tail.length, w.sim.tape.length], [8, 4, 1]);
  assert.equal(w.sim.tape[0].level, undefined, 'a compacted tape is level 0, whatever its writer says');
  const snap = { file: 'snap-1', size: 10, length: 20, digest: 'a'.repeat(64), gzip: true };
  assert.equal(ledger.snapshot(w, { tick: 5, state: 'ab', point: snap }, 'a').code, 'wm:sim_invalid');
  assert.equal(ledger.snapshot(w, { tick: 13 * S, state: 'ab', point: snap }, 'a').code, 'wm:sim_invalid', 'not yet sealed');
  w = ledger.snapshot(w, { tick: 4 * S, state: 'ab', point: snap }, 'a', 1, 'sim.snap.snap-1').w;
  assert.deepEqual(w.sim.snaps.at(-1), { tick: 4 * S, state: 'ab', file: 'snap-1', size: 10, length: 20,
    digest: 'a'.repeat(64), gzip: true, time: 1, write: 'sim.snap.snap-1' }, 'a snapshot names the write that made it');
  assert.equal(ledger.snapshot(w, { tick: 3 * S, state: 'ab', point: snap }, 'a').code, 'wm:sim_stale');
  w = ledger.input(w, { seat: 0, k: 12, runs: [[S, [0, 0]]], mark: [4 * S, 'cd'] }, 'a').w;
  assert.equal(w.sim.split, 4 * S, 'a replica attested a different state at the snapshot tick');
});

test('a stale seat is free to take; a live one is not', () => {
  let w = { appName: 'test', epoch: 0, sim: ledger.open('test'), seats: [null, null, null] };
  const claim = (slot, author) => {
    const r = ledger.seat(w, { slot, join: true, client: 'tab', epoch: w.epoch }, author, false);
    if (r.ok) w = r.w;
    return r.ok ? 'ok' : r.code;
  };
  assert.equal(claim(0, 'a'), 'ok');
  assert.equal(claim(1, 'b'), 'ok');
  assert.equal(claim(0, 'c'), 'wm:seat_taken');
  assert.equal(ledger.seat(w, { slot: 0, join: true, client: 'tab', epoch: w.epoch - 1 }, 'c').code, 'wm:seat_taken', 'a join is decided on the seats as they are, whatever epoch it saw');
  for (let k = 0; k < 20; k++) w = ledger.input(w, { seat: 1, k, runs: [[S, [0, 0]]] }, 'b').w;
  assert.equal(claim(0, 'c'), 'ok', 'seat 0 committed nothing for more than 15 sealed segments');
  assert.equal(claim(1, 'd'), 'wm:seat_taken');
});

test('a seat holder marks itself ready; nobody else can, and a spectator never writes a seat\'s inputs', () => {
  let w = { appName: 'test', epoch: 0, sim: ledger.open('test'), seats: [null, null, null] };
  w = ledger.seat(w, { slot: 0, join: true, client: 'tab', epoch: 0 }, 'a', false).w;
  w = ledger.seat(w, { slot: 1, join: true, client: 'tab', epoch: 1 }, 'b', false).w;
  assert.deepEqual(w.seats, [{ author: 'a', client: 'tab', since: 0, last: null, ready: false },
    { author: 'b', client: 'tab', since: 0, last: null, ready: false }, null]);
  assert.equal(w.epoch, 2);
  // Ready changes no claim: no epoch needed, none bumped, and only the holder's own flag
  const ready = ledger.seat(w, { slot: 0, ready: true }, 'a', false);
  assert.ok(ready.ok);
  assert.deepEqual([ready.w.seats[0].ready, ready.w.seats[1].ready, ready.w.epoch], [true, false, 2]);
  assert.equal(ledger.seat(w, { slot: 0, ready: true }, 'b', false).code, 'wm:seat_owner', 'only the holder readies its seat');
  assert.equal(ledger.seat(w, { slot: 0, ready: true }, 'b', true).code, 'wm:seat_owner', 'even the owner cannot ready a seat for someone');
  assert.equal(ledger.seat(w, { slot: 2, ready: true }, 'c', false).code, 'wm:seat_owner');
  assert.equal(ledger.seat(w, { slot: 3, ready: true }, 'a', false).code, 'wm:invalid_seat');
  assert.equal(ledger.seat(w, { slot: 0, ready: 'yes' }, 'a', false).code, 'wm:invalid_seat');
  w = ready.w;
  // Taking a seat again (another tab of the same device) starts it not ready
  w = ledger.seat(w, { slot: 0, join: true, client: 'other', epoch: 2 }, 'a', false).w;
  assert.deepEqual([w.seats[0].client, w.seats[0].ready, w.epoch], ['other', false, 3]);
  // A spectator ('s', holding no seat) and a player writing for another seat are both refused,
  // and the refused facts leave the fold untouched
  const runs = [[S, [1, 0]]];
  for (const [seat, author] of [[0, 's'], [1, 's'], [2, 's'], [1, 'a'], [0, 'b']])
    assert.equal(ledger.input(w, { seat, k: 0, runs }, author).code, 'wm:sim_not_seated', `seat ${seat} by ${author}`);
  assert.equal(ledger.tape(w, { from: 0, to: 1, point: { file: 'f', digest: 'a'.repeat(64), size: 1 } }, 's').code, 'wm:sim_not_seated');
  assert.deepEqual(w.sim.open, []);
  const own = ledger.input(w, { seat: 1, k: 0, runs }, 'b');
  assert.ok(own.ok);
  assert.deepEqual(own.w.sim.open, [[0, [null, runs, null]]]);
});

test('the snapshot ring restores the newest snapshot before a correction; corrections behind the seal are lost', () => {
  const engine = tinyEngine(spec.seats);
  const rb = createRollback({ profile, engine });
  const restores = [];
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
  let w = { appName: 'test', epoch: 0, seats: [null, null, null], sim: run.sim };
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
  w = ledger.snapshot(w, { tick: at, state: snapshot.digest, point: { file: 'snap', size: 1, length: 1,
    digest: 'b'.repeat(64), gzip: true } }, 'x').code === 'wm:sim_not_seated' ? w : assert.fail('unseated snapshot');
  w = { ...w, seats: [{ author: 'x', client: 't', since: 0, last: null }, null, null] };
  w = ledger.snapshot(w, { tick: at, state: snapshot.digest, point: { file: 'snap', size: 1, length: 1,
    digest: 'b'.repeat(64), gzip: true } }, 'x', 1).w;
  const forkTick = sealedTick - S;
  assert.equal(ledger.fork(w, forkTick + 1).code, 'wm:sim_unsealed');
  assert.equal(ledger.fork(w, sealedTick + S).code, 'wm:sim_unsealed');
  const { origin } = ledger.fork(w, forkTick);
  assert.equal(origin.snap.tick, at);
  assert.deepEqual(origin.parts.flatMap(p => p.segs ? [[p.from, p.to]] : []), [[at / S, forkTick / S]]);
  const child = { appName: 'test', epoch: 0, seats: [null, null, null], sim: ledger.open('test', origin) };
  assert.deepEqual([child.sim.start, child.sim.sealed, child.sim.base], [forkTick / S, forkTick / S, forkTick / S]);
  // The fork's replica: the origin snapshot plus the origin's inline segments reach the fork tick
  const forked = createRollback({ profile, engine: tinyEngine(spec.seats), tick: at, state: snapshot.bytes });
  forked.durable({ sealed: forkTick, segments: origin.parts.flatMap(p => p.segs) });
  forked.advance(forkTick);
  assert.equal(forked.digest(), reference(run.sim, forkTick));
  // Play on in the fork: the original's history does not change
  let c = { ...child, seats: [{ author: 'y', client: 't', since: forkTick / S, last: null }, null, null] };
  const before = structuredClone(w.sim);
  for (let k = forkTick / S; k < forkTick / S + 3; k++) c = ledger.input(c, { seat: 0, k, runs: [[S, [-3, 1]]] }, 'y').w;
  assert.equal(ledger.input(c, { seat: 0, k: forkTick / S - 1, runs: [[S, [0, 0]]] }, 'y').code, 'wm:sim_sealed');
  forked.durable({ sealed: c.sim.sealed * S, segments: foldSegments(c.sim) });
  forked.advance(c.sim.sealed * S);
  assert.notEqual(forked.digest(), reference(run.sim, c.sim.sealed * S));
  assert.deepEqual(w.sim, before);
});

test('measurements: rollback depth against latency and re-simulation cost', () => {
  const rows = [];
  for (const latency of [20, 60, 120, 250]) {
    const run = runMatch({ inputSeed: 7, netSeed: latency, logSeed: 8, latency, jitter: Math.ceil(latency / 2), seconds: 10 });
    const depths = run.peers.flatMap(p => p.depths);
    const resimulated = run.peers.reduce((n, p) => n + p.resimulated, 0);
    const played = run.peers.reduce((n, p) => n + p.ticks, 0);
    rows.push({ latency, rollbacks: depths.length, p50: percentile(depths, 0.5), p90: percentile(depths, 0.9),
      p99: percentile(depths, 0.99), max: Math.max(0, ...depths), resimPerTick: +(resimulated / played).toFixed(2) });
    const sealedTick = run.sim.sealed * S;
    for (const peer of run.peers) assert.equal(new Map(peer.rb.finals()).get(sealedTick), reference(run.sim, sealedTick));
  }
  console.log('rollback depth (ticks at 30 Hz, delay 2) by one-way latency:');
  for (const row of rows) console.log('  ' + JSON.stringify(row));
  assert.ok(rows[0].p90 <= rows.at(-1).p90, 'deeper rollbacks with more latency');
});
