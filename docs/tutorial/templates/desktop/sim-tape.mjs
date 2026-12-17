// Reading a shared simulation's match from the log and the drive: its sealed segments (inline in
// the window's record, or compacted into tape files), its snapshots, and the earliest start a
// complete copy can begin from. The same reads the simulation window makes for its timeline
// (simulation-view.mjs); a recording (sim-recording.mjs) copies a match through them, `recordMatch`.
import { foldSegments, simulationLedger } from '@tendriller/kit/helpers/simulation-runtime';
import { decodePoint, fingerprint } from './app-saves.mjs';
import { putContentBlob, readChunks } from './shared-points.mjs';
import { captureRecording } from './sim-recording.mjs';

const { tapeText } = simulationLedger({}, null);
// Staged files are immutable chunks read back by readChunks (shared-points.mjs uses the same)
const CHUNK = 28 * 1024;
const chunkPath = (file, i) => '/shared/.gui-' + file + '-' + i;

/** Readers over `os` (and optional `session` for CAS-backed points) for matches with segment length `S`. */
export function simTape(os, S, session = null) {
  const tapes = new Map();
  async function readTape(record) {
    if (!tapes.has(record.file)) tapes.set(record.file, (async () => {
      const bytes = new Uint8Array(await (await readChunks(os, record, record.size, session)).arrayBuffer());
      if ((await fingerprint(bytes)) !== record.digest) throw Error('A tape file does not match its digest');
      const [kind, from, segments] = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (kind !== 'chronolog-sim-tape/v1' || from !== record.from || segments.length !== record.to - record.from)
        throw Error('A tape file does not match its record');
      return segments.map((perSeat, i) => [from + i, perSeat]);
    })());
    const job = tapes.get(record.file);
    job.catch(() => tapes.delete(record.file));
    return job;
  }
  /** Sealed segments [k, perSeat] from segment `from` up to tick `until`. */
  async function segmentsFrom(sim, from, until = Infinity) {
    const parts = [...(from < sim.start ? sim.origin?.parts ?? [] : []), ...sim.tape];
    const out = [];
    for (const part of parts) {
      if (part.to <= from || part.from * S >= until) continue;
      out.push(...(part.segs ? part.segs.map((perSeat, i) => [part.from + i, perSeat]) : await readTape(part)));
    }
    out.push(...foldSegments(sim));
    return out.filter(([k]) => k >= from && k * S < until);
  }
  const snapshotBytes = async snap => decodePoint(await readChunks(os, snap, snap.size, session), snap);
  /**
   * Where a complete copy of the match starts: its own start, or the snapshot it was taken over
   * from (the ledger keeps every tape record, and a fork keeps its source's parts).
   * `{ snap, from, tick }`, `snap` null for the engine's fresh state.
   */
  function earliestBase(sim) {
    const from = sim.origin ? sim.origin.from : 0;
    return { snap: sim.origin?.snap ?? null, from, tick: from * S };
  }
  return Object.freeze({ readTape, segmentsFrom, snapshotBytes, earliestBase });
}

/**
 * The boundary digests a match sealed: its snapshots' states and its players' marks, at ticks
 * where they all agree (a tick where replicas disagree has no trusted digest).
 */
export function sealedFinals(sim) {
  const at = new Map();
  for (const [tick, digest] of [...sim.snaps.map(s => [s.tick, s.state]), ...sim.marks.map(m => [m[0], m[1]])]) {
    at.set(tick, at.has(tick) && at.get(tick) !== digest ? null : digest);
  }
  return [...at].filter(([, d]) => d !== null).sort((a, b) => a[0] - b[0]);
}

/**
 * Save match `win` (a simulation window) as a recording, from the earliest moment a complete copy
 * can start at up to its newest sealed tick (or the tick where its replicas disagree). Reads its
 * tape files; the start snapshot stays on the drive and is referenced.
 */
export async function recordMatch({ os, session = null, app, profile, win, people = [], savedBy, savedAtMs }) {
  const S = profile.segment, sim = win.sim;
  const tape = simTape(os, S, session);
  const base = tape.earliestBase(sim);
  const until = Math.min(sim.sealed * S, sim.split ?? Infinity);
  if (until <= base.tick) throw Error('Nothing sealed to record yet: play a little longer.');
  const segments = await tape.segmentsFrom(sim, base.from, until);
  const point = base.snap ? {
    file: base.snap.file, size: base.snap.size, length: base.snap.length, digest: base.snap.digest, gzip: base.snap.gzip,
    ...(base.snap.content !== undefined && { content: base.snap.content }),
  } : null;
  return captureRecording({ app, profile, windowId: win.id, base: { tick: base.tick, digest: base.snap?.state ?? null, point },
    segments, until, finals: sealedFinals(sim), people, savedBy, savedAtMs });
}

/**
 * Stage sealed segments `segments` (from segment `from`, one per segment) in Chronolog CAS when
 * `session.content.put` is available, falling back to legacy VFS chunks otherwise.
 */
export async function stageTape(os, from, segments, session = null) {
  const text = tapeText(from, segments);
  const bytes = new TextEncoder().encode(text);
  const file = 'rec-' + crypto.randomUUID();
  if (typeof session?.content?.put === 'function') {
    const content = await putContentBlob(session, bytes);
    if (session.content.unpublished > 0 && typeof session.sync === 'function') void session.sync().catch(() => {});
    return { from, to: from + segments.length, file, size: bytes.length, digest: await fingerprint(bytes), content };
  }
  const entries = [];
  for (let i = 0; i * CHUNK < bytes.length; i++) entries.push({ path: chunkPath(file, i), bytes: bytes.slice(i * CHUNK, (i + 1) * CHUNK), expectedVersion: 0 });
  await os.writeFiles(entries);
  return { from, to: from + segments.length, file, size: bytes.length, digest: await fingerprint(bytes) };
}

/**
 * Where a new match continues `recording` at segment boundary `tick` (sim-recording.mjs), for the
 * window manager's `recording` input (simulationLedger adopt): its start snapshot, and its inputs up
 * to `tick` staged as a tape file.
 */
export async function adoptRecording({ os, session = null, profile, recording, tick }) {
  const S = profile.segment;
  if (!Number.isSafeInteger(tick) || tick % S || tick <= recording.base.tick || tick > recording.until) {
    throw Error('Play a little further first: a match is taken over at the end of a sealed stretch.');
  }
  const from = recording.base.tick / S, to = tick / S;
  const byK = new Map(recording.segments);
  const segments = Array.from({ length: to - from }, (_, i) => byK.get(from + i) ?? Array(profile.seats).fill(null));
  const part = await stageTape(os, from, segments, session);
  const snap = recording.base.point ? { tick: recording.base.tick, state: recording.base.digest, ...recording.base.point } : null;
  return { snap, from, to, parts: [part] };
}
