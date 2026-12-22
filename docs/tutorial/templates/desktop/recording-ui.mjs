// Recordings in a shared simulation window: "Save recording" copies the match's sealed facts to
// the shared drive (sim-tape.mjs recordMatch), "Recordings" lists the saved ones, and the player
// plays one like a video on its own simulation worker: play, pause, speed, scrub, frame steps, and
// "Take over from here" to continue the match in a new shared window. The player always says it is
// a recording; nothing in it is live and nobody in it is here now (sim-recording.mjs).
import { simulationProfile } from '@tendriller/kit/helpers/simulation-runtime';
import { simulationData } from './app-assets.mjs';
import { announce, badge, button, openDialog, toast } from './desktop-design.mjs';
import { simulations } from './simulation-catalog.mjs';
/** @typedef {ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>} OsHandle the desktop's `os` */
/** @typedef {import('./sim-tape.mjs').PointSession} PointSession */
/** @typedef {import('./sim-tape.mjs').SimWindow} SimWindow */
/** @typedef {import('./sim-recording.mjs').Recording} Recording */
/** @typedef {import('./sim-recording.mjs').SimFrame} SimFrame */
/** @typedef {import('./simulation-view.mjs').SimApp} SimApp */
/** @typedef {import('./sim/simulation-worker.mjs').WorkerCall} WorkerCall */
/** Takes the match over at a sealed tick. @typedef {(tick: number) => unknown} TakeOver */
/** @typedef {(origin: Awaited<ReturnType<typeof adoptRecording>>) => unknown} Adopt */

import { adoptRecording, recordMatch, recordedMatch, sealedFinals, simTape } from './sim-tape.mjs';
import { releaseWorkerUrl } from './release-url.mjs';
import {
  MAX_RECORDING_BYTES, RECORDINGS_DIR, digestCheckText, readRecording, recordingClock, recordingTitle, workerPlayback,
} from './sim-recording.mjs';

const profiles = Object.fromEntries(simulations.map(spec => [spec.id, simulationProfile(/** @type {import('@tendriller/kit/helpers/simulation-runtime').SimulationSpec} which checks it */ (/** @type {unknown} */ (spec)))]));
const SPEEDS = [0.5, 1, 2, 4];

/** @returns {{ call: WorkerCall, close: () => void }} */
function simulationWorker() {
  /** @type {Worker | null} */
  let worker = null;
  let closed = false;
  /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} each op answers its own shape */
  const calls = new Map();
  let next = 0;
  const failAll = (/** @type {Error} */ error) => { for (const call of calls.values()) call.reject(error); calls.clear(); };
  const started = releaseWorkerUrl('./sim/simulation-worker.mjs', import.meta.url).then(url => {
    if (closed) return;
    worker = new Worker(url, { type: 'module' });
    worker.onmessage = ({ data }) => {
      const call = calls.get(data.id);
      if (!call) return;
      calls.delete(data.id);
      if (data.error) call.reject(Error(data.error)); else call.resolve(data.result);
    };
    worker.onerror = event => failAll(Error(event.message || 'The player stopped'));
  });
  return {
    call: (/** @type {string} */ op, /** @type {object} */ args = {}) => new Promise((resolve, reject) => {
      const id = ++next;
      calls.set(id, { resolve, reject });
      started.then(() => worker?.postMessage({ id, op, ...args })).catch(reject);
    }),
    close() { closed = true; worker?.terminate(); failAll(Error('Player closed')); },
  };
}

function paint(/** @type {HTMLCanvasElement} */ canvas, /** @type {SimFrame | null | undefined} */ frame) {
  if (!frame) return;
  if (canvas.width !== frame.width || canvas.height !== frame.height) {
    canvas.width = frame.width;
    canvas.height = frame.height;
  }
  /** @type {CanvasRenderingContext2D} only ever a 2d canvas */ (canvas.getContext('2d', { alpha: false })).putImageData(new ImageData(frame.rgba, frame.width, frame.height), 0, 0);
}

/**
 * "14 Dec, 09:30" for a recording's file name, from the time in it.
 * @param {string} name
 * @param {{ locale?: string, timeZone?: string }} [options]
 */
export function recordingFileLabel(name, { locale, timeZone } = {}) {
  const m = /-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{6}\.json$/u.exec(name);
  if (!m) return name;
  const when = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return 'Recording · ' + when.toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) });
}
const fileName = (/** @type {string} */ app, /** @type {number} */ ms) => `${app}-${new Date(ms).toISOString().replace(/[:.]/gu, '-')}-${crypto.randomUUID().slice(0, 6)}.json`;

/**
 * Save match `win` of `app` as a recording on the shared drive. Resolves to { path, recording }.
 * @param {{ os: OsHandle, session?: PointSession | null, app: SimApp, win: SimWindow, people?: string[], savedBy: string }} options
 */
export async function saveRecording({ os, session = null, app, win, people = [], savedBy }) {
  const recording = await recordMatch({ os, session, app, profile: profiles[app.id], win, people, savedBy, savedAtMs: Date.now() });
  const path = `${RECORDINGS_DIR}/${fileName(app.id, recording.savedAtMs)}`;
  await os.writeFiles([{ path, text: JSON.stringify(recording), mediaType: 'application/json', expectedVersion: 0 }]);
  return { path, recording };
}

/** The recordings of `appId` on the shared drive, newest first: [{ path, name, size }]. */
export async function listRecordings(/** @type {OsHandle} */ os, /** @type {string} */ appId) {
  const entries = await os.tree(RECORDINGS_DIR).list().catch(() => []);
  return entries.filter(e => e.kind === 'file' && e.name.startsWith(appId + '-') && e.name.endsWith('.json') && e.size <= MAX_RECORDING_BYTES)
    .sort((a, b) => b.name.localeCompare(a.name));
}

/** A recording read from the shared drive and checked (sim-recording.mjs readRecording). */
export async function loadRecording(/** @type {OsHandle} */ os, /** @type {string} */ path) {
  const text = await os.file(path).readText();
  if (text === null) throw Error('That recording is no longer on the drive.');
  if (text.length > MAX_RECORDING_BYTES) throw Error('That recording is too large to play.');
  return readRecording(JSON.parse(text), { profiles });
}

/**
 * Play `recording` (of catalog entry `app`) in a dialog. `takeOver(tick)` continues the match from
 * a sealed moment in a new shared window when this device may (null: not offered). `match` is the
 * recording's window while it is in the log: the copy is then checked against what its players
 * sealed, not only against the digests saved in it.
 * @param {{ os: OsHandle, session?: PointSession | null, app: SimApp, recording: Recording, takeOver?: TakeOver | null, match?: SimWindow | null }} options
 */
export function openRecordingPlayer({ os, session = null, app, recording, takeOver = null, match = null }) {
  const profile = profiles[app.id];
  const S = profile.segment;
  const doc = document;
  const canvas = doc.createElement('canvas');
  canvas.className = 'rec-canvas';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `${recordingTitle(recording)}. Recorded, not live.`);
  canvas.style.cssText = 'display:block;width:100%;max-height:60vh;object-fit:contain;image-rendering:pixelated;background:#000;border-radius:var(--os-radius-sm,6px)';
  const label = badge('Recording · not live', 'info', { title: 'A saved copy of a match, played back on this device. Nobody in it is here now.' });
  const who = doc.createElement('p');
  who.className = 'rec-who';
  who.textContent = (recording.people.length ? `Played by ${recording.people.join(', ')}. ` : '') + `Saved by ${recording.savedBy}.`;
  const range = Object.assign(doc.createElement('input'), { type: 'range', min: String(recording.base.tick), max: String(recording.until), step: '1', value: String(recording.base.tick) });
  range.setAttribute('aria-label', 'Recording time');
  range.style.width = '100%';
  const clock = doc.createElement('output');
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.className = 'rec-status';
  const speed = doc.createElement('select');
  speed.setAttribute('aria-label', 'Speed');
  for (const s of SPEEDS) speed.append(Object.assign(doc.createElement('option'), { value: String(s), textContent: `${s}×`, selected: s === 1 }));
  const playBtn = button('Play', { variant: 'primary', size: 'sm', onClick: () => toggle() });
  const back = button('−1 s', { size: 'sm', title: 'Back one second', onClick: () => jump(-profile.hz) });
  const fwd = button('+1 s', { size: 'sm', title: 'Forward one second', onClick: () => jump(profile.hz) });
  const takeBtn = takeOver ? button('Take over from here', { size: 'sm', title: 'Continue the match from this moment in a new shared window', onClick: () => void take() }) : null;
  const row = doc.createElement('div');
  row.style.cssText = 'display:flex;gap:var(--os-space-2,8px);align-items:center;flex-wrap:wrap;margin-top:var(--os-space-2,8px)';
  row.append(playBtn, back, fwd, speed, clock, ...(takeBtn ? [takeBtn] : []));
  const head = doc.createElement('p');
  head.append(label, ' ', recording.title);

  const { call, close: closeWorker } = simulationWorker();
  /** @type {ReturnType<typeof workerPlayback> | null} */
  let playback = null;
  let playing = false, raf = 0, closed = false, shown = recording.base.tick;
  let anchor = /** @type {{ at: number, tick: number } | null} */ (null);
  const { dialog, closed: done } = openDialog({ title: recordingTitle(recording), body: [head, who, canvas, range, row, status], label: 'Recording player' });
  dialog.classList.add('rec-player');

  const showCheck = () => {
    // Every caller runs after a seek, which needs the playback
    const result = /** @type {NonNullable<typeof playback>} */ (playback).check();
    status.textContent = digestCheckText(result, tick => recordingClock(profile, tick));
    status.dataset.check = result.against;
    if (result.mismatch) {
      status.dataset.tone = 'danger';
      if (playing) toggle();
    }
  };
  const setClock = (/** @type {number} */ tick) => {
    shown = tick;
    range.value = String(tick);
    clock.value = `${recordingClock(profile, tick - recording.base.tick)} / ${recordingClock(profile, recording.until - recording.base.tick)}`;
  };
  async function seek(/** @type {number} */ tick) {
    if (!playback) return; // still loading: its status says so
    try {
      const result = await playback.seek(tick);
      if (!result || closed) return;
      paint(canvas, result.frame);
      setClock(result.tick);
      showCheck();
    } catch (error) {
      if (!closed) status.textContent = /** @type {Error} */ (error).message;
      if (playing) toggle();
    }
  }
  function frameLoop(/** @type {number} */ now) {
    if (!playing || closed) return;
    anchor ??= { at: now, tick: shown };
    const target = Math.min(recording.until, anchor.tick + Math.floor((now - anchor.at) / 1000 * profile.hz * Number(speed.value)));
    if (target !== shown) void seek(target);
    if (target >= recording.until) { toggle(); return; }
    raf = requestAnimationFrame(frameLoop);
  }
  function toggle() {
    playing = !playing && shown < recording.until;
    playBtn.textContent = playing ? 'Pause' : 'Play';
    anchor = null;
    cancelAnimationFrame(raf);
    if (playing) raf = requestAnimationFrame(frameLoop);
  }
  function jump(/** @type {number} */ delta) {
    if (playing) toggle();
    void seek(shown + delta);
  }
  async function take() {
    // A match is taken over at a sealed segment boundary: the newest at or before this moment
    const tick = Math.max(recording.base.tick + S, Math.floor(shown / S) * S);
    if (playing) toggle();
    // Only the take-over button calls this, and it is made only with a `takeOver`
    const takeover = /** @type {HTMLButtonElement} */ (takeBtn);
    takeover.disabled = true;
    try {
      await /** @type {TakeOver} */ (takeOver)(tick);
      toast(`Took over the match from ${recordingClock(profile, tick - recording.base.tick)} in a new window`, { tone: 'ok' });
      dialog.close('took-over');
    } catch (error) {
      status.textContent = /** @type {Error} */ (error).message;
    } finally { takeover.disabled = false; }
  }
  range.addEventListener('input', () => { if (playing) toggle(); void seek(Number(range.value)); });
  speed.addEventListener('change', () => { anchor = null; });
  dialog.addEventListener('keydown', event => {
    if (event.target === speed || event.target === range) return;
    if (event.key === ' ' || event.key === 'k') { event.preventDefault(); toggle(); }
    else if (event.key === 'ArrowLeft' || event.key === 'j') { event.preventDefault(); jump(-profile.hz); }
    else if (event.key === 'ArrowRight' || event.key === 'l') { event.preventDefault(); jump(profile.hz); }
  });
  void done.then(() => { closed = true; playing = false; cancelAnimationFrame(raf); closeWorker(); });

  status.textContent = 'Loading the recording…';
  setClock(recording.base.tick);
  void (async () => {
    try {
      const spec = /** @type {(typeof simulations)[number]} a simulation app is in the catalog */ (simulations.find(s => s.id === app.id));
      const { bytes } = await simulationData(app, text => { if (!closed) status.textContent = text; });
      const state = recording.base.point ? await simTape(os, S, session).snapshotBytes(recording.base.point) : null;
      if (closed) return;
      playback = workerPlayback({ call, spec: /** @type {import('./sim/simulation-worker.mjs').EngineSpec} checked when the profiles were made */ (/** @type {unknown} */ (spec)), bytes, recording, state, sealed: match?.sim ? sealedFinals(match.sim) : null });
      await seek(recording.base.tick + 1);
      announce(`Playing a recording: ${recording.title}. Space plays and pauses.`);
    } catch (error) {
      if (!closed) status.textContent = `This recording cannot be played here: ${/** @type {Error} */ (error).message}`;
    }
  })();
  return { dialog, closed: done };
}

/**
 * The "Save recording" and "Recordings" buttons for a simulation window. `current()` is the
 * window now; `fork(tick)` takes over the window's match at a sealed tick; `adopt(origin)` opens a
 * new match from a recording (the window manager's `recording` input); `canWrite()`, `people()`
 * the players' names, `savedBy()` this visitor's name, `windowOf(id)` another window's record in the
 * log's window list (a recording of it is held to its sealed digests while it is there).
 * @param {{ os: OsHandle, session?: PointSession | null, app: SimApp, current: () => SimWindow, fork: TakeOver, adopt?: Adopt | null, canWrite: () => boolean, people?: () => string[], savedBy?: () => string, windowOf?: (id: string) => import('./desktop-store.mjs').DesktopWindow | null | undefined }} options
 */
export function recordingButtons({ os, session = null, app, current, fork, adopt = null, canWrite, people = () => [], savedBy = () => 'Someone', windowOf = () => null }) {
  const save = button('Save recording', { size: 'sm', title: 'Save this match so far, so anyone can play it back and take it over' });
  const list = button('Recordings', { size: 'sm', title: 'Play saved matches back' });
  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      const { path, recording } = await saveRecording({ os, session, app, win: current(), people: people(), savedBy: savedBy() });
      toast(`Saved ${recordingClock(profiles[app.id], recording.until - recording.base.tick)} of this match as a recording`, {
        tone: 'ok', action: { text: 'Play', onClick: () => openRecordingPlayer({ os, session, app, recording, takeOver: takeOverFor(recording), match: matchOf(recording) }) },
      });
      announce('Recording saved to ' + path);
    } catch (error) { toast(/** @type {Error} */ (error).message, { tone: 'warn' }); }
    finally { save.disabled = !canWrite(); }
  });
  // A recording is checked against its match's ledger while its window is in the log, this one or
  // another still open (`windowOf`); one whose match is not there is held only to the digests saved in it
  const matchOf = (/** @type {Recording} */ recording) => recordedMatch(recording, { current, windowOf, appId: app.id });
  // Taking over a recording of this window forks its match; any other recording's match continues
  // in a new window from the recording's own inputs, staged on the drive
  const takeOverFor = (/** @type {Recording} */ recording) => {
    if (!canWrite()) return null;
    if (recording.windowId === current().id) return (/** @type {number} */ tick) => fork(tick);
    return adopt && (async (/** @type {number} */ tick) => adopt(await adoptRecording({ os, session, profile: profiles[app.id], recording, tick })));
  };
  list.addEventListener('click', async () => {
    const files = await listRecordings(os, app.id);
    const items = (/** @type {Document} */ doc) => {
      if (!files.length) return [Object.assign(doc.createElement('p'), { textContent: 'No recordings of this app yet. Play a little, then choose Save recording.' })];
      const ul = doc.createElement('ul');
      ul.className = 'rec-list';
      for (const file of files) {
        const li = doc.createElement('li');
        const open = button(recordingFileLabel(file.name), { variant: 'ghost', size: 'sm', onClick: async () => {
          try {
            const recording = await loadRecording(os, file.path);
            dialog.close('open');
            openRecordingPlayer({ os, session, app, recording, takeOver: takeOverFor(recording), match: matchOf(recording) });
          } catch (error) { toast(/** @type {Error} */ (error).message, { tone: 'warn' }); }
        } });
        li.append(open);
        ul.append(li);
      }
      return [ul];
    };
    const { dialog } = openDialog({ title: `Recordings of ${app.title}`, body: items(document) });
  });
  const refresh = () => { save.disabled = !canWrite(); };
  refresh();
  return { save, list, refresh };
}
