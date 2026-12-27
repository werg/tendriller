// A game played again from the log (live-games.ts): every stretch of a run is there with its
// inputs, so the process runs them again in a Worker of this page, from the checkpoint before the
// stretch, and comes to the same game. That is how a match is watched later, scrubbed, checked and
// taken over at any tick; nothing is recorded beside the log.
import { button } from './desktop-design.ts';
import { gameWorkerUrl, type LiveCall } from './live-client.ts';
import type { LiveGame } from './live-games.ts';
import type { GamePlace, LivePicture, Stretch } from './live-runs.ts';
import type { ReplayAnswer, ReplayAsk, ReplayContent } from './live-game-worker.ts';

type Rows = Stretch['runs'];

/** What another game goes on from: a checkpoint in the log, and what was played after it. */
export interface GameMoment {
  readonly checkpointRoot: string;
  readonly from: number;
  readonly runs: Rows;
  /** The game's digest after them. */
  readonly digest: string;
}

/** The rows of a stretch from tick `from`, between the ticks `a` and `b`. */
export function rowsBetween(runs: Rows, from: number, a: number, b: number): Rows {
  const out: (readonly [number, readonly string[]])[] = [];
  let at = from;
  for (const [count, row] of runs) {
    const take = Math.min(at + count, b) - Math.max(at, a);
    if (take > 0) out.push([take, row]);
    at += count;
  }
  return out;
}

/** The stretch that goes over tick `tick`, or starts there. */
export const stretchAt = (stretches: readonly Stretch[], tick: number): Stretch | null =>
  stretches.find(s => s.from < tick && tick <= s.to) ?? stretches.find(s => s.from === tick) ?? null;

/** "1:05" */
export const gameClock = (ticks: number, hz: number): string => {
  const seconds = Math.max(0, Math.floor(ticks / hz));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** Runs stretches of the game at `place` again. One question at a time. */
export function gameReplay({ call, place, game }: { call: LiveCall; place: GamePlace; game: LiveGame }) {
  let worker: Promise<Worker> | null = null, closed = false, asked = 0;
  const waiting = new Map<number, { done: (value: ReplayAnswer) => void; failed: (error: Error) => void }>();
  const fail = (message: string) => { for (const { failed } of waiting.values()) failed(new Error(message)); waiting.clear(); };
  const started = () => (worker ??= gameWorkerUrl().then(url => {
    const made = new Worker(url, { type: 'module' });
    if (closed) made.terminate();
    made.onerror = event => fail(event.message || 'The replay stopped.');
    made.onmessage = ({ data }: MessageEvent<Partial<ReplayContent> & { replayed?: number; value?: ReplayAnswer; error?: string }>) => {
      if (typeof data.content === 'number') {
        const { content: given, hash, partition } = data as ReplayContent;
        void call('content', { place, hash, partition }).catch(() => null).then(bytes => made.postMessage({ given, bytes }));
        return;
      }
      const wait = waiting.get(data.replayed ?? -1);
      waiting.delete(data.replayed ?? -1);
      if (typeof data.error === 'string') wait?.failed(new Error(data.error));
      else wait?.done(data.value as ReplayAnswer);
    };
    return made;
  }));
  const ask = async (what: Omit<Extract<ReplayAsk, { op: 'load' }>, 'replay'> | Omit<Extract<ReplayAsk, { op: 'run' }>, 'replay'> | Omit<Extract<ReplayAsk, { op: 'back' }>, 'replay'>): Promise<ReplayAnswer> => {
    const to = await started();
    if (closed) throw new Error('The replay is closed.');
    const replay = ++asked;
    return new Promise((done, failed) => { waiting.set(replay, { done, failed }); to.postMessage({ replay, ...what }); });
  };

  let stretches: readonly Stretch[] = [], here: ReplayAnswer | null = null;
  let checked = 0, mismatch: number | null = null;
  let turn: Promise<unknown> = Promise.resolve();
  const step = game.pace.hz * 3;

  async function go(tick: number): Promise<ReplayAnswer> {
    const target = stretchAt(stretches, tick);
    if (!target) throw new Error('This moment is not in the log.');
    const inside = here !== null && here.tick <= tick && here.tick >= target.from;
    if (!inside) {
      const back = here?.kept.filter(t => t >= target.from && t <= tick).at(-1);
      if (back !== undefined) here = await ask({ op: 'back', tick: back });
      else {
        const { proc, partition } = await call('before', { place, stretch: { root: target.root, before: target.before, from: target.from } });
        here = await ask({ op: 'load', proc, partition, tick: target.from, seats: game.seats });
      }
    }
    // Some ticks on the way are kept, so scrubbing back is short
    while (here !== null && here.tick < tick) {
      const at: number = here.tick, to = Math.min(tick, at - (at % step) + step);
      here = await ask({ op: 'run', rows: rowsBetween(target.runs, target.from, at, to), keep: to % step === 0 || to === target.to });
      if (here.tick === target.to) {
        checked++;
        if (here.digest !== target.digest.split(' ')[0]) mismatch ??= target.to;
      }
    }
    return here as ReplayAnswer;
  }

  return {
    get stretches() { return stretches; },
    /** How many ends of stretches were compared with what the log says, and the first that differed. */
    get check() { return { checked, mismatch }; },
    /** Take the log's stretches as they are now. */
    async load(): Promise<readonly Stretch[]> { return stretches = await call('stretches', { place }); },
    /** The game at `tick`. */
    seek(tick: number): Promise<ReplayAnswer> {
      const next = turn.then(() => go(tick));
      turn = next.catch(() => { here = null; });
      return next;
    },
    /** What a new game goes on from at `tick`. */
    async moment(tick: number): Promise<GameMoment> {
      const target = stretchAt(stretches, tick), at = await this.seek(tick);
      if (!target) throw new Error('This moment is not in the log.');
      const { proc } = await call('before', { place, stretch: { root: target.root, before: target.before, from: target.from } });
      return { checkpointRoot: proc.checkpointRoot as string, from: target.from, runs: rowsBetween(target.runs, target.from, target.from, tick), digest: at.digest };
    },
    close(): void {
      closed = true;
      void worker?.then(made => made.terminate());
      fail('The replay is closed.');
    },
  };
}

export interface TimelineOptions {
  readonly host: HTMLElement;
  readonly call: LiveCall;
  readonly game: LiveGame;
  readonly paint: (picture: LivePicture) => void;
  readonly report: (error: unknown) => void;
  /** Continue as a new game (null: may not). */
  readonly takeOver: (moment: GameMoment) => Promise<unknown>;
  readonly canWrite: () => boolean;
  readonly thumb: (canvas: HTMLCanvasElement, frame: Stretch['frame']) => void;
  readonly onSeek?: (tick: number, digest: string) => void;
  readonly onClose: () => void;
}

const SPEEDS = [0.5, 1, 2, 4];

/** The timeline under a game: play, scrub and take over, on the game at the place it is opened with. */
export function mountTimeline({ host, call, game, paint, report, takeOver, canWrite, thumb, onSeek, onClose }: TimelineOptions) {
  const { hz } = game.pace;
  host.innerHTML = `
    <div class="sim-thumbs"></div>
    <span class="sim-past" hidden></span>
    <button type="button" data-sim="replay" title="Play from here (Space)">Play</button>
    <button type="button" data-sim="back" title="Back one second">−1 s</button>
    <button type="button" data-sim="forward" title="Forward one second">+1 s</button>
    <select data-sim="replay-speed" aria-label="Speed">${SPEEDS.map(s => `<option value="${s}"${s === 1 ? ' selected' : ''}>${s}×</option>`).join('')}</select>
    <input type="range" min="0" max="0" step="1" aria-label="Match time">
    <span class="sim-at"></span>`;
  const q = <T extends HTMLElement>(s: string) => host.querySelector(s) as T;
  const range = q<HTMLInputElement>('input'), play = q<HTMLButtonElement>('[data-sim=replay]'), speed = q<HTMLSelectElement>('select');
  const take = button('Take over from here', { title: 'Continue the game from this moment in a new window' });
  take.dataset.sim = 'takeover';
  const live = button('Back to live');
  live.dataset.sim = 'live';
  host.append(take, live);

  let replay: ReturnType<typeof gameReplay> | null = null, shown = 0, wanted: number | null = null, seeking = false;
  let playing = false, raf = 0, anchor: { at: number; tick: number } | null = null;
  const first = () => replay?.stretches[0]?.from ?? 0, last = () => replay?.stretches.at(-1)?.to ?? 0;
  const setClock = (tick: number) => {
    shown = tick;
    range.value = String(tick);
    q('.sim-at').textContent = `${gameClock(tick - first(), hz)} / ${gameClock(last() - first(), hz)}`;
  };
  // Only the newest wish counts while one is on its way
  async function seek(tick: number) {
    wanted = Math.max(first(), Math.min(last(), tick));
    if (seeking) return;
    seeking = true;
    const on = replay;
    try {
      while (on !== null && on === replay && wanted !== null) {
        const next = wanted;
        wanted = null;
        const at = await on.seek(next);
        if (on !== replay) return;
        if (at.picture) paint(at.picture);
        setClock(at.tick);
        onSeek?.(at.tick, at.digest);
      }
    } catch (error) {
      if (on === replay) { stop(); report(error); }
    } finally { seeking = false; }
  }
  const stop = () => { playing = false; play.textContent = 'Play'; cancelAnimationFrame(raf); };
  function frame(now: number) {
    if (!playing) return;
    anchor ??= { at: now, tick: shown };
    const target = Math.min(last(), anchor.tick + Math.floor((now - anchor.at) / 1000 * hz * Number(speed.value)));
    if (target !== shown) void seek(target);
    if (shown >= last()) return stop();
    raf = requestAnimationFrame(frame);
  }
  const toggle = () => {
    if (playing) return stop();
    if (shown >= last()) setClock(first());
    playing = true;
    anchor = null;
    play.textContent = 'Pause';
    raf = requestAnimationFrame(frame);
  };
  const jump = (ticks: number) => { stop(); void seek(shown + ticks); };
  play.onclick = toggle;
  q('[data-sim=back]').onclick = () => jump(-hz);
  q('[data-sim=forward]').onclick = () => jump(hz);
  speed.onchange = () => { anchor = null; };
  range.oninput = () => { stop(); void seek(Number(range.value)); };
  live.onclick = () => close();
  take.onclick = async () => {
    if (!replay) return;
    stop();
    take.disabled = true;
    try { await takeOver(await replay.moment(shown)); } catch (error) { report(error); } finally { take.disabled = !canWrite(); }
  };
  host.onkeydown = event => {
    if (event.target === speed || (event.target as Element).closest('button') && event.key === ' ') return;
    const run = ({ ' ': toggle, k: toggle, j: () => jump(-hz), l: () => jump(hz) } as Record<string, (() => void) | undefined>)[event.key];
    if (run) { event.preventDefault(); run(); }
  };

  function close() {
    if (!replay) return;
    stop();
    replay.close();
    replay = null;
    wanted = null;
    host.hidden = true;
    onClose();
  }
  return {
    get open() { return replay !== null; },
    /** Show the game at `place`, at its end. `past`: what it is, if it is another one than the window's. */
    async show(place: GamePlace, past: string | null = null): Promise<void> {
      stop();
      replay?.close();
      const next = replay = gameReplay({ call, place, game });
      host.hidden = false;
      const label = q('.sim-past');
      label.hidden = past === null;
      label.textContent = past ?? '';
      q('.sim-at').textContent = 'Loading…';
      take.disabled = !canWrite();
      const stretches = await next.load();
      if (replay !== next) return;
      if (!stretches.length) { close(); throw new Error('Nothing of this game is in the log yet.'); }
      range.min = String(first());
      range.max = String(last());
      q('.sim-thumbs').replaceChildren(...stretches.flatMap(s => {
        if (!s.frame) return [];
        const b = document.createElement('button'), c = document.createElement('canvas');
        b.type = 'button';
        b.className = 'sim-thumb';
        b.title = gameClock(s.to - first(), hz);
        b.onclick = () => { stop(); void seek(s.to); };
        thumb(c, s.frame);
        b.append(c);
        return [b];
      }));
      range.focus({ preventScroll: true });
      await seek(past === null ? last() : first());
    },
    close,
  };
}

/** Run the newest stretches of the game again and compare what they come to with the log: in words. */
export async function verifyGame({ call, place, game }: { call: LiveCall; place: GamePlace; game: LiveGame }): Promise<{ ok: boolean; tick: number; digest: string; text: string }> {
  const replay = gameReplay({ call, place, game });
  try {
    const stretches = (await replay.load()).slice(-4), last = stretches.at(-1), from = stretches[0]?.from ?? 0;
    if (!last) return { ok: false, tick: 0, digest: '', text: 'Nothing to compare yet: nothing of this game is in the log. Play on, then verify again.' };
    // The oldest ones may be from before what this device still has
    await replay.seek(from + 1).catch(() => null);
    const { digest } = await replay.seek(last.to), { checked, mismatch } = replay.check;
    return mismatch === null
      ? { ok: true, tick: last.to, digest, text: `Verified up to tick ${last.to} · ${checked} ${checked === 1 ? 'stretch comes' : 'stretches come'} to what the log says · ${digest}` }
      : { ok: false, tick: mismatch, digest, text: `Mismatch at tick ${mismatch}: this device comes to another game than the log says` };
  } finally { replay.close(); }
}
