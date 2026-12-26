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

/** One input field: its name, least and most (zero is neutral) and `boolean` for a button. */
export type SimField = readonly [name: string, min: number, max: number, type?: 'boolean'];
/** A seat's input for one tick, one integer per field. */
export type SimVector = readonly number[];
/** `count` ticks of one input. */
export type SimRun = [count: number, vector: SimVector];

/** A catalog entry's simulation block. */
export interface SimulationSpec {
  hz: number;
  seats: number;
  fields: readonly (readonly (string | number | undefined)[])[];
  maxSeconds?: number;
  delay?: number;
  lag?: number;
  every?: number;
  segment?: number;
  window?: number;
  predict?: string;
  ringMiB?: number;
}

export type SimulationProfile = Readonly<{
  hz: number;
  seats: number;
  maxSeconds: number | undefined;
  limit: number;
  delay: number;
  segment: number;
  lag: number;
  every: number;
  window: number;
  predict: 'repeat' | 'neutral';
  ringBytes: number;
  fields: readonly SimField[];
  neutral: SimVector;
}>;

export interface LedgerProfile {
  seats: number;
  segment: number;
  lag: number;
  limit: number | null;
  bounds: [min: number, max: number][];
}

/** The named inputs of each seat for one tick. */
export type SimInputs = Record<string, number | boolean>[];

/** A deterministic engine, driven synchronously. */
export interface SimEngine {
  tick: (frame: { inputs: SimInputs; render: boolean }) => unknown;
  save: () => Uint8Array;
  restore: (state: Uint8Array) => unknown;
  stateDigest: () => string;
}

/** A live frame: the sender's inputs from tick `f` (`r`), its tick `n`, and per seat the newest tick up to which it holds all (`a`). */
export interface LivePacket {
  v: 1;
  s: number;
  n: number;
  f: number;
  r: SimRun[];
  a: number[];
}

export type SimFact = [seat: number, tick: number, vector: SimVector];

/** Segment `k` of the log's fold: each seat's runs, or null. */
export type SimSegment = [k: number, perSeat: (SimRun[] | null)[]];
/** What names a tape's content: a public blob's hash, or private content's manifest. */
export type ContentRef = string | { profile?: string; id?: string; hash?: string };
/** A file the ledger records. */
export interface SimPoint {
  file: string;
  size: number;
  digest: string;
  content?: ContentRef;
}
export interface TapeRecord extends SimPoint {
  from: number;
  to: number;
  level?: number;
  node?: string;
}
/** A stretch of a fork's history: a tape file, or segments inline. */
export interface SimPart {
  from: number;
  to: number;
  segs?: SimSegment[];
  file?: string;
  size?: number;
  digest?: string;
  content?: ContentRef;
  level?: number;
  node?: string;
}
export interface SimSnapshot extends SimPoint {
  tick: number;
  state: string;
  length: number;
  gzip: boolean;
  time?: number;
  write?: string;
}
export interface SimOrigin {
  snap: SimSnapshot | null;
  parts: SimPart[];
  from: number;
  to: number;
  recorded?: boolean;
}
export type SimMark = [tick: number, digest: string, seat: number];

/** A match as the log folds it. */
export interface SimState {
  start: number;
  sealed: number;
  base: number;
  open: SimSegment[];
  idle: [seat: number, from: number, to: number][];
  tail: SimSegment[];
  tape: TapeRecord[];
  snaps: SimSnapshot[];
  marks: SimMark[];
  split: number | null;
  origin: SimOrigin | null;
}

export interface SimHolder {
  author: string;
  client: string;
  since?: number;
  last?: number | null;
  ready?: boolean;
}

/** The window manager's window, as far as the ledger reads it. */
export interface SimWindow {
  appName: string;
  seats?: (SimHolder | null)[];
  epoch: number;
  sim?: SimState | null;
}

export interface LedgerRefusal {
  ok: false;
  code: string;
}

/** The window after a fact, or why it was refused. */
export type LedgerFold = LedgerRefusal | { ok: true; w: SimWindow };

/**
 * Validate a catalog entry and derive the runtime profile shared by every replica.
 */
export function simulationProfile(spec: SimulationSpec | null | undefined): SimulationProfile {
  const { hz, seats, maxSeconds, fields } = spec ?? ({} as SimulationSpec);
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
  const names = new Set<string>();
  for (const field of fields as unknown as readonly SimField[]) {
    if (!Array.isArray(field) || typeof field[0] !== 'string' || !field[0] || names.has(field[0]) ||
        !int(field[1]) || !int(field[2]) || field[1] > 0 || field[2] < 0 || field[1] === field[2] ||
        (field[3] !== undefined && (field[3] !== 'boolean' || field[1] !== 0 || field[2] !== 1)))
      throw Error('Invalid simulation input fields.');
    names.add(field[0]);
  }
  const neutral = Object.freeze(fields.map(() => 0));
  return Object.freeze({
    hz, seats, maxSeconds, limit: maxSeconds === undefined ? Infinity : hz * maxSeconds, delay, segment, lag, every, window, predict: predict as 'repeat' | 'neutral', ringBytes: ringMiB << 20,
    fields: Object.freeze(fields.map(f => Object.freeze([...f]) as unknown as SimField)), neutral,
  });
}

/**
 * What the log's reducer needs of a profile: no names, only shapes and bounds.
 */
export function ledgerProfile(spec: SimulationSpec | null | undefined): LedgerProfile {
  const p = simulationProfile(spec);
  return { seats: p.seats, segment: p.segment, lag: p.lag, limit: Number.isFinite(p.limit) ? p.limit : null,
    bounds: p.fields.map(f => [f[1], f[2]] as [number, number]) };
}

export function acceptsInput(profile: Pick<SimulationProfile, 'fields'>, vector: unknown): vector is SimVector {
  return Array.isArray(vector) && vector.length === profile.fields.length &&
    vector.every((x, i) => {
      const f = profile.fields[i];
      return f !== undefined && Number.isSafeInteger(x) && x >= f[1] && x <= f[2];
    });
}

const same = (a: SimVector, b: SimVector): boolean => a === b || (a.length === b.length && a.every((x, i) => x === b[i]));

/**
 * Run-length encode consecutive input vectors: [[count, vector], ...].
 */
export function encodeRuns(vectors: Iterable<SimVector>): SimRun[] {
  const runs: SimRun[] = [];
  for (const vector of vectors) {
    const last = runs.at(-1);
    if (last && same(last[1], vector)) last[0]++;
    else runs.push([1, [...vector]]);
  }
  return runs;
}

/**
 * Expand runs into vectors; throws on anything a profile would not accept.
 * @param expected how many ticks they must cover
 */
export function decodeRuns(profile: Pick<SimulationProfile, 'fields'>, runs: unknown, expected?: number): SimVector[] {
  if (!Array.isArray(runs) || runs.length > 1024) throw Error('Invalid input runs.');
  const out: SimVector[] = [];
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
 */
export function namedInputs(profile: Pick<SimulationProfile, 'fields'>, vectors: readonly SimVector[]): SimInputs {
  return vectors.map(vector => Object.fromEntries(profile.fields.map(([name, , , type], i) =>
    [name, type === 'boolean' ? vector[i] === 1 : vector[i]] as [string, number | boolean])));
}

/**
 * The rollback core. `engine` is synchronous: tick({ inputs, render }), save(), restore(bytes),
 * stateDigest(). The engine state is at `tick` (ticks before it are applied). Live facts and the
 * durable fold go in; `advance(target)` resolves every correction first, then simulates forward.
 */
export function createRollback({
  profile,
  engine,
  tick = 0,
  state = null,
  finalsLimit = 64,
}: {
  profile: SimulationProfile;
  engine: SimEngine;
  tick?: number;
  state?: Uint8Array | null;
  finalsLimit?: number;
}) {
  const { seats, segment, every, window, neutral } = profile;
  if (!Number.isSafeInteger(tick) || tick < 0) throw Error('Invalid start tick.');
  if (state) engine.restore(state);
  const origin = tick;
  let now = tick, sealedTick = tick, pending = Infinity, lost = false;
  const live = Array.from({ length: seats }, () => new Map<number, SimVector>());
  const durable = Array.from({ length: seats }, () => new Map<number, SimVector>());
  const used = new Map<number, SimVector[]>();     // tick -> input vectors the engine applied
  const ring = new Map<number, { bytes: Uint8Array; digest?: string }>();     // tick -> state at that tick
  const finals = new Map<number, string>();   // segment boundary <= sealed tick -> final state digest
  const vacant = new Set<number>();   // seats without a holder: neutral, never predicted
  const folded = new Map<number, string>();   // segment -> its durable facts as last folded
  let keepFrom = origin;
  ring.set(now, { bytes: engine.save(), digest: engine.stateDigest() });

  function fact(s: number, t: number): SimVector | undefined {
    const d = durable[s]?.get(t);
    if (d) return d;
    if (t < sealedTick) return neutral;
    return live[s]?.get(t);
  }
  function inputAt(s: number, t: number): SimVector {
    const known = fact(s, t);
    if (known) return known;
    if (profile.predict !== 'repeat' || vacant.has(s)) return neutral;
    for (let u = t - 1, stop = Math.max(origin, t - window); u >= stop; u--) {
      const v = fact(s, u);
      if (v) return v;
    }
    return neutral;
  }
  const inputs = (t: number) => Array.from({ length: seats }, (_, s) => inputAt(s, t));
  const touch = (t: number) => { if (t < pending) pending = t; };

  function step(render: boolean) {
    const vectors = inputs(now);
    used.set(now, vectors);
    engine.tick({ inputs: namedInputs(profile, vectors), render });
    now++;
    const boundary = now % segment === 0;
    if (boundary || now % every === 0) {
      const entry: { bytes: Uint8Array; digest?: string } = { bytes: engine.save() };
      if (boundary) entry.digest = engine.stateDigest();
      ring.set(now, entry);
      // a boundary's entry has one
      if (boundary && now <= sealedTick) finals.set(now, entry.digest as string);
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
        const key = ticks[i];
        if (key === undefined) continue;
        if (pass < 2 && key % segment === 0) continue;
        // a key of the ring
        bytes -= (ring.get(key) as { bytes: Uint8Array }).bytes.length;
        ring.delete(key);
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
    setVacant(list: Iterable<number>) {
      const next = new Set(list);
      for (const s of new Set([...vacant, ...next])) if (vacant.has(s) !== next.has(s)) touch(sealedTick);
      vacant.clear();
      for (const s of next) vacant.add(s);
    },
    /** A live fact: the first value for (seat, tick) wins; sealed ticks only take the durable fold. */
    receive(seat: number, t: number, vector: unknown) {
      const liveSeat = live[seat];
      if (!liveSeat || !Number.isSafeInteger(seat) || seat < 0 || seat >= seats || !Number.isSafeInteger(t) ||
          t < Math.max(sealedTick, origin) || t >= profile.limit || liveSeat.has(t) || !acceptsInput(profile, vector)) return false;
      liveSeat.set(t, Object.freeze([...vector]));
      touch(t);
      return true;
    },
    /**
     * The durable fold: `segments` are [k, [runs | null per seat]] read from the log, replacing
     * what was known for those segments; ticks before `sealed` are final.
     */
    durable({ sealed = sealedTick, segments = [] }: { sealed?: number; segments?: readonly (readonly [number, readonly unknown[]])[] }) {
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
        // over 256, so it has a first
        if (folded.size > 256) folded.delete(folded.keys().next().value as number);
        for (let s = 0; s < seats; s++) {
          const runs = perSeat?.[s];
          const vectors = runs ? decodeRuns(profile, runs, segment) : null;
          const durableSeat = durable[s];
          if (!durableSeat) continue;
          for (let i = 0; i < segment; i++) {
            const t = from + i;
            if (t < origin) continue;
            const prior = durableSeat.get(t), next = vectors?.[i];
            if (prior === next || (prior && next && same(prior, next))) continue;
            if (next) durableSeat.set(t, next); else durableSeat.delete(t);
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
    advance(target: number, { render = true } = {}) {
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
          // a key of the ring
          engine.restore((ring.get(restore) as { bytes: Uint8Array }).bytes);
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
    finalState(t: number) {
      const entry = ring.get(t);
      return entry && finals.has(t) ? { tick: t, bytes: entry.bytes.slice(), digest: finals.get(t) as string } : null;
    },
  };
}

/**
 * Live input exchange for one seat over a group's disposable signals. Each frame carries the
 * sender's not yet acknowledged inputs (so a lost frame costs nothing), the sender's current tick
 * and, per seat, the newest tick up to which it holds every input. `packet()` builds the next
 * frame; `receive()` turns a peer's frame into facts.
 * @param options `seat` is -1 for a watcher
 */
export function createLiveLink({
  profile,
  seat,
  now = () => Date.now(),
  maxBatch = 64,
  peerMs = 2500,
}: {
  profile: SimulationProfile;
  seat: number;
  now?: () => number;
  maxBatch?: number;
  peerMs?: number;
}) {
  const own = new Map<number, SimVector>();
  let ownLast = -1;
  const acks = new Map<string, { tick: number; at: number }>();  // authorId -> { tick, at }: what that peer holds of our seat
  const heard = Array.from({ length: profile.seats }, () => ({ base: -1, contig: -1, have: new Set<number>(), latest: -1, remote: -1, at: -Infinity }));
  return {
    push(tick: number, vector: unknown) {
      if (seat < 0 || !Number.isSafeInteger(tick) || tick <= ownLast || !acceptsInput(profile, vector)) return;
      for (let t = ownLast + 1; ownLast >= 0 && t < tick; t++) own.set(t, profile.neutral);
      own.set(tick, Object.freeze([...vector]));
      ownLast = tick;
    },
    packet(tick: number, sealedTick = 0): LivePacket | null {
      if (seat < 0) return null;
      const at = now();
      const peers = [...acks.values()].filter(a => at - a.at < peerMs);
      let from = peers.length ? Math.min(...peers.map(a => a.tick + 1)) : ownLast - 7;
      from = Math.max(from, sealedTick, ownLast - maxBatch + 1);
      for (const t of own.keys()) if (t < Math.min(from, ownLast - maxBatch)) own.delete(t);
      while (from <= ownLast && !own.has(from)) from++;
      const vectors: SimVector[] = [];
      // `push` leaves no gap
      for (let t = from; t <= ownLast; t++) vectors.push(own.get(t) as SimVector);
      return { v: 1, s: seat, n: tick, f: from, r: encodeRuns(vectors), a: heard.map(h => h.contig) };
    },
    /** A peer's frame (its author already mapped to `fromSeat`): the facts it carries. */
    receive(authorId: string, fromSeat: number, frame: unknown): SimFact[] {
      const packet = frame as Partial<Omit<LivePacket, 'v'> & { v: unknown }> & { n: number; f: number } | null | undefined;
      if (!packet || packet.v !== 1 || packet.s !== fromSeat || fromSeat === seat || !Number.isSafeInteger(packet.n) ||
          !Number.isSafeInteger(packet.f) || packet.f < 0) return [];
      let vectors: SimVector[];
      try { vectors = decodeRuns(profile, packet.r, undefined); } catch { return []; }
      if (vectors.length > maxBatch * 2) return [];
      const at = now();
      if (seat >= 0 && Array.isArray(packet.a)) {
        const ackTick = packet.a[seat];
        if (typeof ackTick === 'number' && Number.isSafeInteger(ackTick))
          acks.set(authorId, { tick: Math.max(ackTick, acks.get(authorId)?.tick ?? -1), at });
      }
      const h = heard[fromSeat];
      if (!h) return [];
      h.remote = packet.n;
      h.at = at;
      if (h.base < 0 || packet.f < h.base) {
        if (h.base < 0) h.contig = packet.f - 1;
        h.base = packet.f;
      }
      const facts: SimFact[] = vectors.map((v, i) => [fromSeat, packet.f + i, v]);
      for (const [, t] of facts) {
        h.have.add(t);
        if (t > h.latest) h.latest = t;
      }
      while (h.have.has(h.contig + 1)) h.have.delete(++h.contig);
      for (const t of h.have) if (t <= h.contig) h.have.delete(t);
      return facts;
    },
    forget(authorId: string) { acks.delete(authorId); },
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
 */
export function seatFacts(
  from: number,
  through: number,
  active: (k: number) => unknown,
  covered: (k: number) => unknown = () => false,
): { k: number; from: number }[] {
  const facts: { k: number; from: number }[] = [];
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
 */
export function tapeMerge<R extends { from: number; to: number; level?: number }>(
  records: readonly R[],
  { at = 16, run = 8, most = 16 } = {},
) {
  if (records.length < at) return null;
  for (let i = 0; i < records.length;) {
    const startLevel = records[i]?.level ?? 0;
    let j = i;
    while (j + 1 < records.length && (records[j + 1]?.level ?? 0) === startLevel) j++;
    if (j - i + 1 >= run) {
      const picked = records.slice(i, Math.min(j + 1, i + most));
      const firstPicked = picked[0];
      const lastPicked = picked.at(-1);
      if (firstPicked && lastPicked) return { from: firstPicked.from, to: lastPicked.to, records: picked };
    }
    i = j + 1;
  }
  return null;
}

/**
 * Durable segments of a window's fold, oldest first: its sealed tail, then the open ones.
 */
export function foldSegments(sim: Pick<SimState, 'tail' | 'open'>): SimSegment[] {
  return [...sim.tail, ...sim.open];
}

/**
 * The log's side of a simulation window: the freeze rule, tape compaction, snapshots and forks.
 * Self-contained (it is embedded in the window manager's reducer): `profiles` maps an app to its
 * ledger profile, `sha256(text)` is the reducer's hash. Every function returns { ok: true, ... }
 * or { ok: false, code }.
 *
 * @param digestOf null where only `tapeText` and `indexNode` run
 */
export function simulationLedger(
  profiles: Readonly<Record<string, LedgerProfile>>,
  digestOf: ((data: string | Uint8Array) => string) | null,
) {
  // Every fold that hashes is given one
  const sha256 = digestOf as NonNullable<typeof digestOf>;
  const TAIL_MAX = 32, TAPE_MAX = 192, SNAPS_MAX = 24, MARKS_MAX = 32, IDLE = 15, INLINE_MAX = 48, RUNS_MAX = 16384;
  const OPEN_MAX = 64, MERGE_MAX = 32, LEVEL_MAX = 16;
  const int = Number.isSafeInteger as (value: unknown) => value is number;
  const FILE_RE = /^[A-Za-z0-9._-]{1,64}$/, HEX_RE = /^[0-9a-f]{1,64}$/, SHA_RE = /^[0-9a-f]{64}$/;
  /** A level-0 tape: the sealed segments with inputs in [from, to), as [k, perSeat], k ascending. */
  const tapeText = (from: number, to: number, segments: readonly SimSegment[]) => JSON.stringify(['chronolog-sim-tape/v2', from, to, segments]);
  /** A tape record as the ledger keeps it (and as an index file lists it). */
  const tapeRecord = (r: TapeRecord): TapeRecord => ({ from: r.from, to: r.to, file: r.file, size: r.size, digest: r.digest,
    ...(r.content !== undefined && { content: r.content }), ...(r.level && { level: r.level, node: r.node }) });
  /** A merged tape (level n): the consecutive records it replaces, covering [from, to). */
  const indexText = (from: number, to: number, records: readonly TapeRecord[]) => JSON.stringify(['chronolog-sim-tape-index/v1', from, to, records.map(tapeRecord)]);
  /** The CAS root a content reference names: a public blob's hash, private content's manifest id. */
  const contentRoot = (c: ContentRef | undefined): string | null => {
    const root = typeof c === 'string' ? c : c?.profile === 'authored-content-v1' ? c.id : c?.hash;
    return SHA_RE.test(root ?? '') ? (root as string) : null;
  };
  /**
   * A merged tape's CAS node, `{ bytes, links }`: it links its index file (`content`) and what
   * retains each record merged (a merged one's node, else its file), so retaining it retains all
   * they hold. Its bytes are a fixed tag: the links say everything and the tag reveals nothing of a
   * private match. Null when a reference names no CAS root.
   */
  function indexNode(content: ContentRef | undefined, records: readonly TapeRecord[]): { bytes: string; links: string[] } | null {
    const links = [contentRoot(content), ...records.map(r => r.node ?? contentRoot(r.content))];
    return links.every(Boolean) ? { bytes: 'chronolog-sim-tape-links/v1', links: links as string[] } : null;
  }
  /**
   * Chronolog's CAS node hash (computeCasHash) of ASCII `bytes` linking `links`: SHA-256 of the
   * 'chronolog/cas/v1' domain prefix and canonical CBOR [bytes, sorted unique link hashes].
   */
  function casHash(bytes: string, links: readonly string[]): string {
    const out: number[] = [], domain = 'chronolog/cas/v1';
    const head = (major: number, n: number) => n < 24 ? out.push(major << 5 | n) : n < 256 ? out.push(major << 5 | 24, n) : out.push(major << 5 | 25, n >> 8, n & 255);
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
  const fail = (code: string): LedgerRefusal => ({ ok: false, code });
  function validRuns(p: LedgerProfile, runs: unknown): runs is SimRun[] {
    if (!Array.isArray(runs) || !runs.length || runs.length > p.segment || JSON.stringify(runs).length > RUNS_MAX) return false;
    let count = 0;
    for (const run of runs) {
      if (!Array.isArray(run) || run.length !== 2 || !int(run[0]) || run[0] < 1 || !Array.isArray(run[1]) ||
          run[1].length !== p.bounds.length || !run[1].every((x, i) => {
            const b = p.bounds[i];
            return b !== undefined && int(x) && x >= b[0] && x <= b[1];
          }))
        return false;
      count += run[0];
    }
    return count === p.segment;
  }
  function validContent(c: unknown): boolean {
    if (c === undefined) return true;
    if (typeof c === 'string') return SHA_RE.test(c);
    return Boolean(c && typeof c === 'object' && !Array.isArray(c) && JSON.stringify(c).length <= 1024);
  }
  function validPoint(value: unknown): value is SimPoint & { node?: string; length?: number; gzip?: boolean } {
    const point = value as Partial<SimPoint> | null | undefined;
    return Boolean(point && typeof point === 'object' && FILE_RE.test(point.file as string) && SHA_RE.test(point.digest as string) &&
      int(point.size) && point.size >= 1 && point.size <= 4194304 && validContent(point.content));
  }
  function open(app: string, origin: SimOrigin | null = null): SimState | null {
    if (!profiles[app]) return null;
    const start = origin ? origin.to : 0;
    return { start, sealed: start, base: start, open: [], idle: [], tail: [], tape: [], snaps: [], marks: [], split: null, origin };
  }
  const seated = (w: SimWindow, author: string) => (w.seats ?? []).some(s => s?.author === author);
  /** A holder that committed nothing for IDLE sealed segments has left its seat. */
  const stale = (w: SimWindow, holder: SimHolder | null | undefined) => Boolean(w.sim && holder && (holder.last ?? holder.since ?? 0) + IDLE < w.sim.sealed);

  function input(
    w: SimWindow,
    a: { seat?: number; k?: number; from?: number; runs?: SimRun[]; mark?: [number, string] } | null | undefined,
    author: string,
  ): LedgerFold {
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
    const idleAt = (s: number, kk: number, list: SimState['idle']) => list.find(r => r[0] === s && kk >= r[1] && kk < r[2]);
    let pending: SimSegment[] = sim.open.map(([kk, perSeat]) => [kk, perSeat.slice()]);
    let entry = pending.find(e => e[0] === k);
    if (entry?.[1][seat] || idleAt(seat, k, sim.idle)) return fail('wm:sim_duplicate');
    if (!entry) {
      entry = [k, Array<SimRun[] | null>(p.seats).fill(null)];
      pending = [...pending, entry].sort((x, y) => x[0] - y[0]);
    }
    entry[1][seat] = runs;
    // The seat's idle stretch before k (its segments already sealed need no word)
    const from = Math.max(since, sim.sealed);
    let idle: SimState['idle'] = from < k ? [...sim.idle, [seat, from, k]] : sim.idle;
    if (pending.length + idle.length > OPEN_MAX) return fail('wm:sim_ahead');
    // `holder` came from them
    const seats = (w.seats as (SimHolder | null)[]).slice();
    seats[seat] = { ...holder, last: Math.max(holder.last ?? -1, k) };
    // Where seat s's cover, unbroken from segment kk, ends (any seat's when s is null)
    const covered = (s: number | null, kk: number) => {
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
    idle = idle.flatMap(([s, f, t]) => t > sealed ? [[s, Math.max(f, sealed), t] as SimState['idle'][number]] : []);
    let { marks, split } = sim;
    if (Array.isArray(mark) && mark.length === 2 && int(mark[0]) && mark[0] % p.segment === 0 &&
        mark[0] > sim.start * p.segment && mark[0] <= sealed * p.segment && HEX_RE.test(mark[1])) {
      const [tick, digest] = mark;
      if (marks.some(m => m[0] === tick && m[1] !== digest) || sim.snaps.some(s => s.tick === tick && s.state !== digest))
        split = split === null ? tick : Math.min(split, tick);
      marks = [...marks, [tick, digest, seat] as SimMark].slice(-MARKS_MAX);
    }
    return { ok: true, w: { ...w, seats, sim: { ...sim, sealed, open: pending, idle, tail, marks, split } } };
  }

  /**
   * Compact the oldest inline sealed segments, those before segment `to`, into a level-0 tape file.
   */
  function tape(
    w: SimWindow,
    a: { from?: number; to?: number; point?: unknown } | null | undefined,
    author: string,
  ): LedgerFold {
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
   */
  function merge(
    w: SimWindow,
    a: { from?: number; to?: number; point?: unknown } | null | undefined,
    author: string,
  ): LedgerFold {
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
    const span = { from: from as number, to: to as number };
    const text = indexText(span.from, span.to, records), node = indexNode(point.content, records);
    if (point.digest !== sha256(text) || point.size !== text.length) return fail('wm:sim_tape_mismatch');
    if (!node || point.node !== casHash(node.bytes, node.links)) return fail('wm:sim_tape_mismatch');
    const merged = tapeRecord({ ...span, file: point.file, size: point.size, digest: point.digest, content: point.content, level, node: point.node });
    return { ok: true, w: { ...w, sim: { ...sim, tape: [...sim.tape.slice(0, i), merged, ...sim.tape.slice(j + 1)] } } };
  }

  /**
   * `write` is the operation id of the write that recorded the snapshot (its preview's fact).
   */
  function snapshot(
    w: SimWindow,
    a: { tick?: number; state?: string; point?: unknown } | null | undefined,
    author: string,
    at: number,
    write: unknown,
  ): LedgerFold {
    const p = profiles[w.appName], sim = w.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    if (!seated(w, author)) return fail('wm:sim_not_seated');
    const { tick, state, point } = a ?? {};
    if (!int(tick) || tick % p.segment || tick <= sim.start * p.segment || tick > sim.sealed * p.segment ||
        !HEX_RE.test(state ?? '') || !validPoint(point) || !int(point.length) || point.length < 1 ||
        point.length > 33554432 || typeof point.gzip !== 'boolean') return fail('wm:sim_invalid');
    if (tick <= (sim.snaps.at(-1)?.tick ?? -1)) return fail('wm:sim_stale');
    if (sim.marks.some(m => m[0] === tick && m[1] !== state)) return fail('wm:sim_mismatch');
    const snaps: SimSnapshot[] = [...sim.snaps, { tick, state: state as string, file: point.file, size: point.size, length: point.length,
      digest: point.digest, gzip: point.gzip, time: at,
      ...(point.content !== undefined && { content: point.content }),
      ...(typeof write === 'string' && write && { write }) }];
    while (snaps.length > SNAPS_MAX) {
      // Thin evenly: drop the snapshot whose neighbours are closest, never the first or the last
      let drop = 1;
      for (let i = 2; i < snaps.length - 1; i++) {
        const nextSnap = snaps[i + 1], prevSnap = snaps[i - 1], dropNext = snaps[drop + 1], dropPrev = snaps[drop - 1];
        if (nextSnap && prevSnap && dropNext && dropPrev && nextSnap.tick - prevSnap.tick < dropNext.tick - dropPrev.tick) drop = i;
      }
      snaps.splice(drop, 1);
    }
    return { ok: true, w: { ...w, sim: { ...sim, snaps } } };
  }

  /**
   * Where a fork of `src` at `tick` starts: a snapshot and the tape from it to `tick`.
   */
  function fork(src: SimWindow | null | undefined, tick: unknown): LedgerRefusal | { ok: true; origin: SimOrigin } {
    // no window reads no profile
    const p = profiles[src?.appName as string], sim = src?.sim;
    if (!p || !sim) return fail('wm:sim_missing');
    if (!int(tick) || tick % p.segment || tick < sim.start * p.segment || tick > sim.sealed * p.segment)
      return fail('wm:sim_unsealed');
    const k = tick / p.segment;
    const own = sim.snaps.filter(s => s.tick <= tick).at(-1);
    const snap = own ?? sim.origin?.snap ?? null;
    const from = own ? own.tick / p.segment : sim.origin ? sim.origin.from : 0;
    const parts: SimPart[] = [];
    let inline = 0;
    const add = (part: SimPart) => {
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
   */
  function adopt(
    app: string,
    a: { snap?: SimSnapshot | null; from?: number; to?: number; parts?: SimPart[] } | null | undefined,
  ): LedgerRefusal | { ok: true; origin: SimOrigin } {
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
   */
  function seat(
    w: SimWindow | null | undefined,
    a: { join?: boolean; client?: string; ready?: boolean; slot?: number; epoch?: number } | null | undefined,
    author: string,
    mayRelease?: boolean,
  ): LedgerRefusal | { ok: true; w: SimWindow; slot: number } {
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
      // found by its author
      if (own >= 0 && (w.seats[own] as SimHolder).client === client) return { ok: true, w, slot: own };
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
