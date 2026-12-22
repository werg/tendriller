// Reading a shared simulation's match from the log and the drive: its sealed segments (inline in
// the window's record, or compacted into tape files), its snapshots, and the earliest start a
// complete copy can begin from. The same reads the simulation window makes for its timeline
// (simulation-view.mjs); a recording (sim-recording.mjs) copies a match through them, `recordMatch`.
import { foldSegments, simulationLedger } from '@tendriller/kit/helpers/simulation-runtime';
import { decodePoint, fingerprint } from './app-saves.mjs';
import { putContentBlob, readChunks } from './shared-points.mjs';
import { captureRecording } from './sim-recording.mjs';

// A match as the log folds it: the kit's ledger shapes (simulation-runtime `simulationLedger`)
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimRun[]} InputRuns one seat's inputs, run-length encoded */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimSegment} Segment segment `k`, one entry per seat */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimPoint} StoredFile */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').TapeRecord} TapeRecord segments [from, to) in a file */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimPart} TapePart a tape file, or segments inline */
/** @typedef {StoredFile & { length: number, gzip: boolean }} StatePoint a stored engine state */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimSnapshot} SimSnapshot */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimOrigin} SimOrigin what a fork or takeover starts from */
/** @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimState} Sim */
/** A place in a match, as the log holds it. @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimHolder} SimSeat */
/** @typedef {import('./shared-points.mjs').PointSession} PointSession */
/** @typedef {import('./sim-recording.mjs').SimProfile} SimProfile */
/** @typedef {import('./sim-recording.mjs').Recording} Recording */
/** A simulation window of the `wm` topic. @typedef {import('./desktop-store.mjs').DesktopWindow & { appName: string, sim: Sim, seats: (SimSeat | null)[], order: number, epoch: number }} SimWindow */
/** @typedef {ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>} OsHandle the desktop's `os` */

const { tapeText, indexNode } = simulationLedger({}, null);
const int = Number.isSafeInteger;

/** Readers over `os` (and optional `session` for CAS-backed points) for matches with segment length `S`. */
export function simTape(/** @type {OsHandle | null} */ _os, /** @type {number} */ S, /** @type {PointSession | null} */ session = null) {
  /** @type {Map<string, Promise<unknown[]>>} segments or (level > 0) records, checked below */
  const files = new Map();
  /** A tape file's parsed contents, checked against its record's digest and range. */
  function readFile(/** @type {TapeRecord} */ record) {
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
      } else if (items.some((/** @type {Segment} */ [k], i) => !int(k) || k < from || k >= to || (i && k <= items[i - 1][0]))) {
        throw Error('A tape file does not match its record');
      }
      return items;
    })());
    const job = /** @type {Promise<unknown[]>} */ (files.get(record.file)); // set just above
    job.catch(() => files.delete(record.file));
    return job;
  }
  /** The sealed segments with inputs, [k, perSeat], that tape `record` holds in [from, to). */
  async function readTape(/** @type {TapeRecord} */ record, from = record.from, to = record.to) {
    const items = await readFile(record);
    if (!record.level) return /** @type {Segment[]} */ (items).filter(([k]) => k >= from && k < to);
    /** @type {Segment[]} */
    const out = [];
    for (const child of /** @type {TapeRecord[]} */ (items)) if (child.to > from && child.from < to) out.push(...await readTape(child, from, to));
    return out;
  }
  /** Sealed segments [k, perSeat] from segment `from` up to tick `until` (idle segments are absent). */
  async function segmentsFrom(/** @type {Sim} */ sim, /** @type {number} */ from, until = Infinity) {
    /** @type {TapePart[]} */
    const parts = [...(from < sim.start ? sim.origin?.parts ?? [] : []), ...sim.tape];
    const to = Math.ceil(until / S), out = /** @type {Segment[]} */ ([]);
    for (const part of parts) {
      if (part.to <= from || part.from >= to) continue;
      out.push(...(part.segs ?? await readTape(/** @type {TapeRecord} a part without inline segments names a file */ (part), from, to)));
    }
    out.push(...foldSegments(sim));
    return out.filter(([k]) => k >= from && k * S < until);
  }
  const snapshotBytes = async (/** @type {StatePoint} */ snap) => decodePoint(await readChunks(snap, session), snap);
  /**
   * Where a complete copy of the match starts: its own start, or the snapshot it was taken over
   * from (the ledger keeps every tape record, and a fork keeps its source's parts).
   * `{ snap, from, tick }`, `snap` null for the engine's fresh state.
   */
  function earliestBase(/** @type {Sim} */ sim) {
    const from = sim.origin ? sim.origin.from : 0;
    return { snap: sim.origin?.snap ?? null, from, tick: from * S };
  }
  return Object.freeze({ readTape, segmentsFrom, snapshotBytes, earliestBase });
}

/**
 * The boundary digests a match sealed: its snapshots' states and its players' marks, at ticks
 * where they all agree (a tick where replicas disagree has no trusted digest).
 */
export function sealedFinals(/** @type {Pick<Sim, 'snaps' | 'marks'>} */ sim) {
  /** @type {Map<number, string | null>} */
  const at = new Map();
  for (const [tick, digest] of [...sim.snaps.map(s => /** @type {const} */ ([s.tick, s.state])), ...sim.marks.map(m => /** @type {const} */ ([m[0], m[1]]))]) {
    at.set(tick, at.has(tick) && at.get(tick) !== digest ? null : digest);
  }
  return /** @type {[number, string][]} */ ([...at].filter(([, d]) => d !== null)).sort((a, b) => a[0] - b[0]);
}

/**
 * The window whose sealed digests hold `recording` to its match (`sealedFinals(window.sim)`), or null
 * when the match is not in the log here and the copy can only agree with itself. `current()` is the
 * window being shown; `windowOf(id)` the shared window with that id in the log's window list (a record
 * already read: nothing is hydrated for the look-up), null when it is closed or never was here.
 * The window must be a match of `appId`: a recording is never held to another app's ledger.
 * @param {{ windowId?: string | null }} recording
 * @param {{ current?: () => SimWindow | null | undefined, windowOf?: (id: string) => import('./desktop-store.mjs').DesktopWindow | null | undefined, appId?: string }} [where]
 * @returns {SimWindow | null}
 */
export function recordedMatch(recording, { current = () => null, windowOf = () => null, appId = undefined } = {}) {
  const here = current();
  if (here && recording.windowId === here.id) return here;
  const other = recording.windowId ? windowOf(recording.windowId) : null;
  return other?.sim && other.id === recording.windowId && other.appName === appId ? /** @type {SimWindow} */ (other) : null;
}

/**
 * What Verify found for a rebuilt stretch: `replayed` is the separate engine's final digests
 * ([[tick, digest]]), `expected` the digests to hold it to ([[tick, digest, whose]]: the match's
 * snapshots and marks, this replica's own). Only ticks both name are compared; a stretch where
 * none is compared verified nothing. Returns { outcome: 'verified' | 'mismatch' | 'nothing',
 * compared, wrong } with `wrong` the first [tick, digest, whose] that differs, else null.
 */
export function stretchCheck(/** @type {[tick: number, digest: string][]} */ replayed, /** @type {[tick: number, digest: string, whose?: string][]} */ expected) {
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
/** @param {{ os: OsHandle | null, session?: PointSession | null, app: import('./sim-recording.mjs').RecordedApp, profile: SimProfile, win: SimWindow, people?: string[], savedBy?: string, savedAtMs?: number }} options */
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
export async function linkTapes(/** @type {{ extensions: { call(name: string, args: unknown[]): Promise<unknown> } }} */ session, /** @type {unknown} */ content, /** @type {TapeRecord[]} */ records) {
  const node = indexNode(/** @type {import('@tendriller/kit/helpers/simulation-runtime').ContentRef | undefined} checked by indexNode */ (content), records);
  if (!node) throw Error('A tape to merge has no content reference.');
  return /** @type {Promise<string>} the linked node's hash */ (session.extensions.call('content.link', [node.bytes, node.links]));
}

/**
 * Stage the sealed segments with inputs in [from, to), [k, perSeat] ascending, as a tape in Chronolog CAS.
 */
export async function stageTape(/** @type {OsHandle | null} */ _os, /** @type {number} */ from, /** @type {number} */ to, /** @type {Segment[]} */ segments, /** @type {PointSession | null} */ session = null) {
  const text = tapeText(from, to, segments);
  const bytes = new TextEncoder().encode(text);
  const file = 'rec-' + crypto.randomUUID();
  const store = /** @type {PointSession} */ (session); // putContentBlob refuses a missing one
  const content = await putContentBlob(store, bytes);
  if ((store.content.unpublished ?? 0) > 0 && typeof store.sync === 'function') void store.sync().catch(() => {});
  return { from, to, file, size: bytes.length, digest: await fingerprint(bytes), content };
}

/**
 * Where a new match continues `recording` at segment boundary `tick` (sim-recording.mjs), for the
 * window manager's `recording` input (simulationLedger adopt): its start snapshot, and its inputs up
 * to `tick` staged as a tape file.
 */
/** @param {{ os: OsHandle | null, session?: PointSession | null, profile: SimProfile, recording: Recording, tick: number }} options */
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
