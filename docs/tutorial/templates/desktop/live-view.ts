// The window of a game that runs live (live-games.ts), shared or private. The game is a process of
// the OS in a tree of its own: this view starts it, takes and leaves seats in it, and drives a run
// of it on this device by the screen's own frames, showing at most what a step gives. The page's
// Worker does the work (live-runs.ts); what was played is in the log, from where the timeline runs
// it again (live-replay.ts).
import { decodeRle1Bitmap } from '@tendriller/kit/helpers/canvas-view';
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import type { WindowGroup } from '@tendriller/kit/helpers/window-group';
import { announce, badge, button, openDialog } from './desktop-design.ts';
import { desktopShortcuts } from './desktop-keys.ts';
import { formatSize } from './download-progress.ts';
import { createSoundPlayer, type SoundCue, type SoundPoint } from './doom-sound.ts';
import { mountCanvasDescription, type GameValues } from './game-descriptions.ts';
import {
  WATCHER_COLOUR, boardRests, boardSeating, lobbyView, netStats, seatChanges, seatClaimRetryMs, seatColour, type LobbyView, type SeatHolder,
} from './game-lobby.ts';
import { showInvite } from './invite.ts';
import { LIFE_SPEEDS, LIFE_STAMPS, lifeDeed, stampCells, stampInput } from './life-board.ts';
import { gameWorkerUrl, liveClient } from './live-client.ts';
import { NO_INPUT, controlsHintHtml, keyControls, lifeControls, mountTouch, type GameControls, type LifeControls, type RegisterKey } from './live-controls.ts';
import { gameFailure, runOpensNow, runWaits, type LiveGame } from './live-games.ts';
import { mountTimeline, verifyGame, type GameMoment } from './live-replay.ts';
import type { GamePlace, GameState, LivePicture, RunState, RunStep } from './live-runs.ts';
import { myLabel } from './presence-ui.ts';
import { addWindowCommand } from './window-menu.ts';

/** What starts a game: the writes to the log, and what this device needs for them. */
export interface GameStart {
  readonly place: GamePlace;
  readonly refs: readonly string[];
  readonly updates: readonly { readonly topic: string; readonly command: string; readonly input: unknown }[];
  /** Called once it is written: the window has its process. */
  readonly started: () => unknown;
}
/** A game that was played here and closed. */
export interface PastGame { readonly topic: string; readonly atMs: number }

export interface LiveGameOptions {
  readonly game: LiveGame;
  readonly windowId: string;
  readonly session: Pick<BrowserPageSession, 'extensions'>;
  /** This device, as a seat names it. */
  readonly me: string;
  /** The visitor's own game, in their private workspace. */
  readonly isPrivate: boolean;
  readonly canWrite: () => boolean;
  /** Where the window's process is, once it has one. */
  readonly place: () => GamePlace | null;
  /** How to start a game in this window, or in a new one from a moment of a run. */
  readonly begin: (from: GameMoment | null) => Promise<GameStart>;
  /** Whether the person asked for this window here, and whether this page starts its game by itself (live-games.ts `gameStartsHere`). */
  readonly openedHere: () => boolean;
  readonly startsHere: () => boolean;
  /** The window's group: who has it open, and their cursors. */
  readonly group: () => WindowGroup | null;
  /** The link that opens this window. */
  readonly link: () => string;
  readonly past: () => readonly PastGame[];
  /** Open the game in the Shared VM. */
  readonly multiplayer?: (() => unknown) | null;
  /** The window's fork button (null: none). */
  readonly setFork?: (action: { label: string; title: string; enabled: boolean; highlight?: boolean; run: () => unknown } | null) => unknown;
  /** Once: there is a picture. */
  readonly onReady?: () => unknown;
  /** Something done here counted. */
  readonly onPlay?: () => unknown;
}

const CURSOR_TTL_MS = 2500;
/** A hidden tab ends its run after so long. The game goes on without it, and it is back in a moment. */
const HIDDEN_MS = 15_000;
/** A paused board is put in the log once nobody did anything for so long. */
const REST_MS = 1000;
const TRY_AGAIN = 'Try again';
const textOf = (error: unknown) => (error instanceof Error && error.message) || String(error);

function markup(solo: boolean): string {
  return `
    <div class="sim-bar"><span class="sim-role" aria-live="polite"></span>
      <output class="sim-hud"></output>
      <button data-sim="touch" hidden aria-pressed="false" title="Show on-screen controls for a touch screen">Touch</button>
      <button data-sim="sound" hidden aria-pressed="false"></button>
      <button data-sim="rewind" title="Play back, scrub through and take over what was played">Rewind</button>
      ${solo ? `<button data-sim="coop" hidden title="Launch or join a Shared VM for real-time P2P multiplayer">Multiplayer ↗</button>
      <button data-sim="restart" title="Restart from the beginning">↺ Restart</button>` : ''}
    </div>
    <div class="sim-bar sim-extra" hidden>
      <div class="sim-board-options" hidden><label>Speed <select data-sim="speed" aria-label="Speed">
        ${Object.entries(LIFE_SPEEDS).map(([value, name]) => `<option value="${value}"${name === 'Normal' ? ' selected' : ''}>${name}</option>`).join('')}</select></label>
        <button data-sim="clear" title="Remove every cell">Clear board</button></div>
      <button data-sim="verify" title="Run the newest stretches again from the log and compare what they come to">Verify</button>
      <button data-sim="past" ${solo ? 'hidden' : ''} title="Play games that were closed back">Past games</button>
      <div class="sim-net" hidden><span class="sim-net-dot" aria-hidden="true"></span><span class="sim-net-text"></span></div>
    </div>
    <div class="sim-people" hidden><ul class="sim-roster" aria-label="Players"></ul>
      <button data-sim="stop" hidden title="Watch instead; your character leaves the game">Stop playing</button>
      <button data-sim="join" hidden></button>
      <p class="sim-invite" hidden><span></span></p>
    </div>
    <div class="sim-tools" hidden><span class="sim-tool-list"></span>
      <button data-sim="pause">Pause</button><button data-sim="step" title="Advance one generation">Step</button></div>
    <div class="sim-scene"><div class="sim-intro" hidden><b></b><p></p><button type="button" class="os-btn" data-sim="retry" hidden>Try again</button></div>
      <canvas class="sim-live" tabindex="0" hidden></canvas><canvas class="sim-ghost" aria-hidden="true" hidden></canvas>
      <canvas class="sim-preview" hidden></canvas>
      <div class="sim-overlay" hidden tabindex="-1">
        <div class="sim-overlay-card">
          <span class="sim-overlay-kicker"></span>
          <h3 class="sim-overlay-title"></h3>
          <p class="sim-overlay-sub"></p>
          <ul class="sim-roster sim-overlay-roster" aria-label="Players"></ul>
          <div class="sim-overlay-actions">
            <button type="button" class="os-btn primary sim-overlay-play" data-sim="play">▶ Play</button>
            <button type="button" class="os-btn sim-overlay-invite" data-sim="overlay-second"></button>
          </div>
          <div class="sim-overlay-keys"></div>
        </div>
      </div>
      <span class="sim-watching" hidden>Watching</span>
      <div class="sim-touch" hidden><div class="sim-stick" aria-label="Move" role="application"><span></span></div>
        <div class="sim-touch-buttons"></div></div></div>
    <div class="sim-timeline" hidden></div>
    <div class="sim-controls-strip" aria-label="Controls"></div>
    <div class="sim-readout" hidden><span role="status"></span></div>
    <ol class="sim-feed" aria-label="Who did what" aria-live="polite" hidden></ol>
    <div class="sim-help" hidden><span></span><button data-sim="credits">Credits</button><button data-sim="source" hidden>Engine source</button></div>`;
}

export function mountLiveGame(body: HTMLElement, options: LiveGameOptions) {
  const { game, session, me, isPrivate, canWrite, windowId } = options;
  const { hz, delay } = game.pace, board = game.id === 'life';
  const root = document.createElement('section');
  root.className = 'sim-view sim-compact';
  root.innerHTML = markup(isPrivate);
  body.replaceChildren(root);
  // All of these are in the markup above
  const el = (s: string) => root.querySelector(s) as HTMLElement;
  const btn = (name: string) => el(`[data-sim="${name}"]`) as HTMLButtonElement;
  const speedSelect = btn('speed') as unknown as HTMLSelectElement;
  const canvas = el('.sim-live') as HTMLCanvasElement, preview = el('.sim-preview') as HTMLCanvasElement, ghost = el('.sim-ghost') as HTMLCanvasElement;
  const intro = el('.sim-intro'), overlay = el('.sim-overlay'), status = el('.sim-readout [role=status]'), readout = el('.sim-readout');
  const call = liveClient(session);

  el('.sim-intro b').textContent = game.title;
  el('.sim-overlay-kicker').textContent = isPrivate ? 'LOCAL WASM ENGINE · INSTANT SOLO' : `${game.seats}-PLAYER P2P MULTIPLAYER · ZERO SERVER`;
  el('.sim-overlay-title').textContent = game.title;
  el('.sim-overlay-sub').textContent = game.intro;
  const hints = controlsHintHtml(game);
  el('.sim-overlay-keys').innerHTML = hints;
  // A board's tools say what they do in their titles: no second strip of hints under it
  el('.sim-controls-strip').hidden = board;
  el('.sim-controls-strip').innerHTML = '<span class="sim-controls-lead">Click game to focus</span> · ' + hints;
  el('.sim-help span').textContent = (board ? '' : 'Click the view for controls · ') + game.help;
  canvas.setAttribute('aria-label', game.title + ' · ' + game.help);

  let ready = options.onReady;
  let closed = false, onStage = true;
  /** The game as the log says it, and as this device's run of it is. */
  let logged: GameState | null = null, at: RunState | null = null;
  let run: string | null = null, opening = false, starting = false, elsewhere = false;
  /** Whether this device started the game or asked for it, and sits down at a board by itself. */
  const seating = boardSeating(me);
  /** Its process has ended: whoever may write starts a new one in the window. */
  let over = false;
  let playing = !game.lobby, joining = false, leaving = false, stopped = false;
  let picture: LivePicture | null = null;
  const report = (error: unknown) => {
    if (closed) return;
    status.textContent = textOf(error);
    readout.hidden = false;
  };

  // ─────────────────────────────── who is here
  let labels = new Map<string, string>(), viewers: string[] = [], labelsAt = -Infinity;
  function refreshLabels() {
    if (performance.now() - labelsAt < 1000) return;
    labelsAt = performance.now();
    const present = options.group()?.viewers() ?? [];
    labels = new Map(present.flatMap(v => (v.label ? [[v.device, v.label] as [string, string]] : [])));
    viewers = present.map(v => v.device);
  }
  // The run knows of a seat before the page has read the log again
  const seats = (): readonly (SeatHolder | null)[] => {
    const said = logged?.live?.seats ?? [];
    return at === null ? said : at.seats.map((key, i) => (key === null ? null : said[i]?.key === key ? said[i] : { key }));
  };
  const seat = () => at?.seat ?? -1;
  const lobby = () => lobbyView({ seats: seats(), me, seat: seat(), started: (at?.tick ?? logged?.live?.tick ?? 0) > 0, canWrite: canWrite(), labels, viewers });
  const colourOf = (slot: number) => (slot >= 0 ? seatColour(slot)?.hex : null) ?? WATCHER_COLOUR.hex;

  // The feed: who did what on a board, who came and went
  const feed: { text: string; colour: string }[] = [];
  function tell(text: string, colour: string) {
    feed.unshift({ text, colour });
    feed.length = Math.min(feed.length, 6);
    const list = el('.sim-feed');
    list.hidden = false;
    list.replaceChildren(...feed.map(item => {
      const li = document.createElement('li');
      li.style.setProperty('--seat', item.colour);
      li.textContent = item.text;
      return li;
    }));
  }
  let seatsBefore: readonly (SeatHolder | null)[] | null = null;
  function noticeSeats() {
    const now = seats();
    if (now.length === 0) return;
    if (seatsBefore !== null && now.some((s, i) => s?.key !== seatsBefore?.[i]?.key)) {
      refreshLabels();
      for (const change of seatChanges(seatsBefore, now, labels)) {
        if (now[change.slot]?.key === me || (change.kind === 'left' && seatsBefore[change.slot]?.key === me)) continue;
        const text = change.text + (change.kind === 'left' && !board ? '; their character stands still until someone else joins' : '');
        tell(text, colourOf(change.slot));
        announce(text);
      }
      renderLobby();
    }
    seatsBefore = now;
  }

  // ─────────────────────────────── drawing
  function draw(on: HTMLCanvasElement, frame: LivePicture['frame']) {
    const op = (frame as { ops?: readonly unknown[] } | null)?.ops?.[0];
    if (op === undefined) return false;
    const { width, height, rgba } = decodeRle1Bitmap(op);
    if (on.width !== width || on.height !== height) { on.width = width; on.height = height; }
    // Only ever a 2d canvas
    (on.getContext('2d', { alpha: false }) as CanvasRenderingContext2D).putImageData(new ImageData(rgba, width, height), 0, 0);
    return true;
  }
  /** Each player's values as the program tells them; of a board there is one for all. */
  const players = (): readonly (GameValues & SoundPoint)[] => {
    const shown = picture?.shown;
    return board ? (shown?.generation === undefined ? [] : [shown as GameValues]) : (shown?.players as GameValues[] | undefined) ?? [];
  };
  const mine = () => players()[board ? 0 : Math.max(seat(), 0)];
  function showPicture(next: LivePicture) {
    picture = next.shown && Object.keys(next.shown).length ? next : { frame: next.frame, shown: picture?.shown ?? {} };
    if (onStage && draw(canvas, next.frame) && canvas.hidden && !timeline.open) { canvas.hidden = false; intro.hidden = true; ready?.(); ready = undefined; renderLobby(); }
    const values = mine() as (GameValues & Record<string, unknown>) | undefined;
    if (!values) return;
    el('.sim-hud').textContent = game.hud.map(([field, label]) => `${label} ${values[field] ?? 0}`).join(' · ');
    root.dataset.players = JSON.stringify(players());
    if (!board) return;
    root.dataset.paused = String(Boolean(values.paused));
    btn('pause').textContent = values.paused ? 'Resume' : 'Pause';
    // The shared speed, unless someone here is choosing one
    if (LIFE_SPEEDS[Number(values.speed)] && document.activeElement !== speedSelect) speedSelect.value = String(values.speed);
  }

  // ─────────────────────────────── controls
  const unregister: (() => unknown)[] = [];
  const register: RegisterKey = def => {
    try {
      unregister.push(desktopShortcuts().register({ ...def, id: `game.${windowId}.${def.id}`, group: game.title, within: canvas, when: () => canvas.dataset.input === 'on' }));
    } catch (error) { report(error); }
  };
  const [boardW, boardH] = board ? [(game.fields[1]?.[2] ?? 0) + 1, (game.fields[2]?.[2] ?? 0) + 1] : [0, 0];
  let hover: number[] | null = null, letGo: () => void = () => {};
  const cursors = new Map<string, { x: number; y: number; colour: string; at: number }>();
  // One pixel is one cell; an empty one has the board's own colour
  const alive = (x: number, y: number): boolean | undefined => {
    if (canvas.hidden || x >= canvas.width || y >= canvas.height) return undefined;
    const [r, g, b] = (canvas.getContext('2d', { alpha: false }) as CanvasRenderingContext2D).getImageData(x, y, 1, 1).data;
    return !(r === 7 && g === 10 && b === 16);
  };
  // The stamp under the pointer as it would land, and where the others point
  function drawGhost() {
    if (!life) return;
    for (const [id, cursor] of cursors) if (performance.now() - cursor.at > CURSOR_TTL_MS) cursors.delete(id);
    const own = hover !== null && canvas.dataset.input === 'on';
    ghost.hidden = canvas.hidden || (!own && cursors.size === 0);
    if (ghost.hidden) return;
    if (ghost.width !== boardW || ghost.height !== boardH) { ghost.width = boardW; ghost.height = boardH; }
    const g = ghost.getContext('2d') as CanvasRenderingContext2D;
    const fill = (x: number, y: number, w: number, h: number, alpha: number) => { g.globalAlpha = alpha; g.fillRect(x, y, w, h); g.globalAlpha = 1; };
    g.clearRect(0, 0, boardW, boardH);
    if (own && hover) {
      const [x = 0, y = 0] = hover, stamp = LIFE_STAMPS[life.tool];
      g.fillStyle = colourOf(isPrivate ? 0 : seat());
      const cells = stamp ? stampCells(life.tool, x, y, life.facing, boardW, boardH) : null;
      if (!stamp) fill(x, y, 1, 1, 0.6);
      else if (cells) for (const [cx = 0, cy = 0] of cells) fill(cx, cy, 1, 1, 1);
      else {
        const [, left = 0, top = 0] = stampInput(life.tool, x, y, 0, boardW, boardH);
        fill(left, top, Math.min(stamp.w, boardW - left), Math.min(stamp.h, boardH - top), 0.35);
      }
    }
    for (const { x, y, colour } of cursors.values()) {
      g.fillStyle = colour;
      fill(x, y, 1, 1, 0.9);
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) fill(x + dx, y + dy, 1, 1, 0.65);
    }
  }
  let life: LifeControls | null = null, controls: GameControls;
  if (board) {
    el('.sim-tools').hidden = false;
    el('.sim-board-options').hidden = false;
    // The controls name the first tool while they are made
    const made = lifeControls(canvas, game, el('.sim-tool-list'), name => {
      for (const b of root.querySelectorAll('[data-tool]') as NodeListOf<HTMLElement>) b.setAttribute('aria-pressed', String(b.dataset.tool === name));
      btn('turn').hidden = !LIFE_STAMPS[name]?.turns;
    }, cell => { hover = cell; drawGhost(); pointAt(cell); }, register, alive);
    controls = life = made;
    // Whoever does something on the board sits down
    canvas.addEventListener('pointerdown', () => void sit(), true);
    const act = (...args: Parameters<LifeControls['action']>) => { made.action(...args); void sit(); };
    btn('pause').onclick = () => act(root.dataset.paused === 'true' ? 'resume' : 'pause');
    btn('step').onclick = () => act('step');
    btn('clear').onclick = () => act('clear');
    speedSelect.onchange = () => act('speed', Number(speedSelect.value));
  } else {
    const keys = keyControls(canvas, game, register, () => letGo());
    controls = keys;
    if (game.touch) letGo = mountTouch(el('.sim-stick'), el('.sim-touch-buttons'), game.touch, keys.setTouch);
  }
  // On by default on a touch screen
  let touchOn = Boolean(game.touch && globalThis.matchMedia?.('(pointer: coarse)').matches);
  btn('touch').onclick = () => { touchOn = !touchOn; renderLobby(); };
  // The canvas in words for screen readers (game-descriptions.ts)
  const described = mountCanvasDescription(canvas, { kind: board ? 'life' : 'freedoom', read: () => {
    const values = mine();
    const [x = 0, y = 0] = hover ?? [];
    return values && { values, seat: seat(), players: lobby().players, cursor: hover && { x, y, alive: alive(x, y) } };
  } });

  // Where the others point on the board, over the window's group
  let pointedAt = 0;
  function pointAt(cell: number[] | null) {
    const now = performance.now();
    if (isPrivate || document.hidden || (cell && now - pointedAt < 50)) return;
    pointedAt = now;
    const says = cell ? { x: cell[0], y: cell[1], colour: colourOf(seat()), name: myLabel() ?? '' } : { gone: true };
    void options.group()?.signals.send('cursor', says).catch(() => {});
  }
  let hears: { topic: string; stop: AbortController } | null = null;
  function hearCursors() {
    const group = board && !isPrivate ? options.group() : null;
    if ((group?.topic ?? null) === (hears?.topic ?? null)) return;
    hears?.stop.abort();
    hears = null;
    if (!group) return;
    const stop = new AbortController();
    hears = { topic: group.topic, stop };
    void (async () => {
      for await (const { authorId, payload } of group.signals.subscribe({ topics: ['cursor'], signal: stop.signal })) {
        if (authorId === me) continue;
        const { x, y, colour } = (payload ?? {}) as { x?: number; y?: number; colour?: unknown };
        if (!Number.isInteger(x) || !Number.isInteger(y)) cursors.delete(authorId);
        else cursors.set(authorId, { x: x as number, y: y as number, at: performance.now(),
          colour: typeof colour === 'string' && /^#[0-9a-f]{6}$/iu.test(colour) ? colour : WATCHER_COLOUR.hex });
        drawGhost();
      }
    })().catch(() => {});
  }
  const sweep = board && !isPrivate ? setInterval(() => { if (cursors.size > 0) drawGhost(); }, 900) : null;

  // ─────────────────────────────── sound
  // On for whoever plays, off for a watcher until turned on. A browser allows audio only after a
  // click or a key press in the page, so it starts with the first one in this view.
  let sound: ReturnType<typeof createSoundPlayer> | null = null, soundChoice: boolean | null = null;
  const soundOn = () => soundChoice ?? (isPrivate || seat() >= 0);
  const packageRef = () => (logged?.proc?.packages as Record<string, string> | undefined)?.[game.id] ?? null;
  function loadSound() {
    const from = packageRef();
    if (sound || !game.sounds || !from) return;
    // Taken once: a failure leaves the game without sound
    sound = createSoundPlayer();
    void call('sounds', { package: from, path: game.sounds }).then(lumps => {
      sound?.close();
      sound = closed ? null : createSoundPlayer({ lumps });
      if (gestured) unlockSound();
      renderSound();
    }, () => {});
  }
  let gestured = false;
  function unlockSound() {
    gestured = true;
    if (!soundOn()) return;
    sound?.unlock();
    setTimeout(renderSound, 50);
  }
  function renderSound() {
    const b = btn('sound');
    b.hidden = !game.sounds || picture === null;
    const on = soundOn();
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? '🔊' : '🔇';
    b.setAttribute('aria-label', on ? 'Mute sound' : 'Unmute sound');
    b.title = on ? (sound?.running ? 'Mute this game' : 'Sound starts after you click or press a key in the game') : seat() < 0 ? 'Hear the game while you watch' : 'Turn the game sound on';
  }
  if (game.sounds) {
    root.addEventListener('pointerdown', unlockSound, true);
    root.addEventListener('keydown', unlockSound, true);
    btn('sound').onclick = () => {
      soundChoice = !soundOn();
      if (soundChoice) unlockSound(); else sound?.hush();
      renderSound();
      announce(soundChoice ? 'Sound on' : 'Sound off');
    };
  }
  function happened(events: readonly unknown[]) {
    if (!events.length) return;
    if (board) {
      for (const event of events) {
        const deed = lifeDeed(event, seats(), labels);
        if (deed) tell(deed.text, deed.colour);
      }
    } else if (soundOn() && onStage && !document.hidden) sound?.play(events as SoundCue[], mine());
  }

  // ─────────────────────────────── the run
  /** What is on the way, while a game loads. `offer`: what the button beside it says, if there is something to press. */
  function loading(text: string | null, offer: string | null = null) {
    el('.sim-intro p').textContent = text ?? '';
    btn('retry').hidden = offer === null;
    if (offer !== null) btn('retry').textContent = offer;
    intro.hidden = text === null || !canvas.hidden;
    if (!canvas.hidden) { status.textContent = text ?? ''; readout.hidden = text === null && !moreOpen; }
  }
  async function whileLoading<T>(id: string, text: string, task: Promise<T>): Promise<T> {
    let done = false;
    // Nothing flickers for what is here already
    const timer = setInterval(async () => {
      const bytes = await call('loaded', { run: id }).catch(() => 0);
      if (!done && !closed) loading(bytes > 0 ? `${text} · ${formatSize(bytes)}` : text);
    }, 250);
    try { return await task; } finally { done = true; clearInterval(timer); }
  }
  const newRun = () => `${windowId}:${crypto.randomUUID().slice(0, 8)}`;

  /** Start the window's process. Of several pages that do so at once the log takes one; `pressed`: the person asked for it. */
  async function begin(pressed = false) {
    if (starting || closed || !canWrite()) return;
    starting = true;
    unstarted = false;
    const id = newRun();
    loading(`Loading ${game.title}…`);
    try {
      const { place, refs, updates, started } = await options.begin(null), wanted = pressed || isPrivate || options.openedHere();
      try {
        await whileLoading(id, `Loading ${game.title}`, call('start', { run: id, place, refs, updates }));
        // As far as this device knows: if the log takes another start first, `look` finds out
        seating.start({ taken: true, wanted });
      } catch (error) {
        if (!/proc:pid_exists/u.test(textOf(error))) throw error;
        // It runs, but without the seat that came with this start: `look` sits down
        seating.start({ taken: false, wanted });
      }
      await started();
      begun = place;
      loading(null);
    } catch (error) {
      unstarted = true;
      loading(gameFailure(error), TRY_AGAIN);
    } finally { starting = false; }
    if (!unstarted) void look();
  }
  /** The start was refused or failed: it is tried again when somebody asks for it (`retry`), not at every change of the log. */
  let unstarted = false;
  // Until the window's record says it too
  let begun: GamePlace | null = null;
  const place = () => options.place() ?? begun;

  let looking = false, lookAgain = false;
  /** Take in what the log says now. */
  async function look(): Promise<void> {
    if (closed) return;
    if (looking) { lookAgain = true; return; }
    const where = place();
    if (where === null) {
      if (unstarted) return;
      if (canWrite() && options.startsHere()) return void begin();
      // Its opener does. If they are gone, whoever wants to play starts it
      if (!starting) loading('Nobody has started this game yet.', canWrite() ? 'Start' : null);
      return;
    }
    looking = true;
    try {
      logged = await call('state', { place: where });
      if (closed) return;
      over = !logged.live || !logged.proc || ['exited', 'killed'].includes(logged.proc.status);
      if (over) {
        if (run !== null) shut();
        // A private workspace that no longer has it
        if (isPrivate && !logged.proc && !seating.here && !unstarted) return void begin();
        if (canvas.hidden && !logged.proc?.frame) loading(logged.fault === null ? 'This game has ended.' : gameFailure(logged.fault), canWrite() ? TRY_AGAIN : null);
      }
      hearCursors();
      if (picture === null && logged.proc?.frame) showPicture({ frame: logged.proc.frame, shown: {} });
      noticeSeats();
      const live = logged.live;
      root.dataset.sealed = String(live?.tick ?? 0);
      if (live && !over && !opening && !elsewhere) {
        if (board && !stopped && !joining && canWrite() && seating.sits({ seats: live.seats, owner: logged.proc?.ownerKey, seat: run === null ? null : seat() })) void sit();
        else if (run === null && shownHere() && runOpensNow({ lobby: game.lobby && !isPrivate, playing, seated: live.seats.some(s => s?.key === me) })) void open();
      }
      renderLobby();
      renderFork();
    } catch (error) {
      if (canvas.hidden) loading(gameFailure(error), TRY_AGAIN); else report(error);
    } finally {
      looking = false;
      if (lookAgain) { lookAgain = false; void look(); }
    }
  }

  async function open(take = false): Promise<void> {
    const where = place();
    if (where === null || opening || closed) return;
    opening = true;
    const id = newRun();
    try {
      const opened = await whileLoading(id, 'Loading the game', gameWorkerUrl().then(workerUrl => call('open', { run: id, place: where, pace: game.pace, workerUrl, take })));
      if (closed || !shownHere()) { void call('close', { run: id }); return; }
      elsewhere = opened === null;
      loading(null);
      if (opened === null) { playing = !game.lobby; return; }
      run = id;
      loadSound();
      goneOn(opened);
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(frame);
    } catch (error) {
      if (canvas.hidden) loading(gameFailure(error), TRY_AGAIN); else report(gameFailure(error));
    } finally {
      opening = false;
      renderLobby();
    }
  }
  function shut() {
    if (run !== null) void call('close', { run }).catch(() => {});
    run = null;
    at = null;
    acted = 0;
    cancelAnimationFrame(raf);
    sound?.hush();
    controls.clear();
    canvas.dataset.input = 'off';
  }

  let raf = 0, busy = false, netAt = 0, restedAt: number | null = null, restSealed = false, acted = 0;
  const corrected: [at: number, ticks: number][] = [];
  function goneOn(next: RunState) {
    const before = at;
    at = next;
    root.dataset.tick = String(next.tick);
    root.dataset.closed = String(next.closed);
    root.dataset.sealed = String(next.sealed);
    if (before === null || before.seat !== next.seat) {
      root.dataset.seat = String(next.seat);
      // Whoever sits down by doing something on a board has it done; a key pressed as a watcher does nothing later
      if (!board || next.seat < 0) controls.clear();
      renderSound();
      renderLobby();
      if (next.seat >= 0 && playing && !board && (root.contains(document.activeElement) || document.activeElement === document.body)) canvas.focus({ preventScroll: true });
    }
    const again = before === null ? 0 : next.counts.again - before.counts.again;
    if (again > 0) { corrected.push([performance.now(), again]); root.dataset.rollback = String(again); }
    noticeSeats();
    if (before !== null && before.seat >= 0 && next.seat < 0) void look();
  }
  /** The other players who have the game open. */
  const playersHere = () => new Set([...(at?.seats ?? []), ...(logged?.live?.seats ?? []).map(s => s?.key)]
    .filter(key => key && key !== me && viewers.includes(key))).size;
  /** Whether what is done here counts now. */
  const inputOn = () => run !== null && playing && !timeline.open && onStage && (seat() >= 0 || (board && canWrite() && !stopped));
  async function frame() {
    if (closed || run === null) return;
    raf = requestAnimationFrame(frame);
    if (busy || runWaits({ lobby: game.lobby, playing, others: playersHere(), isPrivate, looks: onStage && !timeline.open })) return;
    canvas.dataset.input = inputOn() ? 'on' : 'off';
    const id = run, input = inputOn() && seat() >= 0 ? controls.input() : NO_INPUT, before = at?.tick ?? 0;
    // Nothing happens on a paused board. While its only player is alone and does nothing either, no tick
    // is played or written: the log has the board as it stands, and whoever comes sees it there
    refreshLabels();
    if (board && boardRests({ paused: root.dataset.paused === 'true', idle: input === NO_INPUT, tick: before, acted, me, seat: seat(), viewers })) {
      restedAt ??= performance.now();
      if (!restSealed && performance.now() - restedAt > REST_MS) { restSealed = true; void call('seal', { run: id }).catch(report); }
      return;
    }
    restedAt = null;
    restSealed = false;
    busy = true;
    try {
      const step: RunStep | null = await call('step', { run: id, input });
      if (closed || run !== id) return;
      if (step === null) {
        // Another tab of this device took the seat over
        shut();
        elsewhere = true;
        renderLobby();
        return;
      }
      if (step.at.tick > before) { controls.taken(); if (input !== NO_INPUT) { acted = step.at.tick + delay; options.onPlay?.(); } }
      goneOn(step.at);
      if (step.out?.picture) showPicture(step.out.picture);
      if (step.out) happened(step.out.events);
      if (step.fault) report(step.fault);
      renderNet();
    } catch (error) {
      if (run === id) { shut(); report(error); renderLobby(); }
    } finally { busy = false; }
  }
  function renderNet() {
    const now = performance.now();
    if (now - netAt < 250 || at === null) return;
    netAt = now;
    while (corrected.length && now - (corrected[0]?.[0] ?? now) > 2000) corrected.shift();
    const { tick, closed: known, sealed, seat: slot } = at, others = playersHere();
    const stats = netStats({ seat: slot, tick, closed: known, sealed, hz, delay, others, corrected: corrected.map(c => c[1]) });
    refreshLabels();
    el('.sim-net').hidden = false;
    el('.sim-net').dataset.level = stats.level;
    el('.sim-net-text').textContent = stats.text;
    if (moreOpen && !timeline.open) status.textContent = `${slot >= 0 ? 'Playing' : 'Watching'} · Tick ${tick} · in the log up to ${sealed} · ${others ? `${others} other ${others === 1 ? 'player' : 'players'}` : 'solo'}`;
  }

  // ─────────────────────────────── seats
  let retry: ReturnType<typeof setTimeout> | undefined, tries = 0;
  /** Sit down if there is room, and play. */
  async function sit(): Promise<void> {
    clearTimeout(retry);
    const where = place();
    if (closed || joining || seat() >= 0 || !canWrite() || where === null || stopped) return;
    if (elsewhere) return void open(true);
    if (lobby().place < 0) { controls.clear(); return; }
    joining = true;
    renderLobby();
    try {
      await call('seat', { ...(run === null ? {} : { run }), place: where });
      tries = 0;
      if (run === null) await open(true);
    } catch (error) {
      const again = seatClaimRetryMs(textOf(error), tries++);
      if (again === null) { controls.clear(); report(textOf(error) === 'proc:seat_taken' ? 'The game is full.' : error); }
      else if (!closed) retry = setTimeout(() => void sit(), again);
    } finally {
      joining = false;
      void look();
      renderLobby();
    }
  }
  async function stopPlaying(): Promise<void> {
    const where = place();
    if (seat() < 0 || leaving || where === null || run === null) return;
    leaving = stopped = true;
    renderLobby();
    try {
      // What was played goes to the log while this seat may still say it
      await call('seal', { run });
      await call('seat', { run, place: where, leave: true });
      announce('You stopped playing and are watching');
    } catch (error) {
      stopped = false;
      report(error);
    } finally {
      leaving = false;
      void look();
      renderLobby();
    }
  }
  /** A new game in this window. */
  function again() {
    timeline.close();
    shut();
    logged = begun = picture = null;
    over = false;
    canvas.hidden = true;
    playing = true;
    void begin(true);
  }
  /** Play, Join, Resume and Watch: whatever there is to do for this person. */
  async function play(): Promise<void> {
    stopped = false;
    playing = true;
    unlockSound();
    if (over) return again();
    if (elsewhere || run === null || seat() < 0) {
      // A seat that the log has for this device already needs no second claim
      if (canWrite() && lobby().place >= 0 && !(run === null && logged?.live?.seats.some(s => s?.key === me))) await sit();
      else if (elsewhere || run === null) await open(true);
    }
    renderLobby();
    if (!canvas.hidden) canvas.focus({ preventScroll: true });
  }
  const offCommand = addWindowCommand(w => {
    if (closed || isPrivate || !game.lobby || w?.id !== windowId) return null;
    if (seat() >= 0) return { id: 'stop-playing', text: 'Stop playing', run: () => void stopPlaying() };
    const view = lobby();
    return view.place >= 0 ? { id: 'join-game', text: view.returning ? 'Resume playing' : 'Join the game', run: () => void play() } : null;
  });

  // ─────────────────────────────── the lobby, and everything around the picture
  function renderRoster(list: HTMLElement, view: LobbyView) {
    const items = view.players.map(player => {
      const li = document.createElement('li');
      li.className = 'sim-player';
      li.dataset.you = String(player.you);
      if (player.away) li.dataset.away = 'true';
      li.style.setProperty('--player', player.colour);
      li.title = player.colourName + (player.away ? ' · away' : '');
      const name = document.createElement('span'), detail = document.createElement('span');
      name.className = 'sim-player-name';
      name.textContent = player.name;
      detail.className = 'os-sr-only';
      detail.textContent = ', ' + li.title;
      li.append(name, detail);
      return li;
    });
    if (view.watching) {
      const li = document.createElement('li');
      li.className = 'sim-watchers';
      li.textContent = `${view.watching} watching`;
      items.push(li);
    }
    list.replaceChildren(...items);
  }
  const invite = () => showInvite({ url: options.link(), title: game.title, note: 'This link opens this game. Whoever opens it plays with you in real time while there is room, from their own browser.' });
  function renderLobby() {
    if (closed) return;
    refreshLabels();
    const view = lobby(), watching = view.role === 'spectator', has = !canvas.hidden;
    root.dataset.role = view.role;
    root.dataset.started = String(view.started);
    root.dataset.seat = String(seat());
    canvas.dataset.input = inputOn() ? 'on' : 'off';
    // Before anybody plays here: the picture as the log has it, and what to press
    overlay.hidden = !has || timeline.open || (playing && !elsewhere && !over);
    if (!overlay.hidden) {
      const go = btn('play');
      go.disabled = joining || leaving || (opening && playing) || starting || (over && !canWrite());
      el('.sim-overlay-sub').textContent = over ? 'This game has ended.' : elsewhere ? 'You are playing this game in another tab.' : game.intro;
      go.textContent = over ? '▶ New game' : joining || (opening && playing) ? 'Joining…' : elsewhere ? '▶ Play here' : isPrivate ? (view.started ? '▶ Resume' : '▶ Play Solo')
        : view.returning ? '▶ Resume Game' : view.place < 0 ? '▶ Watch Live' : view.started ? '▶ Join Game' : '▶ Play';
      btn('overlay-second').hidden = isPrivate ? !options.multiplayer : !canWrite() && view.free === 0;
      btn('overlay-second').textContent = isPrivate ? `Play ${game.seats}-player multiplayer →` : 'Invite friends';
      if (!isPrivate) renderRoster(el('.sim-overlay-roster'), view);
    }
    if (isPrivate) el('.sim-role').replaceChildren(badge(board ? 'Live · Local Wasm' : 'Solo · Local Wasm', 'accent', { dot: true }));
    else if (board) el('.sim-role').replaceChildren(badge(!watching ? 'Live' : canWrite() ? 'Click to draw' : 'Watching', watching ? 'info' : 'accent', { dot: !watching }));
    else {
      const role = badge(!watching ? "You're playing" : joining ? 'Joining…' : 'Watching', watching ? 'info' : 'accent', { dot: !watching, title: view.headline });
      if (!watching) role.style.setProperty('--os-accent', colourOf(view.seat));
      el('.sim-role').replaceChildren(role);
    }
    el('.sim-watching').hidden = board || isPrivate || !watching || !has || !overlay.hidden;
    if (!isPrivate && !board) {
      renderRoster(el('.sim-people .sim-roster'), view);
      el('.sim-people').hidden = !moreOpen;
      btn('stop').hidden = watching;
      btn('stop').disabled = leaving;
      btn('join').hidden = !watching || view.place < 0;
      btn('join').disabled = joining;
      btn('join').textContent = joining ? 'Joining…' : view.returning ? '▶ Resume Game' : view.started ? '▶ Join Game' : '▶ Play';
      const inviting = el('.sim-invite');
      inviting.hidden = !view.invite;
      (inviting.firstElementChild as Element).textContent = view.invite;
      if (!inviting.querySelector('button')) {
        const all = button('Invite friends', { variant: 'primary', title: 'Show a link and a QR code for this game' });
        all.dataset.sim = 'invite';
        all.onclick = invite;
        inviting.append(all);
      }
    }
    btn('rewind').disabled = !(logged?.live && logged.live.tick > 0) && !(at && at.tick > 0);
    btn('touch').hidden = !game.touch || (watching && !isPrivate);
    btn('touch').setAttribute('aria-pressed', String(touchOn));
    const touching = touchOn && seat() >= 0 && has && overlay.hidden && !timeline.open;
    if (!touching && !el('.sim-touch').hidden) letGo();
    el('.sim-touch').hidden = !touching;
    renderSound();
  }

  const more = button('⋯', { size: 'sm', label: 'More options', title: board ? 'Speed, clear the board, past games and details' : 'Players, past games, verification and details' });
  let moreOpen = false;
  more.setAttribute('aria-expanded', 'false');
  more.onclick = () => {
    moreOpen = !moreOpen;
    el('.sim-extra').hidden = el('.sim-help').hidden = !moreOpen;
    readout.hidden = !moreOpen;
    more.setAttribute('aria-expanded', String(moreOpen));
    renderLobby();
  };
  el('.sim-bar').append(more);
  btn('play').onclick = event => { event.stopPropagation(); void play(); };
  btn('join').onclick = () => void play();
  btn('stop').onclick = () => void stopPlaying();
  btn('retry').onclick = () => { loading(null); unstarted = false; if (over) again(); else if (place() === null) void begin(true); else void look(); };
  btn('overlay-second').onclick = event => { event.stopPropagation(); if (isPrivate) options.multiplayer?.(); else invite(); };
  overlay.onclick = () => void play();
  overlay.onkeydown = event => { if (event.target === overlay && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); void play(); } };
  if (isPrivate) {
    btn('coop').hidden = !options.multiplayer;
    btn('coop').onclick = () => options.multiplayer?.();
    btn('restart').onclick = again;
  }
  async function save(path: string, name: string) {
    const from = packageRef();
    if (!from) throw new Error('The game has not started yet.');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([await call('file', { package: from, path }) as Uint8Array<ArrayBuffer>]));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  }
  const { source } = game;
  btn('source').hidden = source === undefined;
  btn('source').onclick = () => { if (source) void save(source, source).catch(report); };
  btn('credits').onclick = () => void (async () => {
    const from = packageRef();
    if (!from) throw new Error('The game has not started yet.');
    const texts = await Promise.all(game.credits.map(path => call('file', { package: from, path }).then(bytes => new TextDecoder().decode(bytes))));
    openDialog({ title: `Credits · ${game.title}`, body: texts.flatMap((text, i) => {
      const head = document.createElement('h3'), pre = document.createElement('pre');
      head.textContent = game.credits[i] ?? '';
      pre.textContent = text;
      pre.style.cssText = 'white-space:pre-wrap;max-height:40vh;overflow:auto';
      return [head, pre];
    }) });
  })().catch(report);

  // ─────────────────────────────── the timeline
  const timeline = mountTimeline({
    host: el('.sim-timeline'), call, game, canWrite, report,
    paint: next => { draw(preview, next.frame); preview.hidden = false; canvas.hidden = ghost.hidden = true; },
    thumb: (on, frame) => { draw(on, frame); },
    onSeek: (tick, digest) => { root.dataset.scrub = `${tick}:${digest}`; },
    takeOver: from => continueFrom(from),
    onClose: () => {
      preview.hidden = true;
      canvas.hidden = picture === null;
      renderLobby();
    },
  });
  /** A new game, in a new window, from a moment of this one. */
  async function continueFrom(from: GameMoment): Promise<void> {
    const { place: where, refs, updates, started } = await options.begin(from);
    await call('start', { run: newRun(), place: where, refs, updates });
    await started();
  }
  btn('rewind').onclick = () => void (async () => {
    const where = place();
    if (where === null) return;
    if (timeline.open) return timeline.close();
    btn('rewind').disabled = true;
    controls.clear();
    // Up to this very moment
    if (run !== null && seat() >= 0) await call('seal', { run });
    await timeline.show(where);
  })().catch(report).finally(renderLobby);
  btn('past').onclick = () => {
    const list = options.past(), items = document.createElement('div');
    if (!list.length) items.textContent = 'No closed games yet. Whatever is played here stays in the log and can be played back.';
    const { dialog } = openDialog({ title: `Past games of ${game.title}`, body: [items] });
    for (const { topic, atMs } of list) {
      const when = new Date(atMs).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
      items.append(button(when, { variant: 'ghost', size: 'sm', onClick: () => {
        dialog.close('open');
        void timeline.show({ topic }, `Past game · ${when}`).catch(report).finally(renderLobby);
      } }));
    }
  };
  btn('verify').onclick = () => void (async () => {
    const where = place();
    if (where === null) return;
    btn('verify').disabled = true;
    status.textContent = 'Verifying…';
    if (run !== null && seat() >= 0) await call('seal', { run });
    const { ok, tick, digest, text } = await verifyGame({ call, place: where, game });
    if (ok) root.dataset.verified = `${tick}:${digest}`; else delete root.dataset.verified;
    announce(text);
    report(text);
  })().catch(report).finally(() => { btn('verify').disabled = false; });
  // The window's own ⑂: a second game from where this one is
  let forks = false;
  function renderFork() {
    const can = (logged?.live?.tick ?? 0) > 0 && canWrite();
    if (can === forks) return;
    forks = can;
    options.setFork?.(!can ? null : {
      label: '⑂ Fork live', title: 'Fork this game side by side where it is now: both go on independently', enabled: true, highlight: true,
      run: async () => {
        const where = place();
        if (where === null) return;
        if (run !== null && seat() >= 0) await call('seal', { run });
        const now = await call('state', { place: where });
        if (now.live && now.proc?.checkpointRoot) await continueFrom({ checkpointRoot: now.proc.checkpointRoot, from: now.live.tick, runs: [], digest: '' });
      },
    });
  }

  // ─────────────────────────────── in and out of sight
  const shownHere = () => onStage && !document.hidden;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  function shown() {
    clearTimeout(hiddenTimer);
    if (shownHere()) { if (run === null) void look(); return; }
    controls.clear();
    sound?.hush();
    if (run === null) return;
    // A watcher needs no run out of sight. A player's goes on off stage, and a while in a hidden tab
    if (seat() < 0) return shut();
    if (!document.hidden) return;
    void call('seal', { run }).catch(() => {});
    hiddenTimer = setTimeout(shut, HIDDEN_MS);
  }
  document.addEventListener('visibilitychange', shown);

  let could = canWrite();
  renderLobby();
  void look();
  return {
    update() {
      const can = canWrite();
      // Someone who may write from now on plays on a board as its opener does
      if (can && !could) stopped = false;
      could = can;
      void look();
    },
    visibility(visible: boolean) { onStage = visible; shown(); if (visible && picture) showPicture(picture); },
    focus: () => canvas.focus({ preventScroll: true }),
    /** Before the window closes: what was played is in the log. */
    flush: async () => { if (run !== null && seat() >= 0) await call('seal', { run }).catch(() => {}); },
    destroy() {
      closed = true;
      clearTimeout(retry);
      clearTimeout(hiddenTimer);
      if (sweep) clearInterval(sweep);
      document.removeEventListener('visibilitychange', shown);
      hears?.stop.abort();
      offCommand();
      for (const off of unregister.splice(0)) off();
      options.setFork?.(null);
      shut();
      timeline.close();
      controls.close();
      described.destroy();
      sound?.close();
    },
  };
}
