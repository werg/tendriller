// SPDX-License-Identifier: MIT
// Leaderless real-time simulation as a CRDT over Chronolog facts.
//
// A match is a deterministic engine plus a set of input facts (seat, tick, input). The state at
// tick t is a pure function of the starting state and the facts for the ticks before t, so every
// replica that holds the same facts computes the same state, whatever order they arrived in.
//
// - Live: each seat publishes its own inputs, `delay` ticks ahead, as small signed frames in the
//   window's group (`createLiveLink`). A replica that lacks a remote input predicts it, keeps a
//   ring of engine snapshots, and when the real input for an earlier tick arrives it restores the
//   snapshot at or before that tick and re-simulates with rendering off (`createRollback`).
// - Durable: each seat also commits its inputs, one segment of `segment` ticks at a time, as an
//   ordinary operation on the shared log. The reducer (`simulationLedger`) folds them with the
//   freeze rule below; late joiners, rewind, forks and verification read the same facts.
//
// A seat's fact for segment k carries its inputs for k and may stand for the seat's idle segments
// before it, [from, k): the seat says it had no input there. A seat idle for any stretch catches up
// with one fact, not one per segment. A seat covers a segment it committed or declared idle; it
// commits or declares each segment once (`wm:sim_duplicate`).
//
// Freeze rule. Segment k (ticks [k*segment, (k+1)*segment)) is open until either
// - every seat's holder covers it (a holder idle for IDLE sealed segments, who may be gone, is
//   not waited for): nobody seated can add to it. One fact may seal any stretch this way, since
//   each holder vouched for every segment in it;
// - or the log folds an accepted fact for segment k + lag or later, from any seat, so a silent
//   holder holds nobody up for longer than `lag` segments. This rule seals at most one more segment
//   per fact: one seat's fact never seals far past what the other holders covered.
// Sealing is a prefix: the first open segment seals, then the next. A fact for a sealed segment
// is refused (`wm:sim_sealed`); more than OPEN_MAX open facts and idle stretches are refused
// (`wm:sim_ahead`). Inside a sealed segment a seat that committed nothing contributes the neutral
// input; the sealed tail keeps only segments with some seat's inputs. The decision depends only on
// the order of facts on the log, the seats on it and the tick numbers in the facts, never on a wall
// clock, so every replica accepts and refuses exactly the same facts. Live frames are predictions;
// the sealed fold is what every replica converges to.
//
// A seat may commit its current segment early, the rest of it neutral, and move its clock to the
// segment's end: pausing or stepping a paused board does (simulation-view.mjs). The others' clocks
// follow it there (live frames, or the log's newest segment) and commit theirs, so the paused
// moment is sealed as soon as the last holder's fact folds: rewind, take over and verify reach it
// at once, with nobody's inputs dropped.
//
// A profile's `maxSeconds` ends a match after that much match time (`wm:sim_over`); without it the
// match is open-ended (a sandbox, where pausing and stepping skip ticks). The window's state stays
// bounded either way, log-structured: up to TAIL_MAX sealed segments with inputs inline; a seat
// compacts them into a content-addressed tape file (`tape`, level 0); when tape records pile up a
// seat merges up to MERGE_MAX consecutive ones into an index file listing them (`merge`, one level
// up). The reducer checks each file's digest against text it builds itself (the inline segments,
// or the records being merged), and readers check every file they fetch against its record's
// digest, so a merged history reads back exactly as sealed. A merged record also names a CAS node
// (`node`) linking its index file and the files it merged (their nodes, for merged ones): its write
// declares that node, so the log holds it, and whatever retains the newest index retains the whole
// history below it in Chronolog's mark-and-sweep over explicit links, the merged-away records gone
// from the window and their facts pruned or not. The reducer checks that hash too.

const SNAPSHOT_RING = 512;

/** One input field: its name, least and most (zero is neutral) and `boolean` for a button. @typedef {readonly [name: string, min: number, max: number, type?: 'boolean']} SimField */
/** A seat's input for one tick, one integer per field. @typedef {readonly number[]} SimVector */
/** `count` ticks of one input. @typedef {[count: number, vector: SimVector]} SimRun */
/**
 * A catalog entry's simulation block.
 * @typedef {{ hz: number, seats: number, fields: readonly (readonly (string | number | undefined)[])[], maxSeconds?: number, delay?: number, lag?: number, every?: number, segment?: number, window?: number, predict?: string, ringMiB?: number }} SimulationSpec
 */
/** @typedef {Readonly<{ hz: number, seats: number, maxSeconds: number | undefined, limit: number, delay: number, segment: number, lag: number, every: number, window: number, predict: 'repeat' | 'neutral', ringBytes: number, fields: readonly SimField[], neutral: SimVector }>} SimulationProfile */
/** @typedef {{ seats: number, segment: number, lag: number, limit: number | null, bounds: [min: number, max: number][] }} LedgerProfile */
/** The named inputs of each seat for one tick. @typedef {Record<string, number | boolean>[]} SimInputs */
/**
 * A deterministic engine, driven synchronously.
 * @typedef {object} SimEngine
 * @property {(frame: { inputs: SimInputs, render: boolean }) => unknown} tick
 * @property {() => Uint8Array} save
 * @property {(state: Uint8Array) => unknown} restore
 * @property {() => string} stateDigest
 */
/** A live frame: the sender's inputs from tick `f` (`r`), its tick `n`, and per seat the newest tick up to which it holds all (`a`). @typedef {{ v: 1, s: number, n: number, f: number, r: SimRun[], a: number[] }} LivePacket */
/** @typedef {[seat: number, tick: number, vector: SimVector]} SimFact */

/** Segment `k` of the log's fold: each seat's runs, or null. @typedef {[k: number, perSeat: (SimRun[] | null)[]]} SimSegment */
/** What names a tape's content: a public blob's hash, or private content's manifest. @typedef {string | { profile?: string, id?: string, hash?: string }} ContentRef */
/** A file the ledger records. @typedef {{ file: string, size: number, digest: string, content?: ContentRef }} SimPoint */
/** @typedef {SimPoint & { from: number, to: number, level?: number, node?: string }} TapeRecord */
/** A stretch of a fork's history: a tape file, or segments inline. @typedef {{ from: number, to: number, segs?: SimSegment[], file?: string, size?: number, digest?: string, content?: ContentRef, level?: number, node?: string }} SimPart */
/** @typedef {SimPoint & { tick: number, state: string, length: number, gzip: boolean, time?: number, write?: string }} SimSnapshot */
/** @typedef {{ snap: SimSnapshot | null, parts: SimPart[], from: number, to: number, recorded?: boolean }} SimOrigin */
/** @typedef {[tick: number, digest: string, seat: number]} SimMark */
/**
 * A match as the log folds it.
 * @typedef {object} SimState
 * @property {number} start
 * @property {number} sealed
 * @property {number} base
 * @property {SimSegment[]} open
 * @property {[seat: number, from: number, to: number][]} idle
 * @property {SimSegment[]} tail
 * @property {TapeRecord[]} tape
 * @property {SimSnapshot[]} snaps
 * @property {SimMark[]} marks
 * @property {number | null} split
 * @property {SimOrigin | null} origin
 */
/** @typedef {{ author: string, client: string, since?: number, last?: number | null, ready?: boolean }} SimHolder */
/** The window manager's window, as far as the ledger reads it. @typedef {{ appName: string, seats?: (SimHolder | null)[], epoch: number, sim?: SimState | null }} SimWindow */
/** @typedef {{ ok: false, code: string }} LedgerRefusal */
/** The window after a fact, or why it was refused. @typedef {LedgerRefusal | { ok: true, w: SimWindow }} LedgerFold */

/**
 * Validate a catalog entry and derive the runtime profile shared by every replica.
 * @param {SimulationSpec | null | undefined} spec checked here
 * @returns {SimulationProfile}
 */
export function simulationProfile(spec) {
  const { hz, seats, maxSeconds, fields } = spec ?? /** @type {SimulationSpec} refused below */ ({});
  const delay = spec?.delay ?? 2, lag = spec?.lag ?? 2, every = spec?.every ?? 1;
  const segment = spec?.segment ?? hz * 2, window = spec?.window ?? segment;
  const predict = spec?.predict ?? 'repeat', ringMiB = spec?.ringMiB ?? 96;
  const int = Number.isSafeInteger;
  if (!int(hz) || hz < 1 || hz > 120 || !int(seats) || seats < 1 || seats > 16 ||
      (maxSeconds !== undefined && (!int(maxSeconds) || maxSeconds < 1)) ||
      !int(delay) || delay < 0 || delay > hz || !int(segment) || segment < 1 || segment > 1024 ||
      !int(lag) || lag < 1 || lag > 8 || !int(every) || every < 1 || segment % every !== 0 ||
      !int(window) || window < 1 || !['repeat', 'neutral'].includes(predict) || !int(ringMiB) || ringMiB < 1 ||
      !Array.isArray(fields) || !fields.length || fields.length > 16)
    throw Error('Invalid simulation profile.');
  const names = new Set();
  for (const field of /** @type {readonly SimField[]} checked one by one */ (/** @type {unknown} */ (fields))) {
    if (!Array.isArray(field) || typeof field[0] !== 'string' || !field[0] || names.has(field[0]) ||
        !int(field[1]) || !int(field[2]) || field[1] > 0 || field[2] < 0 || field[1] === field[2] ||
        (field[3] !== undefined && (field[3] !== 'boolean' || field[1] !== 0 || field[2] !== 1)))
      throw Error('Invalid simulation input fields.');
    names.add(field[0]);
  }
  const neutral = Object.freeze(fields.map(() => 0));
  return Object.freeze({
    hz, seats, maxSeconds, limit: maxSeconds === undefined ? Infinity : hz * maxSeconds, delay, segment, lag, every, window, predict: /** @type {'repeat' | 'neutral'} checked above */ (predict), ringBytes: ringMiB << 20,
    fields: Object.freeze(fields.map(f => /** @type {SimField} a copy of a checked field */ (/** @type {unknown} */ (Object.freeze([...f]))))), neutral,
  });
}

/**
 * What the log's reducer needs of a profile: no names, only shapes and bounds.
 * @param {SimulationSpec | null | undefined} spec
 * @returns {LedgerProfile}
 */
export function ledgerProfile(spec) {
  const p = simulationProfile(spec);
  return { seats: p.seats, segment: p.segment, lag: p.lag, limit: Number.isFinite(p.limit) ? p.limit : null,
    bounds: p.fields.map(f => /** @type {[number, number]} */ ([f[1], f[2]])) };
}

/**
 * @param {Pick<SimulationProfile, 'fields'>} profile
 * @param {unknown} vector
 * @returns {vector is SimVector}
 */
export function acceptsInput(profile, vector) {
  return Array.isArray(vector) && vector.length === profile.fields.length &&
    vector.every((x, i) => Number.isSafeInteger(x) && x >= profile.fields[i][1] && x <= profile.fields[i][2]);
}

const same = (/** @type {SimVector} */ a, /** @type {SimVector} */ b) => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * Run-length encode consecutive input vectors: [[count, vector], ...].
 * @param {Iterable<SimVector>} vectors
 */
export function encodeRuns(vectors) {
  const runs = /** @type {SimRun[]} */ ([]);
  for (const vector of vectors) {
    const last = runs.at(-1);
    if (last && same(last[1], vector)) last[0]++;
    else runs.push([1, [...vector]]);
  }
  return runs;
}

/**
 * Expand runs into vectors; throws on anything a profile would not accept.
 * @param {Pick<SimulationProfile, 'fields'>} profile
 * @param {unknown} runs
 * @param {number} [expected] how many ticks they must cover
 */
export function decodeRuns(profile, runs, expected) {
  if (!Array.isArray(runs) || runs.length > 1024) throw Error('Invalid input runs.');
  const out = /** @type {SimVector[]} */ ([]);
  for (const run of runs) {
    if (!Array.isArray(run) || run.length !== 2 || !Number.isSafeInteger(run[0]) || run[0] < 1 ||
        out.length + run[0] > (expected ?? 4096) || !acceptsInput(profile, run[1]))
      throw Error('Invalid input runs.');
    const vector = Object.freeze([...run[1]]);
    for (let i = 0; i < run[0]; i++) out.push(vector);
  }
  if (expected !== undefined && out.length !== expected) throw Error('Invalid input runs.');
  return out;
}

/**
 * Named engine inputs for one tick.
 * @param {Pick<SimulationProfile, 'fields'>} profile
 * @param {readonly SimVector[]} vectors
 * @returns {SimInputs}
 */
export function namedInputs(profile, vectors) {
  return vectors.map(vector => Object.fromEntries(profile.fields.map(([name, , , type], i) =>
    /** @type {[string, number | boolean]} */ ([name, type === 'boolean' ? vector[i] === 1 : vector[i]]))));
}

/**
 * The rollback core. `engine` is synchronous: tick({ inputs, render }), save(), restore(bytes),
 * stateDigest(). The engine state is at `tick` (ticks before it are applied). Live facts and the
 * durable fold go in; `advance(target)` resolves every correction first, then simulates forward.
 *
 * @param {{ profile: SimulationProfile, engine: SimEngine, tick?: number, state?: Uint8Array | null, finalsLimit?: number }} options
 */
export function createRollback({ profile, engine, tick = 0, state = null, finalsLimit = 64 }) {
  const { seats, segment, every, window, neutral } = profile;
  if (!Number.isSafeInteger(tick) || tick < 0) throw Error('Invalid start tick.');
  if (state) engine.restore(state);
  const origin = tick;
  let now = tick, sealedTick = tick, pending = Infinity, lost = false;
  const live = Array.from({ length: seats }, () => /** @type {Map<number, SimVector>} */ (new Map()));
  const durable = Array.from({ length: seats }, () => /** @type {Map<number, SimVector>} */ (new Map()));
  const used = /** @type {Map<number, SimVector[]>} */ (new Map());     // tick -> input vectors the engine applied
  const ring = /** @type {Map<number, { bytes: Uint8Array, digest?: string }>} */ (new Map());     // tick -> state at that tick
  const finals = /** @type {Map<number, string>} */ (new Map());   // segment boundary <= sealed tick -> final state digest
  const vacant = /** @type {Set<number>} */ (new Set());   // seats without a holder: neutral, never predicted
  const folded = /** @type {Map<number, string>} */ (new Map());   // segment -> its durable facts as last folded
  let keepFrom = origin;
  ring.set(now, { bytes: engine.save(), digest: engine.stateDigest() });

  function fact(/** @type {number} */ s, /** @type {number} */ t) {
    const d = durable[s].get(t);
    if (d) return d;
    if (t < sealedTick) return neutral;
    return live[s].get(t);
  }
  function inputAt(/** @type {number} */ s, /** @type {number} */ t) {
    const known = fact(s, t);
    if (known) return known;
    if (profile.predict !== 'repeat' || vacant.has(s)) return neutral;
    for (let u = t - 1, stop = Math.max(origin, t - window); u >= stop; u--) {
      const v = fact(s, u);
      if (v) return v;
    }
    return neutral;
  }
  const inputs = (/** @type {number} */ t) => Array.from({ length: seats }, (_, s) => inputAt(s, t));
  const touch = (/** @type {number} */ t) => { if (t < pending) pending = t; };

  function step(/** @type {boolean} */ render) {
    const vectors = inputs(now);
    used.set(now, vectors);
    engine.tick({ inputs: namedInputs(profile, vectors), render });
    now++;
    const boundary = now % segment === 0;
    if (boundary || now % every === 0) {
      const entry = /** @type {{ bytes: Uint8Array, digest?: string }} */ ({ bytes: engine.save() });
      if (boundary) entry.digest = engine.stateDigest();
      ring.set(now, entry);
      if (boundary && now <= sealedTick) finals.set(now, /** @type {string} a boundary's entry has one */ (entry.digest));
    }
    // A long run (joining, verifying) keeps only what a correction could still need
    if (boundary && now <= sealedTick) prune();
  }

  function prune() {
    // Keep the newest boundary at or before the sealed tick: nothing before it can change
    const limit = Math.min(sealedTick, now);
    let floor = origin;
    for (const t of ring.keys()) if (t <= limit && t > floor && (t % segment === 0)) floor = t;
    keepFrom = floor;
    for (const t of ring.keys()) if (t < floor) ring.delete(t);
    for (const t of used.keys()) if (t < floor) used.delete(t);
    const drop = floor - window;
    for (const maps of [live, durable]) for (const map of maps) for (const t of map.keys()) if (t < drop) map.delete(t);
    // Over budget (a whole-heap engine save is megabytes): thin the older half, keeping the floor
    // and the newest snapshots; a correction there re-simulates a little more
    let bytes = 0;
    for (const entry of ring.values()) bytes += entry.bytes.length;
    for (let pass = 0; pass < 8 && (ring.size > SNAPSHOT_RING || bytes > profile.ringBytes); pass++) {
      const ticks = [...ring.keys()].sort((a, b) => a - b);
      const kept = ring.size;
      for (let i = 1; i < ticks.length / 2; i += 2) {
        if (pass < 2 && ticks[i] % segment === 0) continue;
        bytes -= /** @type {{ bytes: Uint8Array }} a key of the ring */ (ring.get(ticks[i])).bytes.length;
        ring.delete(ticks[i]);
      }
      if (ring.size === kept) break;
    }
    for (const t of finals.keys()) if (finals.size > finalsLimit) finals.delete(t);
  }

  return {
    get tick() { return now; },
    get sealed() { return sealedTick; },
    get origin() { return origin; },
    get lost() { return lost; },
    inputs,
    /** The seats without a holder (predicted neutral). */
    setVacant(/** @type {Iterable<number>} */ list) {
      const next = new Set(list);
      for (const s of new Set([...vacant, ...next])) if (vacant.has(s) !== next.has(s)) touch(sealedTick);
      vacant.clear();
      for (const s of next) vacant.add(s);
    },
    /** A live fact: the first value for (seat, tick) wins; sealed ticks only take the durable fold. */
    receive(/** @type {number} */ seat, /** @type {number} */ t, /** @type {unknown} */ vector) {
      if (!Number.isSafeInteger(seat) || seat < 0 || seat >= seats || !Number.isSafeInteger(t) ||
          t < Math.max(sealedTick, origin) || t >= profile.limit || live[seat].has(t) || !acceptsInput(profile, vector)) return false;
      live[seat].set(t, Object.freeze([...vector]));
      touch(t);
      return true;
    },
    /**
     * The durable fold: `segments` are [k, [runs | null per seat]] read from the log, replacing
     * what was known for those segments; ticks before `sealed` are final.
     */
    durable(/** @type {{ sealed?: number, segments?: readonly (readonly [number, readonly unknown[]])[] }} */ { sealed = sealedTick, segments = [] }) {
      if (sealed < sealedTick) return; // an older view of the log
      for (const [k, perSeat] of segments) {
        const from = k * segment;
        if (from + segment <= origin) continue;
        const text = JSON.stringify(perSeat);
        if (folded.get(k) === text) continue;
        // A segment the seal has passed changed: only a reordered log does that
        if (from + segment <= keepFrom) {
          if (folded.has(k)) lost = true;
          continue;
        }
        folded.set(k, text);
        if (folded.size > 256) folded.delete(/** @type {number} over 256, so it has a first */ (folded.keys().next().value));
        for (let s = 0; s < seats; s++) {
          const runs = perSeat?.[s];
          const vectors = runs ? decodeRuns(profile, runs, segment) : null;
          for (let i = 0; i < segment; i++) {
            const t = from + i;
            if (t < origin) continue;
            const prior = durable[s].get(t), next = vectors?.[i];
            if (prior === next || (prior && next && same(prior, next))) continue;
            if (next) durable[s].set(t, next); else durable[s].delete(t);
            if (t < keepFrom) lost = true;
            touch(t);
          }
        }
      }
      if (sealed > sealedTick) {
        touch(sealedTick);
        sealedTick = sealed;
      }
    },
    /** Resolve corrections, then simulate to `target`, rendering only the last tick. */
    advance(/** @type {number} */ target, { render = true } = {}) {
      let rolledBack = 0, resimulated = 0, rendered = false;
      if (lost) return { tick: now, rolledBack, resimulated, rendered, lost };
      if (pending < now) {
        let dirty = now;
        for (let t = Math.max(pending, keepFrom); t < now; t++) {
          const was = used.get(t);
          if (!was || !was.every((v, s) => same(v, inputAt(s, t)))) { dirty = t; break; }
        }
        if (dirty < now) {
          let restore = -1;
          for (const t of ring.keys()) if (t <= dirty && t > restore) restore = t;
          if (restore < 0) { lost = true; return { tick: now, rolledBack, resimulated, rendered, lost }; }
          engine.restore(/** @type {{ bytes: Uint8Array }} a key of the ring */ (ring.get(restore)).bytes);
          for (const t of ring.keys()) if (t > restore) ring.delete(t);
          for (const t of used.keys()) if (t >= restore) used.delete(t);
          for (const t of finals.keys()) if (t > restore) finals.delete(t);
          const back = now;
          rolledBack = back - restore;
          now = restore;
          while (now < back) {
            const last = now === back - 1 && target <= back;
            step(render && last);
            rendered ||= render && last;
          }
          resimulated = rolledBack;
        }
      }
      pending = Infinity;
      const end = Math.min(target, profile.limit);
      while (now < end) {
        const last = now === end - 1;
        step(render && last);
        rendered ||= render && last;
      }
      for (const [t, entry] of ring) if (entry.digest && t <= sealedTick && !finals.has(t)) finals.set(t, entry.digest);
      prune();
      return { tick: now, rolledBack, resimulated, rendered, lost };
    },
    digest: () => engine.stateDigest(),
    /** Final state digests at segment boundaries, oldest first. */
    finals: () => [...finals].sort((a, b) => a[0] - b[0]),
    /** The final state at boundary `t`, while the ring holds it. */
    finalState(/** @type {number} */ t) {
      const entry = ring.get(t);
      return entry && finals.has(t) ? { tick: t, bytes: entry.bytes.slice(), digest: /** @type {string} */ (finals.get(t)) } : null;
    },
  };
}

/**
 * Live input exchange for one seat over a group's disposable signals. Each frame carries the
 * sender's not yet acknowledged inputs (so a lost frame costs nothing), the sender's current tick
 * and, per seat, the newest tick up to which it holds every input. `packet()` builds the next
 * frame; `receive()` turns a peer's frame into facts.
 * @param {{ profile: SimulationProfile, seat: number, now?: () => number, maxBatch?: number, peerMs?: number }} options `seat` is -1 for a watcher
 */
export function createLiveLink({ profile, seat, now = () => Date.now(), maxBatch = 64, peerMs = 2500 }) {
  const own = /** @type {Map<number, SimVector>} */ (new Map());
  let ownLast = -1;
  const acks = /** @type {Map<string, { tick: number, at: number }>} */ (new Map());  // authorId -> { tick, at }: what that peer holds of our seat
  const heard = Array.from({ length: profile.seats }, () => ({ base: -1, contig: -1, have: /** @type {Set<number>} */ (new Set()), latest: -1, remote: -1, at: -Infinity }));
  return {
    push(/** @type {number} */ tick, /** @type {unknown} */ vector) {
      if (seat < 0 || !Number.isSafeInteger(tick) || tick <= ownLast || !acceptsInput(profile, vector)) return;
      for (let t = ownLast + 1; ownLast >= 0 && t < tick; t++) own.set(t, profile.neutral);
      own.set(tick, Object.freeze([...vector]));
      ownLast = tick;
    },
    /** @returns {LivePacket | null} */
    packet(/** @type {number} */ tick, sealedTick = 0) {
      if (seat < 0) return null;
      const at = now();
      const peers = [...acks.values()].filter(a => at - a.at < peerMs);
      let from = peers.length ? Math.min(...peers.map(a => a.tick + 1)) : ownLast - 7;
      from = Math.max(from, sealedTick, ownLast - maxBatch + 1);
      for (const t of own.keys()) if (t < Math.min(from, ownLast - maxBatch)) own.delete(t);
      while (from <= ownLast && !own.has(from)) from++;
      const vectors = /** @type {SimVector[]} */ ([]);
      for (let t = from; t <= ownLast; t++) vectors.push(/** @type {SimVector} `push` leaves no gap */ (own.get(t)));
      return { v: 1, s: seat, n: tick, f: from, r: encodeRuns(vectors), a: heard.map(h => h.contig) };
    },
    /** A peer's frame (its author already mapped to `fromSeat`): the facts it carries. */
    receive(/** @type {string} */ authorId, /** @type {number} */ fromSeat, /** @type {unknown} */ frame) {
      const packet = /** @type {Partial<LivePacket & { v: unknown }> & { n: number, f: number } | null | undefined} checked here */ (frame);
      if (!packet || packet.v !== 1 || packet.s !== fromSeat || fromSeat === seat || !Number.isSafeInteger(packet.n) ||
          !Number.isSafeInteger(packet.f) || packet.f < 0) return [];
      let vectors;
      try { vectors = decodeRuns(profile, packet.r, undefined); } catch { return []; }
      if (vectors.length > maxBatch * 2) return [];
      const at = now();
      if (seat >= 0 && Array.isArray(packet.a) && Number.isSafeInteger(packet.a[seat]))
        acks.set(authorId, { tick: Math.max(packet.a[seat], acks.get(authorId)?.tick ?? -1), at });
      const h = heard[fromSeat];
      h.remote = packet.n;
      h.at = at;
      if (h.base < 0 || packet.f < h.base) {
        if (h.base < 0) h.contig = packet.f - 1;
        h.base = packet.f;
      }
      const facts = vectors.map((v, i) => /** @type {SimFact} */ ([fromSeat, packet.f + i, v]));
      for (const [, t] of facts) {
        h.have.add(t);
        if (t > h.latest) h.latest = t;
      }
      while (h.have.has(h.contig + 1)) h.have.delete(++h.contig);
      for (const t of h.have) if (t <= h.contig) h.have.delete(t);
      return facts;
    },
    forget(/** @type {string} */ authorId) { acks.delete(authorId); },
    /** Seats heard recently: their tick now (estimated) and their newest input. */
    peers() {
      const at = now();
      return heard.flatMap((h, s) => at - h.at < peerMs
        ? [{ seat: s, now: h.remote + Math.floor((at - h.at) * profile.hz / 1000), latest: h.latest }] : []);
    },
  };
}

/**
 * The facts a seat sends next for its segments [from, through]: one for each segment it has
 * inputs in (`active(k)`), standing for the idle ones before it, and one for the stretch's last
 * idle segment when it ends idle. A segment the seat already covers on the log (`covered(k)`, from
 * before a reload) is skipped. `[{ k, from }]`, oldest first: one fact, however long the stretch.
 * @param {number} from
 * @param {number} through
 * @param {(k: number) => unknown} active
 * @param {(k: number) => unknown} [covered]
 */
export function seatFacts(from, through, active, covered = () => false) {
  const facts = /** @type {{ k: number, from: number }[]} */ ([]);
  let start = from;
  for (let k = from; k <= through; k++) {
    if (covered(k)) {
      if (start < k) facts.push({ k: k - 1, from: start });
      start = k + 1;
    } else if (active(k)) {
      facts.push({ k, from: start });
      start = k + 1;
    }
  }
  if (start <= through) facts.push({ k: through, from: start });
  return facts;
}

/**
 * The tape records to merge next (simulationLedger `merge`), or null: once there are `at` or
 * more, the oldest run of at least `run` consecutive records of one level, `most` of them at most.
 * Records of a level merge into one a level up, so a history of n tapes takes O(log n) records.
 *
 * @template {{ from: number, to: number, level?: number }} R
 * @param {readonly R[]} records
 */
export function tapeMerge(records, { at = 16, run = 8, most = 16 } = {}) {
  if (records.length < at) return null;
  for (let i = 0; i < records.length;) {
    let j = i;
    while (j + 1 < records.length && (records[j + 1].level ?? 0) === (records[i].level ?? 0)) j++;
    if (j - i + 1 >= run) {
      const picked = records.slice(i, Math.min(j + 1, i + most));
      return { from: picked[0].from, to: /** @type {R} `run` of them or more */ (picked.at(-1)).to, records: picked };
    }
    i = j + 1;
  }
  return null;
}

/**
 * Durable segments of a window's fold, oldest first: its sealed tail, then the open ones.
 * @param {Pick<SimState, 'tail' | 'open'>} sim
 */
export function foldSegments(sim) {
  return [...sim.tail, ...sim.open];
}

/**
 * The log's side of a simulation window: the freeze rule, tape compaction, snapshots and forks.
 * Self-contained (it is embedded in the window manager's reducer): `profiles` maps an app to its
 * ledger profile, `sha256(text)` is the reducer's hash. Every function returns { ok: true, ... }
 * or { ok: false, code }.
 *
 * @param {Readonly<Record<string, LedgerProfile>>} profiles
 * @param {((data: string | Uint8Array) => string) | null} digestOf null where only `tapeText` and `indexNode` run
 */
export function simulationLedger(profiles, digestOf) {
  // Every fold that hashes is given one
  const sha256 = /** @type {NonNullable<typeof digestOf>} */ (digestOf);
  const TAIL_MAX = 32, TAPE_MAX = 192, SNAPS_MAX = 24, MARKS_MAX = 32, IDLE = 15, INLINE_MAX = 48, RUNS_MAX = 16384;
  const OPEN_MAX = 64, MERGE_MAX = 32, LEVEL_MAX = 16;
  const int = /** @type {(value: unknown) => value is number} */ (Number.isSafeInteger);
  const FILE_RE = /^[A-Za-z0-9._-]{1,64}$/, HEX_RE = /^[0-9a-f]{1,64}$/, SHA_RE = /^[0-9a-f]{64}$/;
  /** A level-0 tape: the sealed segments with inputs in [from, to), as [k, perSeat], k ascending. */
  const tapeText = (/** @type {number} */ from, /** @type {number} */ to, /** @type {readonly SimSegment[]} */ segments) => JSON.stringify(['chronolog-sim-tape/v2', from, to, segments]);
  /** A tape record as the ledger keeps it (and as an index file lists it). */
  const tapeRecord = (/** @type {TapeRecord} */ r) => ({ from: r.from, to: r.to, file: r.file, size: r.size, digest: r.digest,
    ...(r.content !== undefined && { content: r.content }), ...(r.level && { level: r.level, node: r.node }) });
  /** A merged tape (level n): the consecutive records it replaces, covering [from, to). */
  const indexText = (/** @type {number} */ from, /** @type {number} */ to, /** @type {readonly TapeRecord[]} */ records) => JSON.stringify(['chronolog-sim-tape-index/v1', from, to, records.map(tapeRecord)]);
  /** The CAS root a content reference names: a public blob's hash, private content's manifest id. */
  const contentRoot = (/** @type {ContentRef | undefined} */ c) => {
    const root = typeof c === 'string' ? c : c?.profile === 'authored-content-v1' ? c.id : c?.hash;
    return SHA_RE.test(root ?? '') ? /** @type {string} it matched */ (root) : null;
  };
  /**
   * A merged tape's CAS node, `{ bytes, links }`: it links its index file (`content`) and what
   * retains each record merged (a merged one's node, else its file), so retaining it retains all
   * they hold. Its bytes are a fixed tag: the links say everything and the tag reveals nothing of a
   * private match. Null when a reference names no CAS root.
   */
  function indexNode(/** @type {ContentRef | undefined} */ content, /** @type {readonly TapeRecord[]} */ records) {
    const links = [contentRoot(content), ...records.map(r => r.node ?? contentRoot(r.content))];
    return links.every(Boolean) ? { bytes: 'chronolog-sim-tape-links/v1', links: /** @type {string[]} every one is */ (links) } : null;
  }
  /**
   * Chronolog's CAS node hash (computeCasHash) of ASCII `bytes` linking `links`: SHA-256 of the
   * 'chronolog/cas/v1' domain prefix and canonical CBOR [bytes, sorted unique link hashes].
   */
  function casHash(/** @type {string} */ bytes, /** @type {readonly string[]} */ links) {
    const out = /** @type {number[]} */ ([]), domain = 'chronolog/cas/v1';
    const head = (/** @type {number} */ major, /** @type {number} */ n) => n < 24 ? out.push(major << 5 | n) : n < 256 ? out.push(major << 5 | 24, n) : out.push(major << 5 | 25, n >> 8, n & 255);
    out.push(0, 0, 0, domain.length, ...[...domain].map(c => c.charCodeAt(0)), 0, 0x82);
    head(2, bytes.length);
    out.push(...[...bytes].map(c => c.charCodeAt(0)));
    const sorted = [...new Set(links)].sort();
    head(4, sorted.length);
    for (const h of sorted) {
      head(2, 32);
      for (let i = 0; i < 64; i += 2) out.push(parseInt(h.slice(i, i + 2), 16));
    }
    return sha256(new Uint8Array(out));
  }
  const fail = (/** @type {string} */ code) => /** @type {LedgerRefusal} */ ({ ok: false, code });
  /**
   * @param {LedgerProfile} p
   * @param {unknown} runs
   * @returns {runs is SimRun[]}
   */
  function validRuns(p, runs) {
    if (!Array.isArray(runs) || !runs.length || runs.length > p.segment || JSON.stringify(runs).length > RUNS_MAX) return false;
    let count = 0;
    for (const run of runs) {
      if (!Array.isArray(run) || run.length !== 2 || !int(run[0]) || run[0] < 1 || !Array.isArray(run[1]) ||
          run[1].length !== p.bounds.length || !run[1].every((x, i) => int(x) && x >= p.bounds[i][0] && x <= p.bounds[i][1]))
        return false;
      count += run[0];
    }
    return count === p.segment;
  }
  function validContent(/** @type {unknown} */ c) {
    if (c === undefined) return true;
    if (typeof c === 'string') return SHA_RE.test(c);
    return Boolean(c && typeof c === 'object' && !Array.isArray(c) && JSON.stringify(c).length <= 1024);
  }
  /**
   * @param {unknown} value
   * @returns {value is SimPoint & { node?: string, length?: number, gzip?: boolean }}
   */
  function validPoint(value) {
    const point = /** @type {Partial<SimPoint> | null | undefined} */ (value);
    return Boolean(point && typeof point === 'object' && FILE_RE.test(/** @type {string} */ (point.file)) && SHA_RE.test(/** @type {string} */ (point.digest)) &&
      int(point.size) && point.size >= 1 && point.size <= 4194304 && validContent(point.content));
  }
  /** @returns {SimState | null} */
  function open(/** @type {string} */ app, /** @type {SimOrigin | null} */ origin = null) {
    if (!profiles[app]) return null;
    const start = origin ? origin.to : 0;
    return { start, sealed: start, base: start, open: [], idle: [], tail: [], tape: [], snaps: [], marks: [], split: null, origin };
  }
  const seated = (/** @type {SimWindow} */ w, /** @type {string} */ author) => (w.seats ?? []).some(s => s?.author === author);
  /** A holder that committed nothing for IDLE sealed segments has left its seat. */
  const stale = (/** @type {SimWindow} */ w, /** @type {SimHolder | null | undefined} */ holder) => Boolean(w.sim && holder && (holder.last ?? holder.since ?? 0) + IDLE < w.sim.sealed);

  /**
   * @param {SimWindow} w
   * @param {{ seat?: number, k?: number, from?: number, runs?: SimRun[], mark?: [number, string] } | null | undefined} a checked here
   * @param {string} author
   * @returns {LedgerFold}
   */
  function input(w, a, author) {
    const p = profiles[w.appName], sim = w.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    const { seat, k, runs, mark } = a ?? {};
    const since = a?.from ?? k;
    if (!int(seat) || seat < 0 || seat >= p.seats || !int(k) || !int(since) || since > k) return fail('wm:sim_invalid');
    const holder = w.seats?.[seat];
    if (!holder || holder.author !== author) return fail('wm:sim_not_seated');
    if (k < sim.sealed) return fail('wm:sim_sealed');
    if (p.limit !== null && (k + 1) * p.segment > p.limit) return fail('wm:sim_over');
    if (!validRuns(p, runs)) return fail('wm:sim_invalid');
    if (sim.tail.length >= TAIL_MAX) return fail('wm:sim_full');
    const idleAt = (/** @type {number} */ s, /** @type {number} */ kk, /** @type {SimState['idle']} */ list) => list.find(r => r[0] === s && kk >= r[1] && kk < r[2]);
    let pending = sim.open.map(([kk, perSeat]) => /** @type {SimSegment} */ ([kk, perSeat.slice()]));
    let entry = pending.find(e => e[0] === k);
    if (entry?.[1][seat] || idleAt(seat, k, sim.idle)) return fail('wm:sim_duplicate');
    if (!entry) {
      entry = /** @type {SimSegment} */ ([k, Array(p.seats).fill(null)]);
      pending = [...pending, entry].sort((x, y) => x[0] - y[0]);
    }
    entry[1][seat] = runs;
    // The seat's idle stretch before k (its segments already sealed need no word)
    const from = Math.max(since, sim.sealed);
    let idle = from < k ? [...sim.idle, /** @type {SimState['idle'][number]} */ ([seat, from, k])] : sim.idle;
    if (pending.length + idle.length > OPEN_MAX) return fail('wm:sim_ahead');
    const seats = /** @type {(SimHolder | null)[]} `holder` came from them */ (w.seats).slice();
    seats[seat] = { ...holder, last: Math.max(holder.last ?? -1, k) };
    // Where seat s's cover, unbroken from segment kk, ends (any seat's when s is null)
    const covered = (/** @type {number | null} */ s, /** @type {number} */ kk) => {
      for (;;) {
        const r = idle.find(r => (s === null || r[0] === s) && kk >= r[1] && kk < r[2]);
        if (r) { kk = r[2]; continue; }
        const e = pending.find(e => e[0] === kk);
        if (e && (s === null || e[1][s])) { kk++; continue; }
        return kk;
      }
    };
    // The freeze rule: a fact for segment k seals up to k - lag, one more segment at most; then
    // every stretch that each live holder covers
    let sealed = Math.max(sim.sealed, Math.min(k - p.lag + 1, sim.sealed + 1));
    const live = seats.flatMap((h, s) => h && !stale(w, h) ? [s] : []);
    for (;;) {
      const end = live.length ? Math.min(...live.map(s => covered(s, sealed))) : covered(null, sealed);
      if (end <= sealed) break;
      sealed = end;
    }
    const tail = [...sim.tail, ...pending.filter(e => e[0] < sealed)];
    pending = pending.filter(e => e[0] >= sealed);
    idle = idle.flatMap(([s, f, t]) => t > sealed ? [/** @type {SimState['idle'][number]} */ ([s, Math.max(f, sealed), t])] : []);
    let { marks, split } = sim;
    if (Array.isArray(mark) && mark.length === 2 && int(mark[0]) && mark[0] % p.segment === 0 &&
        mark[0] > sim.start * p.segment && mark[0] <= sealed * p.segment && HEX_RE.test(mark[1])) {
      const [tick, digest] = mark;
      if (marks.some(m => m[0] === tick && m[1] !== digest) || sim.snaps.some(s => s.tick === tick && s.state !== digest))
        split = split === null ? tick : Math.min(split, tick);
      marks = [...marks, /** @type {SimMark} */ ([tick, digest, seat])].slice(-MARKS_MAX);
    }
    return { ok: true, w: { ...w, seats, sim: { ...sim, sealed, open: pending, idle, tail, marks, split } } };
  }

  /**
   * Compact the oldest inline sealed segments, those before segment `to`, into a level-0 tape file.
   * @param {SimWindow} w
   * @param {{ from?: number, to?: number, point?: unknown } | null | undefined} a
   * @param {string} author
   * @returns {LedgerFold}
   */
  function tape(w, a, author) {
    const p = profiles[w.appName], sim = w.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    if (!seated(w, author)) return fail('wm:sim_not_seated');
    const { from, to, point } = a ?? {};
    const inside = int(to) ? sim.tail.filter(([kk]) => kk < to) : [];
    if (from !== sim.base || !int(to) || to <= from || to > sim.sealed ||
        inside.length < Math.max(1, Math.min(8, sim.tail.length)) || !validPoint(point)) return fail('wm:sim_stale');
    if (sim.tape.length >= TAPE_MAX) return fail('wm:sim_full');
    const text = tapeText(from, to, inside);
    if (point.size !== text.length || point.digest !== sha256(text)) return fail('wm:sim_tape_mismatch');
    const record = tapeRecord({ from, to, file: point.file, size: point.size, digest: point.digest, content: point.content });
    return { ok: true, w: { ...w, sim: { ...sim, base: to, tail: sim.tail.slice(inside.length), tape: [...sim.tape, record] } } };
  }

  /**
   * Merge the consecutive tape records covering [from, to) into one index file one level above the
   * highest of them. Sealed history never changes, so neither does what it reads back as. The write
   * names its CAS node (`point.node`, indexNode), so its history stays retained through the node.
   *
   * @param {SimWindow} w
   * @param {{ from?: number, to?: number, point?: unknown } | null | undefined} a
   * @param {string} author
   * @returns {LedgerFold}
   */
  function merge(w, a, author) {
    const p = profiles[w.appName], sim = w.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    if (!seated(w, author)) return fail('wm:sim_not_seated');
    const { from, to, point } = a ?? {};
    const i = sim.tape.findIndex(r => r.from === from), j = sim.tape.findIndex(r => r.to === to);
    if (i < 0 || j <= i || j - i + 1 > MERGE_MAX || !validPoint(point)) return fail('wm:sim_stale');
    const records = sim.tape.slice(i, j + 1);
    const level = 1 + Math.max(...records.map(r => r.level ?? 0));
    if (level > LEVEL_MAX) return fail('wm:sim_invalid');
    // A record starts at `from` and one ends at `to`
    const span = /** @type {{ from: number, to: number }} */ ({ from, to });
    const text = indexText(span.from, span.to, records), node = indexNode(point.content, records);
    if (point.digest !== sha256(text) || point.size !== text.length) return fail('wm:sim_tape_mismatch');
    if (!node || point.node !== casHash(node.bytes, node.links)) return fail('wm:sim_tape_mismatch');
    const merged = tapeRecord({ ...span, file: point.file, size: point.size, digest: point.digest, content: point.content, level, node: point.node });
    return { ok: true, w: { ...w, sim: { ...sim, tape: [...sim.tape.slice(0, i), merged, ...sim.tape.slice(j + 1)] } } };
  }

  /**
   * `write` is the operation id of the write that recorded the snapshot (its preview's fact).
   * @param {SimWindow} w
   * @param {{ tick?: number, state?: string, point?: unknown } | null | undefined} a
   * @param {string} author
   * @param {number} at
   * @param {unknown} write
   * @returns {LedgerFold}
   */
  function snapshot(w, a, author, at, write) {
    const p = profiles[w.appName], sim = w.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    if (!seated(w, author)) return fail('wm:sim_not_seated');
    const { tick, state, point } = a ?? {};
    if (!int(tick) || tick % p.segment || tick <= sim.start * p.segment || tick > sim.sealed * p.segment ||
        !HEX_RE.test(state ?? '') || !validPoint(point) || !int(point.length) || point.length < 1 ||
        point.length > 33554432 || typeof point.gzip !== 'boolean') return fail('wm:sim_invalid');
    if (tick <= (sim.snaps.at(-1)?.tick ?? -1)) return fail('wm:sim_stale');
    if (sim.marks.some(m => m[0] === tick && m[1] !== state)) return fail('wm:sim_mismatch');
    const snaps = [...sim.snaps, /** @type {SimSnapshot} */ ({ tick, state, file: point.file, size: point.size, length: point.length,
      digest: point.digest, gzip: point.gzip, time: at,
      ...(point.content !== undefined && { content: point.content }),
      ...(typeof write === 'string' && write && { write }) })];
    while (snaps.length > SNAPS_MAX) {
      // Thin evenly: drop the snapshot whose neighbours are closest, never the first or the last
      let drop = 1;
      for (let i = 2; i < snaps.length - 1; i++)
        if (snaps[i + 1].tick - snaps[i - 1].tick < snaps[drop + 1].tick - snaps[drop - 1].tick) drop = i;
      snaps.splice(drop, 1);
    }
    return { ok: true, w: { ...w, sim: { ...sim, snaps } } };
  }

  /**
   * Where a fork of `src` at `tick` starts: a snapshot and the tape from it to `tick`.
   * @param {SimWindow | null | undefined} src
   * @param {unknown} tick
   * @returns {LedgerRefusal | { ok: true, origin: SimOrigin }}
   */
  function fork(src, tick) {
    const p = profiles[/** @type {string} no window reads no profile */ (src?.appName)], sim = src?.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    if (!int(tick) || tick % p.segment || tick < sim.start * p.segment || tick > sim.sealed * p.segment)
      return fail('wm:sim_unsealed');
    const k = tick / p.segment;
    const own = sim.snaps.filter(s => s.tick <= tick).at(-1);
    const snap = own ?? sim.origin?.snap ?? null;
    const from = own ? own.tick / p.segment : sim.origin ? sim.origin.from : 0;
    const parts = /** @type {SimPart[]} */ ([]);
    let inline = 0;
    const add = (/** @type {SimPart} */ part) => {
      if (part.to <= from || part.from >= k) return;
      if (part.segs) {
        const lo = Math.max(part.from, from), hi = Math.min(part.to, k);
        const segs = part.segs.filter(([kk]) => kk >= lo && kk < hi);
        inline += segs.length;
        parts.push({ from: lo, to: hi, segs });
      } else parts.push(part);
    };
    if (from < sim.start) for (const part of sim.origin?.parts ?? []) add(part);
    for (const record of sim.tape) add(record);
    if (sim.sealed > sim.base) add({ from: sim.base, to: sim.sealed, segs: sim.tail });
    if (inline > INLINE_MAX) return fail('wm:sim_compact_first');
    return { ok: true, origin: { snap, parts, from, to: k } };
  }

  /**
   * Where taking over a recording (sim-recording.mjs) starts, when its match's window is closed:
   * like a fork's origin, `{ snap, from, to, parts }`, with tape files the taker staged from the
   * recording's inputs. Readers check every tape file against its digest and the snapshot against
   * its state; the new match continues the recording as saved, and says it came from one.
   *
   * @param {string} app
   * @param {{ snap?: SimSnapshot | null, from?: number, to?: number, parts?: SimPart[] } | null | undefined} a checked here
   * @returns {LedgerRefusal | { ok: true, origin: SimOrigin }}
   */
  function adopt(app, a) {
    const p = profiles[app];
    if (!p) return fail('wm:sim_missing');
    const { snap = null, from, to, parts } = a ?? {};
    if (!int(from) || from < 0 || !int(to) || to <= from || (p.limit !== null && to * p.segment > p.limit) || !Array.isArray(parts) ||
        !parts.length || parts.length > TAPE_MAX) return fail('wm:sim_invalid');
    let at = from;
    for (const part of parts) {
      if (!part || part.from !== at || !int(part.to) || part.to <= part.from || part.to > to || !validPoint(part)) return fail('wm:sim_invalid');
      at = part.to;
    }
    if (at !== to) return fail('wm:sim_invalid');
    if (snap === null ? from !== 0 : (!validPoint(snap) || snap.tick !== from * p.segment || !HEX_RE.test(snap.state ?? '') ||
        !int(snap.length) || snap.length < 1 || snap.length > 33554432 || typeof snap.gzip !== 'boolean')) return fail('wm:sim_invalid');
    return { ok: true, origin: {
      snap: snap && { tick: snap.tick, state: snap.state, file: snap.file, size: snap.size, length: snap.length, digest: snap.digest, gzip: snap.gzip,
        ...(snap.content !== undefined && { content: snap.content }) },
      parts: parts.map(({ from: f, to: t, file, size, digest, content }) => ({ from: f, to: t, file, size, digest, ...(content !== undefined && { content }) })),
      from, to, recorded: true,
    } };
  }

  /**
   * Claim or release a seat, decided on the window as the log has it when the write folds, so
   * claims made at once each get their answer in log order and none is refused for coming second.
   * - `join` with `slot`: that seat, when it is free, stale (its holder idle) or the author's own
   *   (another tab of its device takes it over).
   * - `join` without `slot`: any seat. The author's own seat (taken over for this `client`), else the
   *   first free one; never a held one, even idle. Nothing changes when the author already sits here
   *   or no seat is free (it watches), so people who open a window together each sit down.
   * - Leaving: the author's own seat, or a free one (nothing changes). Freeing someone else's
   *   (`mayRelease`, or a stale holder's) names the seating it saw (`epoch`), so it never frees
   *   someone who sat down since.
   * - Without `join`, `ready` sets the holder's own ready flag; only the holder may.
   * Returns `{ ok, w, slot }`: `w` is the window itself when nothing changes.
   *
   * @param {SimWindow | null | undefined} w
   * @param {{ join?: boolean, client?: string, ready?: boolean, slot?: number, epoch?: number } | null | undefined} a checked here
   * @param {string} author
   * @param {boolean} [mayRelease]
   * @returns {LedgerRefusal | { ok: true, w: SimWindow, slot: number }}
   */
  function seat(w, a, author, mayRelease) {
    const { join, client, ready } = a ?? {};
    let slot = a?.slot;
    if (join === undefined && typeof ready === 'boolean') {
      if (!w?.seats || !int(slot) || slot < 0 || slot >= w.seats.length) return fail('wm:invalid_seat');
      const holder = w.seats[slot];
      if (!holder || holder.author !== author) return fail('wm:seat_owner');
      const seats = w.seats.slice();
      seats[slot] = { ...holder, ready };
      return { ok: true, w: { ...w, seats }, slot };
    }
    if (!w?.seats || typeof join !== 'boolean' || typeof client !== 'string' || !FILE_RE.test(client)) return fail('wm:invalid_seat');
    if (join && slot === undefined) {
      const own = w.seats.findIndex(s => s?.author === author);
      if (own >= 0 && /** @type {SimHolder} found by its author */ (w.seats[own]).client === client) return { ok: true, w, slot: own };
      slot = own >= 0 ? own : w.seats.findIndex(s => !s);
      if (slot < 0) return { ok: true, w, slot: -1 };
    }
    if (!int(slot) || slot < 0 || slot >= w.seats.length) return fail('wm:invalid_seat');
    const seats = w.seats.slice(), occupied = seats[slot];
    if (join) {
      if (occupied && occupied.author !== author && !stale(w, occupied)) return fail('wm:seat_taken');
      if (seats.some((s, i) => i !== slot && s?.author === author)) return fail('wm:already_seated');
      seats[slot] = { author, client, since: w.sim?.sealed ?? 0, last: null, ready: false };
    } else {
      if (!occupied) return { ok: true, w, slot };
      if (occupied.author !== author) {
        if (!mayRelease && !stale(w, occupied)) return fail('wm:seat_owner');
        if (w.epoch !== a?.epoch) return fail('wm:seat_changed');
      }
      seats[slot] = null;
    }
    return { ok: true, w: { ...w, seats, epoch: w.epoch + 1 }, slot };
  }

  return { tapeText, indexText, indexNode, open, input, tape, merge, snapshot, fork, adopt, seat, stale, validRuns };
}
