// Reading a shared simulation's match from the log and the drive: its sealed segments (inline in
// the window's record, or compacted into tape files), its snapshots, and the earliest start a
// complete copy can begin from. The same reads the simulation window makes for its timeline
// (simulation-view.mjs); a recording (sim-recording.mjs) copies a match through them, `recordMatch`.
import { foldSegments, simulationLedger } from '@tendriller/kit/helpers/simulation-runtime';
import { decodePoint, fingerprint } from './app-saves.mjs';
import { putContentBlob, readChunks } from './shared-points.mjs';
import { captureRecording } from './sim-recording.mjs';

const { tapeText, indexNode } = simulationLedger({}, null);
const int = Number.isSafeInteger;

/** Readers over `os` (and optional `session` for CAS-backed points) for matches with segment length `S`. */
export function simTape(_os, S, session = null) {
  const files = new Map();
  /** A tape file's parsed contents, checked against its record's digest and range. */
  function readFile(record) {
    if (!files.has(record.file)) files.set(record.file, (async () => {
      const bytes = new Uint8Array(await (await readChunks(record, session)).arrayBuffer());
      if ((await fingerprint(bytes)) !== record.digest) throw Error('A tape file does not match its digest');
      const [kind, from, to, items] = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      const level = record.level ?? 0;
      if (kind !== (level ? 'chronolog-sim-tape-index/v1' : 'chronolog-sim-tape/v2') || from !== record.from ||
          to !== record.to || !Array.isArray(items)) throw Error('A tape file does not match its record');
      if (level) {
        // The records it merged: consecutive, covering [from, to), each a level below at most
        let at = from;
        for (const child of items) {
          if (!child || child.from !== at || !int(child.to) || child.to <= at || (child.level ?? 0) >= level)
            throw Error('A merged tape does not cover its range');
          at = child.to;
        }
        if (at !== to) throw Error('A merged tape does not cover its range');
      } else if (items.some(([k], i) => !int(k) || k < from || k >= to || (i && k <= items[i - 1][0]))) {
        throw Error('A tape file does not match its record');
      }
      return items;
    })());
    const job = files.get(record.file);
    job.catch(() => files.delete(record.file));
    return job;
  }
  /** The sealed segments with inputs, [k, perSeat], that tape `record` holds in [from, to). */
  async function readTape(record, from = record.from, to = record.to) {
    const items = await readFile(record);
    if (!record.level) return items.filter(([k]) => k >= from && k < to);
    const out = [];
    for (const child of items) if (child.to > from && child.from < to) out.push(...await readTape(child, from, to));
    return out;
  }
  /** Sealed segments [k, perSeat] from segment `from` up to tick `until` (idle segments are absent). */
  async function segmentsFrom(sim, from, until = Infinity) {
    const parts = [...(from < sim.start ? sim.origin?.parts ?? [] : []), ...sim.tape];
    const to = Math.ceil(until / S), out = [];
    for (const part of parts) {
      if (part.to <= from || part.from >= to) continue;
      out.push(...(part.segs ?? await readTape(part, from, to)));
    }
    out.push(...foldSegments(sim));
    return out.filter(([k]) => k >= from && k * S < until);
  }
  const snapshotBytes = async snap => decodePoint(await readChunks(snap, session), snap);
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
 * The window whose sealed digests hold `recording` to its match (`sealedFinals(window.sim)`), or null
 * when the match is not in the log here and the copy can only agree with itself. `current()` is the
 * window being shown; `windowOf(id)` the shared window with that id in the log's window list (a record
 * already read: nothing is hydrated for the look-up), null when it is closed or never was here.
 * The window must be a match of `appId`: a recording is never held to another app's ledger.
 * @param {{ windowId?: string }} recording
 * @param {{ current?: () => any, windowOf?: (id: string) => any, appId?: string }} [where]
 * @returns {any}
 */
export function recordedMatch(recording, { current = () => null, windowOf = () => null, appId = undefined } = {}) {
  const here = current();
  if (here && recording.windowId === here.id) return here;
  const other = windowOf(recording.windowId);
  return other?.sim && other.id === recording.windowId && other.appName === appId ? other : null;
}

/**
 * What Verify found for a rebuilt stretch: `replayed` is the separate engine's final digests
 * ([[tick, digest]]), `expected` the digests to hold it to ([[tick, digest, whose]]: the match's
 * snapshots and marks, this replica's own). Only ticks both name are compared; a stretch where
 * none is compared verified nothing. Returns { outcome: 'verified' | 'mismatch' | 'nothing',
 * compared, wrong } with `wrong` the first [tick, digest, whose] that differs, else null.
 */
export function stretchCheck(replayed, expected) {
  const got = new Map(replayed);
  const compared = expected.filter(([t]) => got.has(t));
  const wrong = compared.find(([t, d]) => got.get(t) !== d) ?? null;
  return Object.freeze({ outcome: wrong ? 'mismatch' : compared.length ? 'verified' : 'nothing', compared: compared.length, wrong });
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
 * Put the CAS node of a merged tape whose index file is `content` and which merges `records`
 * (simulationLedger indexNode) through the page's owner (`content.link`): it links the index file
 * and what retains each record, so whatever retains it retains every tape below it. Public: it
 * holds a fixed tag and links, nothing private. Resolves to its hash, the merge's `point.node`.
 */
export async function linkTapes(session, content, records) {
  const node = indexNode(content, records);
  if (!node) throw Error('A tape to merge has no content reference.');
  return session.extensions.call('content.link', [node.bytes, node.links]);
}

/**
 * Stage the sealed segments with inputs in [from, to), [k, perSeat] ascending, as a tape in Chronolog CAS.
 */
export async function stageTape(_os, from, to, segments, session = null) {
  const text = tapeText(from, to, segments);
  const bytes = new TextEncoder().encode(text);
  const file = 'rec-' + crypto.randomUUID();
  const content = await putContentBlob(session, bytes);
  if (session.content.unpublished > 0 && typeof session.sync === 'function') void session.sync().catch(() => {});
  return { from, to, file, size: bytes.length, digest: await fingerprint(bytes), content };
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
  const segments = recording.segments.filter(([k]) => k >= from && k < to)
    .filter(([, perSeat]) => perSeat.some(Boolean)).sort((a, b) => a[0] - b[0]);
  const part = await stageTape(os, from, to, segments, session);
  const snap = recording.base.point ? { tick: recording.base.tick, state: recording.base.digest, ...recording.base.point } : null;
  return { snap, from, to, parts: [part] };
}
