import { joinSimulationGroup } from '@tendriller/kit/helpers/window-group';
import { whenNearScreen } from '@tendriller/kit/helpers/lazy-media';
import {
  createLiveLink, decodeRuns, encodeRuns, foldSegments, seatFacts, simulationLedger, simulationProfile, tapeMerge,
} from '@tendriller/kit/helpers/simulation-runtime';
import { formatRouteHash, parseRouteHash } from '@tendriller/kit/helpers/router';
import { assetUrl, unpackAsset, simulationData } from './app-assets.mjs';
import { desktopLinkPath } from './desktop-links.mjs';
import { showInvite } from './invite.mjs';
import {
  LIFE_SPEEDS, LIFE_STAMPS, WATCHER_COLOUR, clockHeld, lifeActivity, lobbyView, matchStarted, netStats, seatChanges,
  seatColour, stampCells, stampInput, touchVector, sampledKeys, needsStep, seatClaimRetryMs, lifePauseEnd, seatsItself,
} from './sim-lobby.mjs';
import { encode, fingerprint } from './app-saves.mjs';
import { writeChunked } from './shared-points.mjs';
import { createSoundPlayer } from './doom-sound.mjs';
import { announce, badge, button } from './desktop-design.mjs';
import { desktopShortcuts } from './desktop-keys.mjs';
import { mountCanvasDescription } from './game-descriptions.mjs';
import { recordingButtons } from './recording-ui.mjs';
import { linkTapes, simTape, stretchCheck } from './sim-tape.mjs';
import { myLabel } from './presence-ui.mjs';
import { releaseWorkerUrl } from './release-url.mjs';
import { addWindowCommand } from './window-menu.mjs';

// A shared real-time simulation without a host: every viewer runs the engine, every player sends
// its own inputs to the window's group and commits them to the log a segment at a time
// (kit `simulation-runtime` explains the freeze rule). Anyone who may write plays while there is
// room; people see players and watchers, never the places (seats) underneath.
// The match is the log's facts: a viewer joins from the newest snapshot and the tape since, the
// timeline rebuilds any sealed moment, and "Take over from here" forks the match at that moment.

const { tapeText, indexText, ...ledgerView } = simulationLedger({}, null);
const LIFE_TOOLS = [['draw', 'Draw'], ['erase', 'Erase'], ['glider', 'Glider'], ['gun', 'Glider gun'], ['pulsar', 'Pulsar'],
  ['soup', 'Soup']];
const LIFE_OPS = { draw: 1, erase: 2, glider: 3, pulsar: 4, pause: 5, resume: 6, step: 7, clear: 8, soup: 9, speed: 10, gun: 11 };
// Life's rarely used board actions (Clear, Speed), behind the window's ⋯ (More options)
const LIFE_BOARD_OPTIONS = `<label>Speed <select data-sim="speed" aria-label="Speed"><option value="1">Fast</option>
  <option value="2" selected>Normal</option><option value="4">Slow</option><option value="8">Very slow</option></select></label>
  <button data-sim="clear" title="Remove every cell">Clear board</button>`;
// What a Life tool does, for its button's title (the drawing hints the controls strip shows for other games)
const LIFE_TOOL_TITLES = { draw: 'Drag on the board to draw · right-drag erases', erase: 'Drag on the board to erase',
  glider: 'Click to place a glider · R turns it', gun: 'Click to place a glider gun · R turns it', pulsar: 'Click to place a pulsar',
  soup: 'Click to scatter random cells' };

function engineWorker() {
  /** @type {Worker | null} */
  let worker = null;
  let closed = false;
  const calls = new Map();
  let next = 0;
  const failAll = error => { for (const call of calls.values()) call.reject(error); calls.clear(); };
  const started = releaseWorkerUrl('./sim/simulation-worker.mjs', import.meta.url).then(url => {
    if (closed) return;
    worker = new Worker(url, { type: 'module' });
    worker.onmessage = ({ data }) => {
      const call = calls.get(data.id);
      if (!call) return;
      calls.delete(data.id);
      if (data.error) call.reject(Error(data.error)); else call.resolve(data.result);
    };
    worker.onerror = e => failAll(Error(e.message || 'Simulation worker stopped'));
  });
  return {
    call: (op, args = {}, transfer = []) => new Promise((resolve, reject) => {
      const id = ++next;
      calls.set(id, { resolve, reject });
      started.then(() => worker?.postMessage({ id, op, ...args }, transfer)).catch(reject);
    }),
    close() { closed = true; worker?.terminate(); failAll(Error('Simulation closed')); },
  };
}

function paint(canvas, frame) {
  if (!frame) return;
  if (canvas.width !== frame.width || canvas.height !== frame.height) {
    canvas.width = frame.width;
    canvas.height = frame.height;
  }
  canvas.getContext('2d', { alpha: false }).putImageData(new ImageData(frame.rgba, frame.width, frame.height), 0, 0);
}

// Held keys: opposite directions cancel; sampled once per tick, never on DOM key repeat. On-screen
// touch controls (`app.touch`) add to the same vector, clamped to each field's bounds. The keys are
// registered with the Desktop's shortcuts (desktop-keys.mjs) for the focused view, so its help
// lists them; a key's repeats and its release still reach the view itself.
/**
 * @param {any} canvas
 * @param {any} app
 * @param {any} register
 * @param {(...args: any[]) => any} [resetTouch]
 */
export function keyControls(canvas, app, register, resetTouch = () => {}) {
  const pressed = sampledKeys();
  let touch = { stick: [0, 0], held: [] };
  const keys = new Set((app.keys ?? []).flatMap(([, , a, b]) => [...a, ...b]));
  const index = new Map(app.fields.map(([name], i) => [name, i]));
  const clear = () => {
    pressed.clear();
    touch = { stick: [0, 0], held: [] };
    resetTouch();
  };
  const down = e => {
    // Don't carry spectator taps into a later seat or steal browser shortcuts.
    if (canvas.dataset.input !== 'on' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || !keys.has(e.code)) return;
    e.preventDefault();
    if (!e.repeat) pressed.down(e.code);
  };
  canvas.onkeydown = down;
  for (const [field, , negative, positive, negativeLabel, positiveLabel] of app.keys ?? []) {
    for (const [codes, label, side] of [[negative, negativeLabel, 'minus'], [positive, positiveLabel, 'plus']]) {
      if (codes.length) register({ id: field + '.' + side, keys: codes, label: label ?? field, run: down });
    }
  }
  canvas.onkeyup = e => { if (pressed.up(e.code)) e.preventDefault(); };
  canvas.onblur = clear;
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', clear);
  return {
    sample() {
      const vector = app.fields.map(() => 0);
      for (const [field, scale, negative, positive] of app.keys ?? [])
        vector[index.get(field)] = scale * (Number(positive.some(k => pressed.has(k))) - Number(negative.some(k => pressed.has(k))));
      pressed.sampled();
      if (!app.touch) return vector;
      const extra = touchVector(app.fields, app.touch, touch);
      return vector.map((v, i) => Math.max(app.fields[i][1], Math.min(app.fields[i][2], v + extra[i])));
    },
    clear,
    setTouch(state) { if (canvas.dataset.input === 'on') touch = state; },
    close() {
      clear();
      canvas.onkeydown = canvas.onkeyup = canvas.onblur = null;
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', clear);
    },
  };
}

// Life: strokes become one line op per tick; stamps and board actions queue one op per tick. A
// stamp lands centred on the pointer, turned as its preview shows (R or Turn changes it).
/**
 * @param {any} canvas
 * @param {any} app
 * @param {any} tools
 * @param {any} onTool
 * @param {(...args: any[]) => any} [onHover]
 * @param {(...args: any[]) => any} [register]
 * @param {(...args: any[]) => any} [aliveAt]
 */
function lifeControls(canvas, app, tools, onTool, onHover = () => {}, register = () => {}, aliveAt = () => undefined) {
  const [width, height] = [app.fields[1][2] + 1, app.fields[2][2] + 1];
  const queue = [];
  let tool = 'draw', stroke = null, facing = 0, hover = null;
  const cell = e => {
    // The board is letterboxed inside the element (object-fit: contain)
    const box = canvas.getBoundingClientRect(), scale = Math.min(box.width / width, box.height / height);
    const left = box.left + (box.width - width * scale) / 2, top = box.top + (box.height - height * scale) / 2;
    return [Math.min(width - 1, Math.max(0, Math.floor((e.clientX - left) / scale))),
      Math.min(height - 1, Math.max(0, Math.floor((e.clientY - top) / scale)))];
  };
  const hovered = at => { hover = at; onHover(at); };
  const turn = () => {
    if (!LIFE_STAMPS[tool]?.turns) return;
    facing = (facing + 1) & 3;
    onHover(hover);
  };
  canvas.oncontextmenu = e => e.preventDefault();
  canvas.onpointerdown = e => {
    if (canvas.dataset.input !== 'on') return;
    e.preventDefault();
    const [x, y] = cell(e);
    if (LIFE_STAMPS[tool]) {
      if (queue.length < 32) queue.push(stampInput(tool, x, y, facing, width, height));
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    stroke = { op: e.button === 2 || tool === 'erase' ? LIFE_OPS.erase : LIFE_OPS.draw, from: [x, y], to: [x, y], pending: true };
  };
  canvas.onpointermove = e => {
    const [x, y] = cell(e);
    if (!hover || hover[0] !== x || hover[1] !== y) hovered([x, y]);
    if (!stroke) return;
    if (x !== stroke.to[0] || y !== stroke.to[1]) { stroke.to = [x, y]; stroke.pending = true; }
  };
  canvas.onpointerleave = () => hovered(null);
  canvas.onpointerup = canvas.onpointercancel = () => { if (stroke) stroke.ended = true; };
  register({ id: 'turn', keys: ['R'], label: 'Turn the glider or the gun', run: turn });
  // A keyboard cursor, the same one the pointer moves: arrows move it (Shift: 8 cells), wrapping
  // like the board; Space or Enter flips the cell under it, or stamps the chosen pattern there
  const moveCursor = (dx, dy) => {
    const [x, y] = hover ?? [width >> 1, height >> 1];
    hovered(hover ? [(x + dx + width) % width, (y + dy + height) % height] : [x, y]);
  };
  const press = () => {
    if (!hover) return moveCursor(0, 0);
    const [x, y] = hover;
    if (queue.length >= 32) return;
    if (LIFE_STAMPS[tool]) queue.push(stampInput(tool, x, y, facing, width, height));
    else queue.push([tool === 'erase' || aliveAt(x, y) ? LIFE_OPS.erase : LIFE_OPS.draw, x, y, x, y]);
  };
  for (const [key, dx, dy, where] of /** @type {Array<[string, number, number, string]>} */ ([['ArrowLeft', -1, 0, 'left'], ['ArrowRight', 1, 0, 'right'], ['ArrowUp', 0, -1, 'up'], ['ArrowDown', 0, 1, 'down']])) {
    register({ id: 'cursor-' + where, keys: [key], label: `Move the drawing cursor ${where}`, run: () => moveCursor(dx, dy) });
    register({ id: 'cursor-far-' + where, keys: ['Shift+' + key], label: `Move the drawing cursor 8 cells ${where}`, run: () => moveCursor(dx * 8, dy * 8) });
  }
  register({ id: 'cursor-press', keys: ['Space', 'Enter'], label: 'Flip the cell at the cursor, or stamp the pattern there', run: press });
  for (const [name, label] of LIFE_TOOLS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.tool = name;
    b.textContent = label;
    if (LIFE_TOOL_TITLES[name]) b.title = LIFE_TOOL_TITLES[name];
    b.onclick = () => { tool = name; onTool(name); onHover(hover); };
    tools.append(b);
  }
  const turner = document.createElement('button');
  turner.type = 'button';
  turner.dataset.sim = 'turn';
  turner.textContent = 'Turn';
  turner.title = 'Turn the glider or the gun (R)';
  turner.onclick = turn;
  tools.append(turner);
  onTool(tool);
  return {
    get tool() { return tool; },
    get facing() { return facing; },
    action(name, x = 0) { if (queue.length < 32) queue.push([LIFE_OPS[name], x, 0, 0, 0]); },
    sample() {
      if (stroke?.pending) {
        const op = [stroke.op, ...stroke.from, ...stroke.to];
        stroke.from = stroke.to;
        stroke.pending = false;
        if (stroke.ended) stroke = null;
        return op;
      }
      if (stroke?.ended) stroke = null;
      return queue.shift() ?? [0, 0, 0, 0, 0];
    },
    close() { queue.length = 0; stroke = null; },
  };
}

function escapeHtml(text) {
  return String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function controlsHintHtml(app) {
  if (app.pointer === 'life') {
    return '<kbd>Drag</kbd> Draw · <kbd>Right-drag</kbd> Erase · <kbd>R</kbd> Rotate stamp';
  }
  if (typeof app.help === 'string' && app.help.trim()) {
    // Generalized kbd rendering from catalog `app.help` (`W S move · A D strafe · ← → turn · Space use · F action`)
    return app.help.split(/\s*·\s*/u).filter(Boolean).map(segment => {
      const m = /^((?:[A-Z0-9←→↑↓+-]|Space|Enter|Esc|Shift|Ctrl|Tab|Drag|Click|Right-drag)(?:\s+(?:[A-Z0-9←→↑↓+-]|Space|Enter|Esc|Shift|Ctrl|Tab))*)\s+(.+)$/u.exec(segment.trim());
      return m ? `<kbd>${escapeHtml(m[1])}</kbd> ${escapeHtml(m[2])}` : escapeHtml(segment.trim());
    }).join(' · ');
  }
  return '<kbd>W A S D</kbd> Move · <kbd>← →</kbd> Turn · <kbd>Space</kbd> Use · <kbd>F</kbd> Fire';
}

export function mountSimulation(body, { app, win, os, session, tabId, canWrite, setSeat, fork, adopt = null, windowOf = _id => null, visible = true, contentVisibility = null }) {
  const profile = simulationProfile(app);
  const S = profile.segment;
  const root = document.createElement('section');
  root.className = 'sim-view';
  root.innerHTML = `
    <div class="sim-bar"><strong></strong><span class="sim-role" aria-live="polite"></span>
      <output class="sim-hud"></output>
      <button data-sim="touch" hidden aria-pressed="false" title="Show on-screen controls for a touch screen">Touch</button>
      <button data-sim="sound" hidden aria-pressed="false"></button>
      <button data-sim="rewind" title="Scrub through the match">Rewind</button>
      <button data-sim="verify" title="Replay the latest sealed stretch in a separate engine and compare digests">Verify</button>
    </div>
    <div class="sim-people" hidden><ul class="sim-roster" aria-label="Players"></ul>
      <button data-sim="stop" hidden title="Watch instead; your character leaves the game">Stop playing</button>
      <button data-sim="join" hidden></button>
      <p class="sim-invite" hidden><span></span></p>
    </div>
    <div class="sim-tools" hidden><span class="sim-tool-list"></span>
      <button data-sim="pause">Pause</button><button data-sim="step" title="Advance one generation">Step</button></div>
    <div class="sim-board-options" hidden>${LIFE_BOARD_OPTIONS}</div>
    <div class="sim-scene"><div class="sim-intro"><b></b><p></p></div>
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
            <button type="button" class="os-btn sim-overlay-invite" data-sim="overlay-invite">Invite friends</button>
          </div>
          <div class="sim-overlay-keys"></div>
        </div>
      </div>
      <span class="sim-watching" hidden>Watching</span>
      <div class="sim-touch" hidden><div class="sim-stick" aria-label="Move" role="application"><span></span></div>
        <div class="sim-touch-buttons"></div></div></div>
    <div class="sim-timeline" hidden>
      <div class="sim-thumbs"></div>
      <input type="range" min="0" max="0" step="1" aria-label="Match time">
      <span class="sim-at"></span>
      <button data-sim="takeover">Take over from here</button><button data-sim="live">Back to live</button>
    </div>
    <div class="sim-controls-strip" aria-label="Controls"></div>
    <div class="sim-readout" hidden><span role="status"></span></div>
    <div class="sim-net" hidden><span class="sim-net-dot" aria-hidden="true"></span><span class="sim-net-text"></span></div>
    <ol class="sim-feed" aria-label="Who did what" aria-live="polite" hidden></ol>
    <div class="sim-help" hidden><span></span><a target="_blank" rel="noopener" hidden>Credits</a><button data-sim="source" hidden>Engine source</button></div>`;
  body.replaceChildren(root);
  const el = s => root.querySelector(s), btn = name => el('[data-sim="' + name + '"]');
  const status = el('.sim-readout [role=status]'), readoutRow = el('.sim-readout'), canvas = el('.sim-live'), preview = el('.sim-preview'), intro = el('.sim-intro');
  const overlay = el('.sim-overlay');
  const timeline = el('.sim-timeline'), range = timeline.querySelector('input');
  el('.sim-bar strong').textContent = app.title;
  el('.sim-intro b').textContent = app.title;
  el('.sim-intro p').textContent = 'Loading Wasm engine…';
  el('.sim-overlay-kicker').textContent = `${app.seats}-PLAYER P2P MULTIPLAYER · ZERO SERVER`;
  el('.sim-overlay-title').textContent = app.title;
  el('.sim-overlay-sub').textContent = app.intro || 'Peer-to-peer real-time multiplayer running directly in your browser.';
  const controlsMarkup = controlsHintHtml(app);
  el('.sim-overlay-keys').innerHTML = controlsMarkup;
  el('.sim-controls-strip').innerHTML = (app.pointer ? '' : '<span class="sim-controls-lead">Click game to focus</span> · ') + controlsMarkup;
  // Life's tools say what they do in their titles: no second strip of hints under the board
  el('.sim-controls-strip').hidden = app.pointer === 'life';
  canvas.setAttribute('aria-label', app.title + ' · ' + app.help);
  el('.sim-help span').textContent = (app.pointer ? '' : 'Click the view for controls · ') + app.help;
  if (app.licenses) {
    el('.sim-help a').hidden = false;
    el('.sim-help a').href = assetUrl(app.licenses);
  }
  if (app.source) {
    btn('source').hidden = false;
    btn('source').onclick = async () => {
      try {
        const { bytes } = await unpackAsset(app.source);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([bytes]));
        a.download = app.source + '.tar';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      } catch (e) { report(e); }
    };
  }

  let current = win, closed = false, generation = 0, seat = -1, joined = false;
  let live = null; // the running match
  let asset = null;
  const finals = new Map();
  /** @type {HTMLElement & { simFinals?: Map<any, any> }} */ (root).simFinals = finals;
  const mine = s => s && s.author === session.identity.publicKey && s.client === tabId;
  const report = e => {
    status.textContent = e?.message || String(e);
    readoutRow.hidden = false;
  };

  // The lobby: who plays (names and colours), who watches, and one invite to the game. Names come
  // from the window group's presence, else from the device key.
  const me = { author: session.identity.publicKey, client: tabId };
  const gated = Boolean(app.lobby);
  const openCanvas = app.inputModel === 'open-canvas';
  let labels = new Map(), labelsAt = -Infinity, viewersOf = () => [], viewers = [];
  const refreshLabels = () => {
    if (performance.now() - labelsAt < 1000) return;
    labelsAt = performance.now();
    try {
      const present = viewersOf();
      labels = new Map(present.filter(v => v.label).map(v => [v.device, v.label]));
      viewers = present.map(v => v.device);
    } catch { /* No presence here */ }
  };
  let liveSeats = new Set(), startOverride = false;
  const lobby = () => lobbyView({ seats: current.seats, sim: current.sim, me, canWrite: canWrite(),
    stale: holder => ledgerView.stale(current, holder), labels, live: liveSeats, gated, viewers });
  const [boardW, boardH] = app.pointer === 'life' ? [app.fields[1][2] + 1, app.fields[2][2] + 1] : [0, 0];

  // The board's feed: who did what (Life's control ops and stamps) and who came and went
  const activity = app.pointer === 'life' ? lifeActivity({ seats: () => current.seats, labels: () => labels }) : null;
  const notices = [];
  let noticeCount = 0;
  function notice(text, slot) {
    notices.unshift({ key: 'n' + (++noticeCount), tick: Number(root.dataset.tick ?? 0), text,
      colour: slot >= 0 ? seatColour(slot).hex : WATCHER_COLOUR.hex });
    notices.length = Math.min(notices.length, 6);
    announce(text);
    renderFeed();
  }
  function renderFeed() {
    const entries = activity?.entries() ?? [];
    const items = [...notices, ...entries].sort((a, b) => b.tick - a.tick).slice(0, 6);
    const list = el('.sim-feed');
    list.hidden = !items.length;
    list.replaceChildren(...items.map(item => {
      const li = document.createElement('li');
      li.style.setProperty('--seat', item.colour);
      li.textContent = item.text;
      return li;
    }));
  }
  const decoded = new Set();
  function addDurable(segments) {
    if (!activity) return;
    const facts = [];
    for (const [k, perSeat] of segments) perSeat.forEach((runs, s) => {
      const key = k + ':' + s;
      if (!runs || decoded.has(key)) return;
      decoded.add(key);
      try { decodeRuns(profile, runs, S).forEach((v, i) => { if (v[0] > 2) facts.push([s, k * S + i, v]); }); } catch { /* Refused by the log */ }
    });
    if (activity.add(facts)) renderFeed();
  }

  // The stamp under the pointer, as the engine will place it
  const ghost = el('.sim-ghost');
  function drawGhost(at) {
    const stamp = controls && LIFE_STAMPS[controls.tool];
    ghost.hidden = !at || !controls || canvas.dataset.input !== 'on' || canvas.hidden;
    if (ghost.hidden) return;
    if (ghost.width !== boardW || ghost.height !== boardH) { ghost.width = boardW; ghost.height = boardH; }
    const g = ghost.getContext('2d');
    g.clearRect(0, 0, boardW, boardH);
    g.fillStyle = g.strokeStyle = seat >= 0 ? seatColour(seat).hex : WATCHER_COLOUR.hex;
    // Drawing or erasing: the one cell under the cursor (the keyboard cursor shows here too)
    if (!stamp) {
      g.globalAlpha = 0.6;
      g.fillRect(at[0], at[1], 1, 1);
      g.globalAlpha = 1;
      return;
    }
    const cells = stampCells(controls.tool, at[0], at[1], controls.facing, boardW, boardH);
    if (cells) for (const [x, y] of cells) g.fillRect(x, y, 1, 1);
    else {
      const [, x, y] = stampInput(controls.tool, at[0], at[1], 0, boardW, boardH);
      g.globalAlpha = 0.35;
      g.fillRect(x, y, Math.min(stamp.w, boardW - x), Math.min(stamp.h, boardH - y));
      g.globalAlpha = 1;
    }
  }

  // Game keys work while the view has focus and this tab holds a seat (desktop-keys.mjs `within`)
  const unregister = [];
  const register = def => {
    try {
      unregister.push(desktopShortcuts().register({ ...def, id: 'sim.' + win.id + '.' + def.id, group: app.title,
        within: canvas, when: () => canvas.dataset.input === 'on' }));
    } catch (e) { report(e); }
  };
  let controls, hoverCell = null, resetTouch = () => {};
  // Whether a Life cell is alive in the frame on screen: one pixel per cell, empty cells are the
  // engine's background colour (life-engine.wat render); undefined before the first frame
  const lifeAlive = (x, y) => {
    if (!canvas.width || x >= canvas.width || y >= canvas.height) return undefined;
    try {
      const [r, g, b] = canvas.getContext('2d', { alpha: false }).getImageData(x, y, 1, 1).data;
      return !(r === 7 && g === 10 && b === 16);
    } catch { return undefined; }
  };
  if (app.pointer === 'life') {
    el('.sim-tools').hidden = false;
    controls = lifeControls(canvas, app, el('.sim-tool-list'), name => {
      for (const b of root.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === name));
      btn('turn').hidden = !LIFE_STAMPS[name]?.turns;
    }, at => { hoverCell = at && { x: at[0], y: at[1] }; drawGhost(at); }, register, lifeAlive);
    if (openCanvas) {
      canvas.addEventListener('pointerdown', () => { void ensureOpenCanvasSeat(); }, true);
    }
    btn('pause').onclick = () => { void ensureOpenCanvasSeat(); controls.action(root.dataset.paused === 'true' ? 'resume' : 'pause'); };
    btn('step').onclick = () => { void ensureOpenCanvasSeat(); controls.action('step'); };
    btn('clear').onclick = () => { void ensureOpenCanvasSeat(); controls.action('clear'); };
    btn('speed').onchange = () => { void ensureOpenCanvasSeat(); controls.action('speed', Number(btn('speed').value)); };
  } else controls = keyControls(canvas, app, register, () => resetTouch());
  // The canvas in words for screen readers, from the heads-up values and the lobby (game-descriptions.mjs, UX8b)
  const described = mountCanvasDescription(canvas, { kind: app.pointer === 'life' ? 'life' : 'doom', read: () => {
    const players = root.dataset.players && JSON.parse(root.dataset.players);
    return players && { values: players[Math.max(seat, 0)], seat, players: lobby().players,
      cursor: hoverCell && { ...hoverCell, alive: app.pointer === 'life' ? lifeAlive(hoverCell.x, hoverCell.y) : undefined } };
  } });

  // Touch controls (catalog `touch`): a stick and buttons over the view, on by default on a touch screen
  let touchOn = false;
  const showTouch = () => {
    const hidden = !touchOn || seat < 0 || canvas.hidden;
    if (hidden && !el('.sim-touch').hidden) resetTouch();
    el('.sim-touch').hidden = hidden;
  };
  if (app.touch) {
    touchOn = Boolean(globalThis.matchMedia?.('(pointer: coarse)').matches);
    const toggle = btn('touch');
    toggle.hidden = false;
    toggle.setAttribute('aria-pressed', String(touchOn));
    toggle.onclick = () => { touchOn = !touchOn; toggle.setAttribute('aria-pressed', String(touchOn)); showTouch(); };
    const state = { stick: [0, 0], held: new Set() };
    const push = () => controls.setTouch({ stick: state.stick, held: [...state.held].map(i => app.touch.buttons[i].slice(0, 2)) });
    const stick = el('.sim-stick'), knob = stick.querySelector('span');
    resetTouch = () => {
      state.stick = [0, 0];
      state.held.clear();
      knob.style.transform = '';
      push();
    };
    const moveStick = e => {
      const box = stick.getBoundingClientRect(), r = box.width / 2;
      const dx = Math.max(-1, Math.min(1, (e.clientX - box.left - r) / r)), dy = Math.max(-1, Math.min(1, (e.clientY - box.top - r) / r));
      state.stick = [dx, dy];
      knob.style.transform = `translate(${dx * r * 0.6}px, ${dy * r * 0.6}px)`;
      push();
    };
    stick.onpointerdown = e => { e.preventDefault(); stick.setPointerCapture(e.pointerId); moveStick(e); };
    stick.onpointermove = e => { if (stick.hasPointerCapture(e.pointerId)) moveStick(e); };
    stick.onpointerup = stick.onpointercancel = stick.onlostpointercapture = () => { state.stick = [0, 0]; knob.style.transform = ''; push(); };
    el('.sim-touch-buttons').replaceChildren(...app.touch.buttons.map(([, , text, title], i) => {
      const b = button(text, { title, label: title });
      b.onpointerdown = e => { e.preventDefault(); b.setPointerCapture(e.pointerId); state.held.add(i); push(); };
      b.onpointerup = b.onpointercancel = b.onlostpointercapture = () => { state.held.delete(i); push(); };
      b.oncontextmenu = e => e.preventDefault();
      return b;
    }));
  }

  // What has arrived of the app's data, out of its size (download-progress.mjs), while a match loads
  let loadingReport = null;
  async function data() {
    asset ??= simulationData(app, text => loadingReport?.(text));
    asset.catch(() => { asset = null; });
    return (await asset).bytes;
  }
  // The newest base at or before `until`: a snapshot no attestation contradicts, else the origin
  function basePlan(sim, until, skip = new Set()) {
    const own = sim.snaps.filter(s => s.tick <= until && !skip.has(s.tick) && (sim.split === null || s.tick < sim.split)).at(-1);
    const snap = own ?? (skip.has('origin') ? null : sim.origin?.snap ?? null);
    const from = own ? own.tick / S : sim.origin ? sim.origin.from : 0;
    return { snap, from, tick: snap ? snap.tick : from * S };
  }
  // Sealed segments, inline or on tape files (merged ones too), and snapshots: sim-tape.mjs
  const { segmentsFrom, snapshotBytes } = simTape(os, S, session);
  // A replay worker: builds the state at `until` from the best base, reporting final digests
  let replayer = null, replayerLoaded = false;
  async function rebuild(until, base = basePlan(current.sim, until)) {
    replayer ??= engineWorker();
    const state = base.snap ? await snapshotBytes(base.snap) : null;
    const segments = await segmentsFrom(current.sim, base.from, until);
    const bytes = replayerLoaded ? undefined : await data();
    const result = await replayer.call('replay', { spec: app, bytes, state, digest: base.snap?.state,
      tick: base.tick, segments, until }, state ? [state.buffer] : []);
    replayerLoaded = true;
    return result;
  }

  // The invite link: this window (desktop-links.mjs). Whoever opens it plays while there is room
  function gameLinkUrl() {
    const url = new URL(location.href);
    url.searchParams.delete('demo');
    const { branch } = parseRouteHash(location.hash, { defaultPath: '/' });
    url.hash = formatRouteHash(desktopLinkPath({ kind: 'window', id: current.id }), { branch, defaultPath: '/' });
    return url.href;
  }
  // Automatic place claim + sleek Start Overlay for real-time games (Freedoom), and
  // zero-ceremony instant play for open-canvas simulations (Game of Life).
  let joining = false, leaving = false, focusOnBoot = false, userLeftSeat = false, overlayDismissed = !gated;
  let claimRetry = null, claimTries = 0;
  async function claimSeatAutomatically({ start = false } = {}) {
    clearTimeout(claimRetry);
    claimRetry = null;
    if (!canWrite() || seat >= 0 || joining || closed || userLeftSeat) return false;
    if (lobby().place < 0) return false;
    joining = joined = true;
    if (start) startOverride = focusOnBoot = true;
    renderLobby();
    try {
      // Any free place (this device's own first), picked by the log in its order, so people who
      // open the window together each play
      await setSeat({ id: current.id, client: tabId, join: true });
      claimTries = 0;
      return true;
    } catch (e) {
      joined = false;
      if (start) startOverride = focusOnBoot = false;
      // The log's refusal is its answer; a claim that never reached it is made again
      const retryMs = seatClaimRetryMs(e, claimTries++);
      if (retryMs === null) report(e);
      else if (!closed) claimRetry = setTimeout(() => { void claimSeatAutomatically({ start }); }, retryMs);
      return false;
    } finally {
      joining = false;
      renderLobby();
    }
  }
  async function ensureOpenCanvasSeat() {
    if (!openCanvas) return;
    await claimSeatAutomatically({ start: true });
  }
  // What a writer gets without pressing anything (sim-lobby `seatsItself`): a gated game seats it,
  // an open canvas only for its opener or on an empty board (anyone else sits by drawing)
  function seatAutomatically() {
    if (openCanvas) {
      if (current.owner === me.author || current.seats.every(s => !s)) void ensureOpenCanvasSeat();
    } else if (gated) void claimSeatAutomatically({ start: false });
  }
  // Join (the ⋯ panel, the palette): play again after stopping, or once there is room
  function joinGame() {
    userLeftSeat = false;
    return claimSeatAutomatically({ start: true });
  }
  // Stop playing (the ⋯ panel, the palette): release this tab's place and watch. Nothing seats it
  // again by itself; Join or the overlay's Play does
  async function stopPlaying() {
    if (seat < 0 || leaving) return;
    leaving = true;
    userLeftSeat = true;
    joined = false;
    renderLobby();
    try {
      await setSeat({ id: current.id, slot: seat, client: tabId, join: false, epoch: current.epoch });
      announce('You stopped playing and are watching');
    } catch (e) {
      userLeftSeat = false;
      joined = true;
      report(e);
    } finally {
      leaving = false;
      renderLobby();
    }
  }
  // The palette (Ctrl+K) offers the same while this window is focused (window-menu.mjs)
  const offCommand = addWindowCommand(w => {
    if (closed || !gated || w?.id !== current.id) return null;
    if (seat >= 0) return { id: 'stop-playing', text: 'Stop playing', run: () => void stopPlaying() };
    const view = lobby();
    return view.place >= 0 ? { id: 'join-game', text: view.returning ? 'Resume playing' : 'Join the game', run: () => void joinGame() } : null;
  });
  const options = button('⋯', { size: 'sm', label: 'More options',
    title: app.pointer === 'life' ? 'Speed, clear the board, verification and details' : 'Players, verification, recordings and details' });
  const extra = document.createElement('div');
  extra.className = 'sim-bar sim-extra';
  extra.hidden = true;
  let moreOpen = false;
  function setMore(open) {
    moreOpen = open;
    extra.hidden = !open;
    if (gated) el('.sim-people').hidden = !open;
    el('.sim-help').hidden = !open;
    readoutRow.hidden = !open && !status.textContent;
    options.setAttribute('aria-expanded', String(open));
  }
  root.classList.add('sim-compact');
  {
    const bar = el('.sim-bar');
    bar.querySelector('strong').hidden = true;
    if (app.pointer === 'life') {
      el('.sim-board-options').hidden = false;
      extra.append(el('.sim-board-options'));
    }
    extra.append(btn('verify'), el('.sim-net'));
    bar.after(extra);
    bar.append(options);
    options.setAttribute('aria-expanded', 'false');
    options.onclick = () => setMore(!moreOpen);
  }
  if (gated) {
    const startFromOverlay = async () => {
      if (joining) return;
      userLeftSeat = false;
      overlayDismissed = true;
      startOverride = true;
      focusOnBoot = true;
      unlockSound();
      if (seat < 0 && canWrite()) {
        await claimSeatAutomatically({ start: true });
      }
      renderLobby();
      if (!canvas.hidden) canvas.focus({ preventScroll: true });
    };
    btn('play').onclick = e => { e.stopPropagation(); void startFromOverlay(); };
    btn('stop').onclick = () => { void stopPlaying(); };
    btn('join').onclick = () => { void joinGame(); };
    btn('overlay-invite').onclick = e => {
      e.stopPropagation();
      showInvite({
        url: gameLinkUrl(),
        title: app.title,
        note: 'Share this link to play together in real time. Whoever opens it joins the game while there is room.',
      });
    };
    overlay.addEventListener('click', e => {
      if (e.target?.closest?.('[data-sim="overlay-invite"]')) return;
      void startFromOverlay();
    });
    overlay.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void startFromOverlay();
      }
    });
  }
  // Who plays (name, colour, a live dot when heard just now) and how many watch; no actions
  function renderRoster(list, view) {
    const items = view.players.map(player => {
      const li = document.createElement('li');
      li.className = 'sim-player';
      li.dataset.you = String(player.here);
      li.dataset.live = String(player.live && !player.here);
      if (player.away) li.dataset.away = 'true';
      li.style.setProperty('--player', player.colour);
      const state = player.away ? 'away' : player.live && !player.here ? 'heard just now' : '';
      li.title = player.colourName + (state ? ' · ' + state : '');
      const name = document.createElement('span');
      name.className = 'sim-player-name';
      name.textContent = player.name;
      const detail = document.createElement('span');
      detail.className = 'os-sr-only';
      detail.textContent = ', ' + player.colourName + (state ? ', ' + state : '');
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
  function renderLobby() {
    refreshLabels();
    const view = lobby();
    const watching = view.role === 'spectator';
    if (gated) {
      const showOverlay = !overlayDismissed && !canvas.hidden && !scrubbing;
      overlay.hidden = !showOverlay;
      if (showOverlay) {
        const playBtn = btn('play');
        playBtn.disabled = joining || leaving;
        playBtn.textContent = joining
          ? 'Joining…'
          : !watching
            ? (view.started ? '▶ Enter Game' : '▶ Play')
            : view.returning
              ? '▶ Resume Game'
              : view.place >= 0
                ? (view.started ? '▶ Join Game' : '▶ Play')
                : '▶ Watch Live';
        btn('overlay-invite').hidden = !canWrite() && view.free === 0;
        renderRoster(el('.sim-overlay-roster'), view);
      }
      btn('touch').hidden = !app.touch || watching;
      el('.sim-help span').textContent = 'Click the view for controls · ' + app.help;
      // The ⋯ panel: the same roster, Stop playing or Join, and the invite
      renderRoster(el('.sim-people .sim-roster'), view);
      const stopBtn = btn('stop'), joinBtn = btn('join');
      stopBtn.hidden = watching;
      stopBtn.disabled = leaving;
      joinBtn.hidden = !watching || view.place < 0;
      joinBtn.disabled = joining;
      joinBtn.textContent = joining ? 'Joining…' : view.returning ? '▶ Resume Game' : view.started ? '▶ Join Game' : '▶ Play';
    }
    root.dataset.role = view.role;
    root.dataset.started = String(view.started);
    if (openCanvas) {
      el('.sim-people').hidden = true;
      const liveText = view.role === 'player' ? 'Live' : canWrite() ? 'Click to draw' : 'Watching';
      el('.sim-role').replaceChildren(badge(liveText, view.role === 'player' ? 'accent' : 'info', { dot: view.role === 'player' }));
      el('.sim-watching').hidden = true;
    } else {
      const playing = view.role === 'player';
      const roleBadge = badge(playing ? "You're playing" : joining ? 'Joining…' : 'Watching', playing ? 'accent' : 'info',
        { dot: playing, title: view.headline });
      if (playing) roleBadge.style.setProperty('--os-accent', seatColour(view.seat).hex);
      el('.sim-role').replaceChildren(roleBadge);
      el('.sim-watching').hidden = !watching || canvas.hidden || !overlayDismissed;
    }
    const inviting = el('.sim-invite');
    inviting.hidden = !view.invite;
    if (view.invite) {
      inviting.firstElementChild.textContent = view.invite;
      if (!inviting.querySelector('button')) {
        const all = button('Invite friends', { variant: 'primary', title: 'Show a link and a QR code for this game' });
        all.dataset.sim = 'invite';
        all.onclick = () => showInvite({ url: gameLinkUrl(), title: app.title,
          note: 'This link opens this game. Whoever opens it joins while there is room and plays at once, from their own browser.' });
        inviting.append(all);
      }
    }
    showTouch();
  }

  function stop() {
    generation++;
    sound?.hush();
    live?.close();
    live = null;
    canvas.dataset.input = 'off';
    controls.clear?.();
    el('.sim-net').hidden = true;
    ghost.hidden = true;
    liveSeats = new Set();
  }

  // Boot from the newest usable snapshot plus the tape since, then run the match
  async function play() {
    stop();
    const gen = generation;
    const valid = () => !closed && gen === generation;
    const worker = engineWorker();
    const lifetime = new AbortController();
    live = { close() { lifetime.abort(); worker.close(); } };
    status.textContent = 'Loading…';
    el('.sim-intro p').textContent = 'Loading Wasm engine…';
    loadingReport = text => { if (valid()) { status.textContent = 'Loading · ' + text; el('.sim-intro p').textContent = text; } };
    try {
      const bytes = await data().finally(() => { loadingReport = null; });
      if (app.sound) sound ??= createSoundPlayer({ wad: bytes });
      let sim = current.sim, base, booted;
      const skip = new Set();
      for (;;) {
        base = basePlan(sim, sim.sealed * S, skip);
        const state = base.snap ? await snapshotBytes(base.snap).catch(() => null) : null;
        if (base.snap && !state) { skip.add(base.snap === sim.origin?.snap ? 'origin' : base.snap.tick); continue; }
        try {
          booted = await worker.call('boot', { spec: app, seat, bytes, state, digest: base.snap?.state,
            tick: base.tick }, state ? [state.buffer] : []);
          break;
        } catch (e) {
          if (!base.snap) throw e;
          skip.add(base.snap === sim.origin?.snap ? 'origin' : base.snap.tick);
        }
      }
      if (!valid()) return;
      sim = current.sim;
      const segments = await segmentsFrom(sim, base.from);
      if (!valid()) return;
      paint(canvas, booted.frame);
      showPlayers(booted.frame.players);
      soundable = !!booted.sound;
      renderSound();
      canvas.hidden = false;
      intro.hidden = true;
      status.textContent = '';
      readoutRow.hidden = !moreOpen;
      addDurable(segments);
      renderLobby();
      run({ worker, lifetime: lifetime.signal, valid, durable: { sealed: sim.sealed * S, segments } });
    } catch (e) {
      if (valid()) report(e);
    }
  }

  function run({ worker, lifetime, valid, durable }) {
    const link = createLiveLink({ profile, seat });
    const queue = [];
    let pendingDurable = durable, vacant = current.seats.flatMap((s, i) => s ? [] : [i]);
    let group = null;
    let lastSpectatorAt = -Infinity;
    try {
      group = joinSimulationGroup(session, current);
      group.open();
      viewersOf = () => group.viewers();
      labelsAt = -Infinity;
      let watchTimer = null;
      const announceWatcher = () => {
        if (seat < 0 && !document.hidden && valid()) {
          void group.signals.send('watch', { at: Date.now() }, { force: true }).catch(() => {});
        }
      };
      if (seat < 0) {
        announceWatcher();
        watchTimer = setInterval(announceWatcher, 10_000);
      }
      lifetime.addEventListener('abort', () => {
        if (watchTimer) clearInterval(watchTimer);
        group.close();
        viewersOf = () => [];
      }, { once: true });
      void (async () => {
        for await (const frame of group.signals.subscribe({ topics: ['sim', 'watch'], signal: lifetime })) {
          if (frame.topic === 'watch') {
            if (frame.authorId !== session.identity.publicKey) lastSpectatorAt = performance.now();
            continue;
          }
          const from = current.seats.findIndex(s => s?.author === frame.authorId);
          if (from < 0) continue;
          const facts = link.receive(frame.authorId, from, frame.payload);
          queue.push(...facts);
          if (activity?.add(facts)) renderFeed();
        }
      })().catch(() => {});
    } catch { /* No live signals here: the log alone carries every seat's inputs, seconds late */ }
    // The match time: the newest committed segment, then what peers say
    const committedEnd = Math.max(durable.sealed, ...current.sim.open.map(([k]) => (k + 1) * S));
    let base = performance.now() - committedEnd * 1000 / profile.hz;
    let lastTarget = committedEnd, sampled = committedEnd - 1, busy = false, sent = 0;
    const own = new Map();
    // Every open segment this seat has not committed yet: the seal waits for each holder's fact
    let committed = seat >= 0 ? current.sim.sealed : Infinity, lastMark = 0;
    let lastSnapTick = current.sim.snaps.at(-1)?.tick ?? current.sim.start * S, snapping = false, compacting = false, merging = false, uploadCooldownUntil = 0;
    canvas.dataset.input = (seat >= 0 && overlayDismissed) ? 'on' : 'off';
    if (focusOnBoot && seat >= 0 && overlayDismissed) {
      focusOnBoot = false;
      if (root.contains(document.activeElement) || document.activeElement === document.body)
        canvas.focus({ preventScroll: true });
    }
    live.update = w => {
      const sim = w.sim;
      // Queued after anything not yet sent (the boot's tape); a later copy of a segment wins
      const segments = foldSegments(sim);
      pendingDurable = { sealed: sim.sealed * S, segments: [...(pendingDurable?.segments ?? []), ...segments] };
      vacant = w.seats.flatMap((s, i) => s ? [] : [i]);
      lastSnapTick = Math.max(lastSnapTick, sim.snaps.at(-1)?.tick ?? 0);
      addDurable(segments);
    };
    // The connection readout: honest numbers from the live link and the engine's corrections
    const rollbacks = [];
    let netAt = 0, heldNow = false, lastSnapDigest = null, hadInputSinceSnap = false, lastActiveSegment = -Infinity;
    const isNeutralInput = vector => Array.isArray(vector) && vector.every((v, i) => v === profile.neutral[i]);
    // Whether this seat writes the shared snapshots and tapes: the lowest seat whose holder is here
    const writer = () => {
      if (seat < 0) return false;
      const here = new Set([session.identity.publicKey, ...(group?.viewers().map(v => v.device) ?? [])]);
      return current.seats.findIndex(s => s && here.has(s.author)) === seat;
    };
    let inFlightCommits = 0;
    // Segment k's inputs, standing for this seat's idle segments [from, k) too
    const commit = (k, from = k) => {
      const vectors = Array.from({ length: S }, (_, i) => own.get(k * S + i) ?? profile.neutral);
      for (let i = 0; i < S; i++) own.delete(k * S + i);
      const mark = [...finals].filter(([t]) => t > lastMark).at(-1);
      if (mark) lastMark = mark[0];
      const args = { id: current.id, seat, k, runs: encodeRuns(vectors), ...(from < k && { from }), ...(mark && { mark }) };
      inFlightCommits++;
      void (async () => {
        try {
          const op = await session.command('simInput', args,
            { operationId: `sim.${current.id}.${seat}.${k}.${session.identity.publicKey.slice(0, 12)}` });
          const done = await op.materialized();
          if (done.outcome !== 'accepted' && valid())
            status.textContent = done.rejectionCode === 'wm:sim_sealed'
              ? 'Your inputs reached the log after the segment sealed; the others see you idle there.'
              : 'Input refused · ' + (done.rejectionCode ?? 'refused');
        } catch (e) {
          if (/RATE_LIMITED/u.test(String(e?.code ?? e?.message ?? e))) uploadCooldownUntil = performance.now() + 60_000;
          if (valid()) report(e);
        } finally { inFlightCommits--; }
      })();
    };
    const snapshot = async tick => {
      snapping = true;
      lastSnapTick = tick;
      try {
        const state = await worker.call('final', { tick });
        if (!state || !valid()) return;
        const packed = await encode(state.bytes);
        if (packed.blob.size > 4194304) return;
        if (packed.digest === lastSnapDigest) { hadInputSinceSnap = false; return; }
        const file = 'sim-' + crypto.randomUUID();
        // Omit redundant PNG preview blob on automatic background snapshots to halve CAS uploads.
        const op = await writeChunked({ session, operationId: 'sim.snap.' + file, blob: packed.blob, closed: () => !valid(), preview: null, visibility: contentVisibility,
          wm: { command: 'simSnapshot', arguments: { id: current.id, tick, state: state.digest,
            point: { file, size: packed.blob.size, length: state.bytes.length, digest: packed.digest, gzip: packed.gzip } } } });
        await op.materialized();
        lastSnapDigest = packed.digest;
        hadInputSinceSnap = false;
      } catch (err) {
        if (/RATE_LIMITED/u.test(String(err?.code ?? err?.message ?? err))) uploadCooldownUntil = performance.now() + 60_000;
        throw err;
      } finally { snapping = false; }
    };
    const compact = async () => {
      compacting = true;
      try {
        // The oldest inline segments with inputs, 24 at most, onto a tape file (simulationLedger tape)
        const sim = current.sim, inside = sim.tail.slice(0, 24);
        const to = sim.tail.length > inside.length ? sim.tail[inside.length][0] : sim.sealed;
        await upload('tape-', tapeText(sim.base, to, inside), 'simTape', { from: sim.base, to });
      } finally { compacting = false; }
    };
    const merge = async () => {
      merging = true;
      try {
        // Many tape records: merge a run of them into one index file a level up (simulationLedger merge)
        const plan = tapeMerge(current.sim.tape, { at: writer() ? 16 : 24 });
        if (plan) await upload('tapes-', indexText(plan.from, plan.to, plan.records), 'simMerge', { from: plan.from, to: plan.to },
          ref => linkTapes(session, ref, plan.records));
      } finally { merging = false; }
    };
    const upload = async (prefix, text, command, args, link = null) => {
      try {
        const bytes = new TextEncoder().encode(text);
        const file = prefix + crypto.randomUUID();
        const op = await writeChunked({ session, operationId: 'sim.tape.' + file, blob: new Blob([bytes]), closed: () => !valid(), visibility: contentVisibility, link,
          wm: { command, arguments: { id: current.id, ...args, point: { file, size: bytes.length, digest: await fingerprint(bytes) } } } });
        await op.materialized();
      } catch (err) {
        if (/RATE_LIMITED/u.test(String(err?.code ?? err?.message ?? err))) uploadCooldownUntil = performance.now() + 60_000;
        throw err;
      }
    };

    async function frame() {
      if (!valid() || busy) return;
      busy = true;
      try {
        let target = Math.floor((performance.now() - base) * profile.hz / 1000);
        const peers = link.peers().filter(p => p.seat !== seat);
        // A gated match holds at tick 0 until the player clicks Play (or a peer starts ahead)
        let held = false;
        if (gated && seat >= 0 && !startOverride && !matchStarted(current.sim)) {
          const view = lobby(), startTick = current.sim.start * S;
          held = !overlayDismissed || clockHeld({ seat, started: view.started, allReady: view.allReady, override: startOverride,
            peerAhead: peers.some(p => p.now > startTick) });
        }
        canvas.dataset.input = (seat >= 0 && overlayDismissed) ? 'on' : 'off';
        if (held !== heldNow) { heldNow = held; renderLobby(); }
        if (held) {
          base = performance.now() - lastTarget * 1000 / profile.hz;
          target = lastTarget;
        } else if (seat < 0) {
          // Players advance the match; a viewer follows them, or the log when nobody plays live
          const sim = current.sim;
          const logged = Math.max(sim.sealed * S, ...sim.open.map(([k]) => (k + 1) * S));
          target = peers.length ? Math.max(lastTarget, ...peers.map(p => p.now)) : Math.max(lastTarget, logged);
          base = performance.now() - target * 1000 / profile.hz;
        } else {
          // Never behind the log's newest segment: a seat committed it early (it paused or stepped
          // there) or its clock runs ahead. Live frames say the same sooner; the log says it always
          const sim = current.sim;
          const logged = Math.max(sim.sealed * S, ...sim.open.map(([k]) => (k + 1) * S));
          if (logged > target) { base -= (logged - target) * 1000 / profile.hz; target = logged; }
          if (peers.length) {
            // Catch up to the furthest peer; never predict more than `window` past the slowest one
            const ahead = Math.max(...peers.map(p => p.now));
            if (ahead > target + 2) { base -= (ahead - target) * 1000 / profile.hz; target = ahead; }
            const slowest = Math.min(...peers.map(p => p.latest - profile.delay));
            if (target - slowest > profile.window && target > lastTarget) {
              base += (target - lastTarget) * 1000 / profile.hz;
              target = lastTarget;
            }
          }
        }
        target = Math.max(target, lastTarget);
        if (seat >= 0) {
          const sampledNow = [];
          for (let t = sampled + 1; t <= target; t++) {
            const vector = controls.sample();
            const atTick = t + profile.delay;
            if (!isNeutralInput(vector)) {
              hadInputSinceSnap = true;
              lastActiveSegment = Math.max(lastActiveSegment, Math.floor(atTick / S));
              own.set(atTick, vector);
            }
            link.push(atTick, vector);
            queue.push([seat, atTick, vector]);
            sampledNow.push([seat, atTick, vector]);
            // Pausing, or stepping a paused board, skips to the end of its segment, which this seat
            // then commits below: the paused moment is sealed once every holder's fact folds
            const end = app.pointer === 'life'
              ? lifePauseEnd(vector, { atTick, paused: root.dataset.paused === 'true', segment: S, limit: profile.limit }) : null;
            if (end !== null && end > target) {
              base -= (end - target) * 1000 / profile.hz;
              target = end;
              root.dataset.closed = String(end);
            }
          }
          if (activity?.add(sampledNow)) renderFeed();
        }
        sampled = target;
        // No tick, input, correction or connection readout due. Avoid a worker round trip.
        if (!needsStep(target, lastTarget, queue.length, pendingDurable, performance.now() - netAt)) return;
        // A log update can arrive while the worker is busy. Keep it for the next step.
        const submitted = pendingDurable;
        const step = await worker.call('step', { live: queue.splice(0), durable: submitted, vacant, target });
        if (pendingDurable === submitted) pendingDurable = null;
        if (!valid()) return;
        if (step.lost) { void play(); return; }
        lastTarget = step.tick;
        durable.sealed = step.sealed;
        hear(step);
        if (step.frame) {
          paint(canvas, step.frame);
          showPlayers(step.frame.players);
          root.dataset.tick = step.tick;
          root.dataset.digest = step.digest;
        }
        for (const [t, digest] of step.finals) {
          finals.set(t, digest);
          root.dataset.final = t + ':' + digest;
          if (finals.size > 256) finals.delete(finals.keys().next().value);
        }
        root.dataset.sealed = step.sealed;
        if (step.rolledBack) root.dataset.rollback = step.rolledBack;
        // Send this seat's unacknowledged inputs (at most ~18 fps) whenever a peer, spectator
        // ('watch' signal), or presence viewer is in this window — never flood the relay while solo.
        const hasSpectatorPing = performance.now() - lastSpectatorAt < 25_000;
        const hasRemoteViewer = peers.length > 0 || hasSpectatorPing || (group?.viewers?.()?.length ?? 0) > 0;
        if (seat >= 0 && group && hasRemoteViewer && !document.hidden && step.tick - sent >= Math.ceil(profile.hz / 18)) {
          sent = step.tick;
          // Use bypassAloneGate (not force) so spectator streaming works before presence settles
          // while still honoring the relay rate cap so background ticks never flood the Worker.
          void group.signals.send('sim', link.packet(step.tick, step.sealed), { bypassAloneGate: true }).catch(() => {});
        }
        const canUploadNow = performance.now() >= uploadCooldownUntil;
        if (seat >= 0 && canUploadNow) {
          committed = Math.max(committed, current.sim.sealed);
          // Idle segments need no write of their own (none while everyone watches). After its last
          // input this seat covers `lag` more, so the lag rule seals it past a silent holder; while
          // another holder has a fact open it covers up to its own clock, so the seal waits on nobody
          const peerHasOpen = current.sim.open.some(([seg]) => seg >= current.sim.sealed);
          const readySeg = Math.floor(step.tick / S) - 1;
          const targetCommitSeg = peerHasOpen ? readySeg : Math.min(readySeg, lastActiveSegment + profile.lag);
          // One fact per segment with inputs, each standing for the idle stretch before it: catching
          // up after any idle time is one write. What this seat covers already (a reload) stays
          const sim = current.sim;
          const active = new Set([...own.keys()].map(t => Math.floor(t / S)));
          const covered = k => sim.open.some(([kk, perSeat]) => kk === k && perSeat[seat]) ||
            sim.idle.some(([s, f, t]) => s === seat && k >= f && k < t);
          for (const fact of seatFacts(committed, targetCommitSeg, k => active.has(k), covered)) {
            if (inFlightCommits >= 2) break;
            commit(fact.k, fact.from);
            committed = fact.k + 1;
          }
        }
        const sim = current.sim, interval = (app.snapshotSeconds ?? 240) * profile.hz;
        const latest = [...finals.keys()].at(-1) ?? 0;
        const backup = writer() ? 1 : 2;
        if (seat >= 0 && canUploadNow && !snapping && !document.hidden && hadInputSinceSnap &&
            latest - lastSnapTick >= interval * backup && latest > sim.start * S)
          void snapshot(latest).catch(() => {});
        // The writer compacts and merges; the others step in a little later, before the reducer's bounds
        if (seat >= 0 && canUploadNow && !compacting && sim.tail.length >= (backup === 1 ? 24 : 28)) void compact().catch(() => {});
        if (seat >= 0 && canUploadNow && !merging && !compacting && tapeMerge(sim.tape, { at: backup === 1 ? 16 : 24 })) void merge().catch(() => {});
        renderStatus(step, peers.length, held);
        const now = performance.now();
        if (step.rolledBack) rollbacks.push([now, step.rolledBack]);
        while (rollbacks.length && now - rollbacks[0][0] > 2000) rollbacks.shift();
        if (now - netAt > 250) {
          netAt = now;
          const stats = netStats({ seat, tick: step.tick, sealed: step.sealed, hz: profile.hz, delay: profile.delay, peers,
            rollbacks: rollbacks.map(r => r[1]) });
          const net = el('.sim-net');
          net.hidden = false;
          net.dataset.level = stats.level;
          Object.assign(net.dataset, { rollback: stats.rollback, predicted: stats.predicted, behind: stats.behind,
            open: stats.open, delay: stats.inputDelayMs });
          el('.sim-net-text').textContent = stats.text;
          const heard = new Set(peers.map(p => p.seat));
          if ([...heard].sort().join() !== [...liveSeats].sort().join()) { liveSeats = heard; renderLobby(); }
        }
      } catch (e) {
        if (valid()) report(e);
      } finally { busy = false; }
    }
    const timer = setInterval(() => void frame(), Math.max(8, Math.floor(500 / profile.hz)));
    lifetime.addEventListener('abort', () => clearInterval(timer), { once: true });
  }

  function showPlayers(players) {
    if (!players) return;
    const values = players[Math.max(seat, 0)];
    el('.sim-hud').textContent = (app.hud || []).map(([field, label]) => label + ' ' + values[field]).join(' · ');
    root.dataset.players = JSON.stringify(players);
    if (values.paused !== undefined) {
      root.dataset.paused = String(values.paused);
      btn('pause').textContent = values.paused ? 'Resume' : 'Pause';
    }
    // The shared speed, unless someone here is choosing one
    if (values.speed !== undefined && LIFE_SPEEDS[values.speed] && document.activeElement !== btn('speed'))
      btn('speed').value = String(values.speed);
  }
  function renderStatus(step, peers, held = false) {
    if (held) {
      status.textContent = 'Ready · click Play to start';
      return;
    }
    status.textContent = (seat >= 0 ? 'Playing' : 'Watching') + ' · Tick ' + step.tick +
      ' · sealed ' + step.sealed + ' · ' + (peers ? peers + (peers === 1 ? ' player' : ' players') + ' live' : 'solo') +
      (current.sim.split !== null ? ' · replicas disagree at tick ' + current.sim.split : '');
  }

  // Rewind: scrub sealed moments in a separate engine; take over forks the match there
  let scrubbing = false, scrubJob = 0;
  const thumbStops = [];
  function refreshTimeline() {
    const sim = current.sim;
    range.min = String(sim.start);
    range.max = String(sim.sealed);
    btn('takeover').disabled = !canWrite();
    const thumbs = el('.sim-thumbs');
    if (thumbs.dataset.count === String(sim.snaps.length)) return;
    thumbs.dataset.count = String(sim.snaps.length);
    for (const stop of thumbStops.splice(0)) stop();
    thumbs.replaceChildren(...sim.snaps.map(snap => {
      const b = document.createElement('button');
      b.className = 'sim-thumb';
      b.title = 'Tick ' + snap.tick;
      b.onclick = () => { range.value = String(snap.tick / S); void scrub(); };
      const c = document.createElement('canvas');
      b.append(c);
      // One replay per thumbnail: only for those scrolled into view
      thumbStops.push(whenNearScreen(b, () => rebuild(snap.tick, { snap, from: snap.tick / S, tick: snap.tick }).then(r => paint(c, r.frame)).catch(() => {}), { rootMargin: '0px 160px' }));
      return b;
    }));
  }
  async function scrub() {
    const job = ++scrubJob;
    const tick = Number(range.value) * S;
    el('.sim-at').textContent = 'Tick ' + tick + ' · ' + (tick / profile.hz).toFixed(0) + ' s';
    try {
      const result = await rebuild(tick);
      if (job !== scrubJob || !scrubbing) return;
      paint(preview, result.frame);
      preview.hidden = false;
      canvas.hidden = true;
      root.dataset.scrub = tick + ':' + result.digest;
    } catch (e) { report(e); }
  }
  range.oninput = () => void scrub();
  btn('rewind').onclick = () => {
    scrubbing = true;
    timeline.hidden = false;
    refreshTimeline();
    range.value = range.max;
    void scrub();
  };
  btn('live').onclick = () => {
    scrubbing = false;
    timeline.hidden = true;
    preview.hidden = true;
    canvas.hidden = !live;
    renderLobby();
  };
  btn('takeover').onclick = async () => {
    btn('takeover').disabled = true;
    try { await fork(Number(range.value) * S); } catch (e) { report(e); } finally { btn('takeover').disabled = !canWrite(); }
  };
  // Recordings: save this match so far, play saved ones back like a video (recording-ui.mjs)
  const recordings = recordingButtons({ os, session, app, current: () => current, canWrite,
    fork: tick => fork(Math.max(tick, current.sim.start * S)), adopt, windowOf,
    people: () => (refreshLabels(), current.seats.filter(Boolean).map(s => (s.author === me.author ? myLabel() : labels.get(s.author)) ?? 'A player')),
    savedBy: () => myLabel() ?? 'Someone' });
  extra.append(recordings.list);
  btn('takeover').after(recordings.save);

  // Verify: rebuild from the snapshot before the newest one (or the match's base) to the sealed
  // tick in a separate engine; every boundary must match this replica, the snapshots and the marks
  btn('verify').onclick = async () => {
    btn('verify').disabled = true;
    status.textContent = 'Verifying…';
    try {
      const sim = current.sim, until = sim.sealed * S;
      const snaps = sim.snaps.filter(s => s.tick < until && (sim.split === null || s.tick < sim.split));
      const base = snaps.length >= 2 ? { snap: snaps.at(-2), from: snaps.at(-2).tick / S, tick: snaps.at(-2).tick }
        : basePlan(sim, 0);
      const result = await rebuild(until, base);
      const check = stretchCheck(result.finals, [...sim.snaps.map(s => [s.tick, s.state, 'snapshot']), ...sim.marks.map(m => [m[0], m[1], 'the ' + seatColour(m[2]).name + ' player']),
        ...[...finals].map(([t, d]) => [t, d, 'this replica'])]);
      if (check.outcome === 'verified') {
        root.dataset.verified = until + ':' + result.digest;
        status.textContent = 'Verified ticks ' + base.tick + '–' + until + ' · ' + check.compared + ' digests agree · ' + result.digest;
      } else {
        // A stretch with no sealed digest in it checked nothing: it is not verified
        delete root.dataset.verified;
        status.textContent = check.wrong ? 'Mismatch at tick ' + check.wrong[0] + ' against ' + check.wrong[2]
          : 'Nothing to compare yet: no sealed digest in ticks ' + base.tick + '–' + until + '. Play on, then verify again.';
      }
    } catch (e) { report(e); } finally { btn('verify').disabled = false; }
  };

  // A spectator's engine parked while its window is off stage or its tab is hidden (visibility
  // below). A window mounted off stage starts parked: nothing boots until it is shown.
  let onStage = visible;
  const shownHere = () => onStage && !document.hidden;

  // Sound (catalog `sound`, Freedoom): on for a seated player, off for a spectator until turned on;
  // the button overrides either. Browsers allow audio only after a click or key press in the page,
  // so the player starts on the first one in this view. Hidden or muted, nothing plays.
  let sound = null, soundChoice = null, lastPlayers = null, soundable = false;
  const soundOn = () => soundChoice ?? seat >= 0;
  function renderSound() {
    // Shown once the booted engine reports its sounds (an engine built without them has none)
    const b = btn('sound');
    b.hidden = !app.sound || !soundable;
    if (b.hidden) return;
    const on = soundOn(), waiting = on && sound && !sound.running;
    b.setAttribute('aria-pressed', String(on));
    b.textContent = on ? '🔊' : '🔇';
    b.setAttribute('aria-label', on ? 'Mute sound' : 'Unmute sound');
    b.title = on ? (waiting ? 'Sound starts after you click or press a key in the game' : 'Mute this game')
      : seat < 0 ? 'Hear the match while you watch' : 'Turn the game sound on';
  }
  const unlockSound = () => { if (app.sound && soundOn()) { sound?.unlock(); setTimeout(renderSound, 50); } };
  if (app.sound) {
    root.addEventListener('pointerdown', unlockSound, true);
    root.addEventListener('keydown', unlockSound, true);
    btn('sound').onclick = () => {
      soundChoice = !soundOn();
      if (soundChoice) unlockSound();
      else sound?.hush();
      renderSound();
      announce(soundChoice ? 'Sound on' : 'Sound off');
    };
    renderSound();
  }
  // What a step started, heard as the viewed marine hears it, only while this window is shown
  function hear(step) {
    if (step.frame?.players) lastPlayers = step.frame.players;
    if (!step.sounds || !sound || !soundOn() || !shownHere()) return;
    sound.play(step.sounds, lastPlayers?.[Math.max(seat, 0)]);
  }
  let parked = !shownHere();
  function update(w) {
    const prior = current;
    current = w;
    // Who came and went; a player who leaves mid-match stands still until someone else joins
    if (w.seats !== prior.seats) {
      refreshLabels();
      const started = matchStarted(w.sim);
      for (const change of seatChanges(prior.seats, w.seats, labels))
        notice(change.text + (change.kind === 'left' && started && !activity ? '; their character stands still until someone else joins' : ''),
          change.slot);
    }
    const next = w.seats.findIndex(mine);
    if (next !== seat && (joined || next < 0)) {
      seat = joined ? next : -1;
      root.dataset.seat = String(seat);
      renderSound();
      if (!parked || seat >= 0) {
        parked = false;
        void play();
      }
    } else if (live?.update && w.sim !== prior.sim) live.update(w);
    else if (live?.update && w.seats !== prior.seats) live.update(w);
    renderLobby();
    if (!timeline.hidden) refreshTimeline();
    // Someone who gains write access while the window is open plays as an opener does
    const can = canWrite();
    if (seatsItself({ canWrite: can, could: couldWrite, playing: seat >= 0, stopped: userLeftSeat })) seatAutomatically();
    couldWrite = can;
  }
  renderLobby();
  root.dataset.seat = '-1';
  // Opening the window plays at once, in any free place, in the background
  let couldWrite = canWrite();
  if (seatsItself({ canWrite: couldWrite, mounting: true })) seatAutomatically();
  if (parked) status.textContent = 'Paused while the window is hidden';
  else void play();
  // Lazy by default: a spectator's engine stops while the window is off stage and boots again from
  // the newest snapshot when it is shown. A seated player keeps running: the match needs its inputs.
  function visibility(value) {
    onStage = value;
    apply();
  }
  function apply() {
    const visible = shownHere();
    if (!visible) controls.clear?.();
    if (!visible && seat < 0 && live) {
      parked = true;
      stop();
      status.textContent = 'Paused while the window is hidden';
    } else if (visible && parked) {
      parked = false;
      void play();
    }
  }
  document.addEventListener('visibilitychange', apply);
  return {
    update,
    visibility,
    flush: async () => {},
    destroy() {
      closed = true;
      clearTimeout(claimRetry);
      offCommand();
      for (const off of unregister.splice(0)) off();
      document.removeEventListener('visibilitychange', apply);
      for (const stop of thumbStops.splice(0)) stop();
      controls.close();
      described.destroy();
      stop();
      sound?.close();
      replayer?.close();
    },
  };
}

/**
 * Private/solo simulation runner for `runtime: 'fixed'` engines (Freedoom, Game of Life)
 * when launched in Private Persisted OS mode — zero network, zero seats friction, instant play.
 */
export function mountLocalSimulation(body, { app, visible = true, onReady = null, onStartCoop = null }) {
  const profile = simulationProfile(app);
  const isLife = app.pointer === 'life';
  const isFreedoom = app.id === 'freedoom';
  const showStartOverlay = Boolean(app.lobby);
  const root = document.createElement('section');
  root.className = 'sim-view sim-compact';
  root.innerHTML = `
    <div class="sim-bar">
      <span class="sim-role" aria-live="polite"></span>
      <output class="sim-hud"></output>
      <button data-sim="touch" hidden aria-pressed="false" title="Show on-screen controls for a touch screen">Touch</button>
      <button data-sim="sound" hidden aria-pressed="false"></button>
      <button data-sim="coop" hidden title="Launch or join a Shared VM for real-time P2P multiplayer">Multiplayer ↗</button>
      <button data-sim="restart" title="Restart from the beginning">↺ Restart</button>
    </div>
    <div class="sim-tools" hidden><span class="sim-tool-list"></span>
      <button data-sim="pause">Pause</button><button data-sim="step" title="Advance one generation">Step</button></div>
    <div class="sim-board-options" hidden>${LIFE_BOARD_OPTIONS}</div>
    <div class="sim-scene">
      <div class="sim-intro"><b></b><p></p></div>
      <canvas class="sim-live" tabindex="0" hidden></canvas>
      <canvas class="sim-ghost" aria-hidden="true" hidden></canvas>
      <div class="sim-overlay" hidden tabindex="-1">
        <div class="sim-overlay-card">
          <span class="sim-overlay-kicker">LOCAL WASM ENGINE · INSTANT SOLO</span>
          <h3 class="sim-overlay-title"></h3>
          <p class="sim-overlay-sub"></p>
          <div class="sim-overlay-actions">
            <button type="button" class="os-btn primary sim-overlay-play" data-sim="play">▶ Play Solo</button>
            <button type="button" class="os-btn" data-sim="overlay-coop" hidden>Play multiplayer →</button>
          </div>
          <div class="sim-overlay-keys"></div>
        </div>
      </div>
      <div class="sim-touch" hidden><div class="sim-stick" aria-label="Move" role="application"><span></span></div>
        <div class="sim-touch-buttons"></div></div>
    </div>
    <div class="sim-controls-strip" aria-label="Controls"></div>
    <div class="sim-readout" hidden><span role="status"></span></div>`;
  body.replaceChildren(root);
  const el = s => root.querySelector(s), btn = name => el('[data-sim="' + name + '"]');
  const canvas = el('.sim-live'), ghost = el('.sim-ghost'), intro = el('.sim-intro'), overlay = el('.sim-overlay');
  const status = el('.sim-readout [role=status]'), readoutRow = el('.sim-readout');
  el('.sim-intro b').textContent = app.title;
  el('.sim-intro p').textContent = 'Loading Wasm engine…';
  el('.sim-overlay-title').textContent = app.title;
  el('.sim-overlay-sub').textContent = isFreedoom
    ? 'Play Doom Clone solo right now in WebAssembly — or launch a Shared VM for 4-player P2P multiplayer.'
    : (app.intro || 'Running locally in WebAssembly in your browser.');
  const localControlsMarkup = controlsHintHtml(app);
  el('.sim-overlay-keys').innerHTML = localControlsMarkup;
  el('.sim-controls-strip').innerHTML = (app.pointer ? '' : '<span class="sim-controls-lead">Click game to focus</span> · ') + localControlsMarkup;
  el('.sim-controls-strip').hidden = isLife;
  if (isLife) {
    // Speed and Clear board, behind ⋯ as in a shared board
    const more = button('⋯', { size: 'sm', label: 'More options', title: 'Speed and clear the board' });
    more.setAttribute('aria-expanded', 'false');
    more.onclick = () => {
      const open = el('.sim-board-options').hidden;
      el('.sim-board-options').hidden = !open;
      more.setAttribute('aria-expanded', String(open));
    };
    el('.sim-bar').append(more);
  }
  el('.sim-role').replaceChildren(badge(isLife ? 'Live · Local Wasm' : 'Solo · Local Wasm', 'accent', { dot: true }));
  if (onStartCoop && (app.seats ?? 1) > 1) {
    const barCoop = btn('coop');
    barCoop.hidden = false;
    barCoop.textContent = 'Multiplayer ↗';
    barCoop.onclick = () => onStartCoop();
    const overlayCoop = btn('overlay-coop');
    overlayCoop.hidden = false;
    overlayCoop.textContent = isFreedoom ? 'Play 4-player multiplayer →' : 'Play together in a Shared VM →';
    overlayCoop.onclick = () => onStartCoop();
  }
  canvas.setAttribute('aria-label', app.title + ' · ' + app.help);

  let closed = false, onStage = visible, started = !showStartOverlay;
  let worker = null, timer = null, sound = null, soundable = false, soundChoice = true;
  let assetPromise = null, lastPlayers = null, paused = false;
  const shownHere = () => onStage && !document.hidden;
  const report = e => { status.textContent = e?.message || String(e); readoutRow.hidden = false; };

  const unregister = [];
  const register = def => {
    try {
      unregister.push(desktopShortcuts().register({ ...def, id: 'sim-local.' + app.id + '.' + def.id, group: app.title,
        within: canvas, when: () => canvas.dataset.input === 'on' }));
    } catch {}
  };
  const [boardW, boardH] = isLife ? [app.fields[1][2] + 1, app.fields[2][2] + 1] : [0, 0];
  let controls, resetTouch = () => {};
  const drawGhost = at => {
    if (!isLife) return;
    const stamp = controls && LIFE_STAMPS[controls.tool];
    ghost.hidden = !at || !controls || canvas.dataset.input !== 'on' || canvas.hidden;
    if (ghost.hidden) return;
    if (ghost.width !== boardW || ghost.height !== boardH) { ghost.width = boardW; ghost.height = boardH; }
    const g = ghost.getContext('2d');
    g.clearRect(0, 0, boardW, boardH);
    g.fillStyle = g.strokeStyle = seatColour(0).hex;
    if (!stamp) { g.globalAlpha = 0.6; g.fillRect(at[0], at[1], 1, 1); g.globalAlpha = 1; return; }
    const cells = stampCells(controls.tool, at[0], at[1], controls.facing, boardW, boardH);
    if (cells) for (const [x, y] of cells) g.fillRect(x, y, 1, 1);
    else {
      const [, x, y] = stampInput(controls.tool, at[0], at[1], 0, boardW, boardH);
      g.globalAlpha = 0.35; g.fillRect(x, y, Math.min(stamp.w, boardW - x), Math.min(stamp.h, boardH - y)); g.globalAlpha = 1;
    }
  };
  const lifeAlive = (x, y) => {
    if (!canvas.width || x >= canvas.width || y >= canvas.height) return undefined;
    try {
      const [r, g, b] = canvas.getContext('2d', { alpha: false }).getImageData(x, y, 1, 1).data;
      return !(r === 7 && g === 10 && b === 16);
    } catch { return undefined; }
  };
  if (isLife) {
    el('.sim-tools').hidden = false;
    controls = lifeControls(canvas, app, el('.sim-tool-list'), name => {
      for (const b of root.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === name));
      btn('turn').hidden = !LIFE_STAMPS[name]?.turns;
    }, at => drawGhost(at), register, lifeAlive);
    btn('pause').onclick = () => controls.action(paused ? 'resume' : 'pause');
    btn('step').onclick = () => controls.action('step');
    btn('clear').onclick = () => controls.action('clear');
    btn('speed').onchange = () => controls.action('speed', Number(btn('speed').value));
  } else {
    controls = keyControls(canvas, app, register, () => resetTouch());
  }

  let touchOn = Boolean(app.touch && globalThis.matchMedia?.('(pointer: coarse)').matches);
  const showTouch = () => {
    const hidden = !app.touch || !touchOn || !started || canvas.hidden;
    if (hidden && !el('.sim-touch').hidden) resetTouch();
    el('.sim-touch').hidden = hidden;
  };
  if (app.touch) {
    const toggle = btn('touch');
    toggle.hidden = false;
    toggle.setAttribute('aria-pressed', String(touchOn));
    toggle.onclick = () => { touchOn = !touchOn; toggle.setAttribute('aria-pressed', String(touchOn)); showTouch(); };
    const state = { stick: [0, 0], held: new Set() };
    const push = () => controls.setTouch({ stick: state.stick, held: [...state.held].map(i => app.touch.buttons[i].slice(0, 2)) });
    const stick = el('.sim-stick'), knob = stick.querySelector('span');
    resetTouch = () => { state.stick = [0, 0]; state.held.clear(); knob.style.transform = ''; push(); };
    const moveStick = e => {
      const box = stick.getBoundingClientRect(), r = box.width / 2;
      const dx = Math.max(-1, Math.min(1, (e.clientX - box.left - r) / r)), dy = Math.max(-1, Math.min(1, (e.clientY - box.top - r) / r));
      state.stick = [dx, dy];
      knob.style.transform = `translate(${dx * r * 0.6}px, ${dy * r * 0.6}px)`;
      push();
    };
    stick.onpointerdown = e => { e.preventDefault(); stick.setPointerCapture(e.pointerId); moveStick(e); };
    stick.onpointermove = e => { if (stick.hasPointerCapture(e.pointerId)) moveStick(e); };
    stick.onpointerup = stick.onpointercancel = stick.onlostpointercapture = () => { state.stick = [0, 0]; knob.style.transform = ''; push(); };
    el('.sim-touch-buttons').replaceChildren(...app.touch.buttons.map(([, , text, title], i) => {
      const b = button(text, { title, label: title });
      b.onpointerdown = e => { e.preventDefault(); b.setPointerCapture(e.pointerId); state.held.add(i); push(); };
      b.onpointerup = b.onpointercancel = b.onlostpointercapture = () => { state.held.delete(i); push(); };
      b.oncontextmenu = e => e.preventDefault();
      return b;
    }));
  }

  function renderSound() {
    const b = btn('sound');
    b.hidden = !app.sound || !soundable;
    if (b.hidden) return;
    b.setAttribute('aria-pressed', String(soundChoice));
    b.textContent = soundChoice ? '🔊' : '🔇';
    b.setAttribute('aria-label', soundChoice ? 'Mute sound' : 'Unmute sound');
  }
  const unlockSound = () => { if (app.sound && soundChoice) { sound?.unlock(); setTimeout(renderSound, 50); } };
  if (app.sound) {
    root.addEventListener('pointerdown', unlockSound, true);
    root.addEventListener('keydown', unlockSound, true);
    btn('sound').onclick = () => {
      soundChoice = !soundChoice;
      if (soundChoice) unlockSound();
      else sound?.hush();
      renderSound();
    };
  }

  function showHud(players) {
    if (!players?.[0]) return;
    lastPlayers = players;
    const v = players[0];
    el('.sim-hud').textContent = (app.hud || []).map(([field, label]) => label + ' ' + v[field]).join(' · ');
    if (v.paused !== undefined) {
      paused = Boolean(v.paused);
      btn('pause').textContent = paused ? 'Resume' : 'Pause';
    }
    if (v.speed !== undefined && LIFE_SPEEDS[v.speed] && document.activeElement !== btn('speed')) {
      btn('speed').value = String(v.speed);
    }
  }

  function stopLoop() {
    if (timer) { clearInterval(timer); timer = null; }
    worker?.close();
    worker = null;
    sound?.hush();
    canvas.dataset.input = 'off';
    controls.clear?.();
  }

  let runId = 0;
  async function bootSolo() {
    stopLoop();
    const gen = ++runId;
    const valid = () => !closed && gen === runId;
    el('.sim-intro p').textContent = 'Loading Wasm engine…';
    try {
      assetPromise ??= simulationData(app, text => { if (valid()) el('.sim-intro p').textContent = text; });
      const { bytes } = await assetPromise;
      if (!valid()) return;
      if (app.sound) sound ??= createSoundPlayer({ wad: bytes });
      worker = engineWorker();
      const booted = await worker.call('boot', { spec: app, seat: 0, bytes, state: null, tick: 0 });
      if (!valid()) return;
      paint(canvas, booted.frame);
      showHud(booted.frame.players);
      soundable = !!booted.sound;
      renderSound();
      canvas.hidden = false;
      intro.hidden = true;
      overlay.hidden = started;
      canvas.dataset.input = started ? 'on' : 'off';
      showTouch();
      onReady?.();
      if (started) canvas.focus({ preventScroll: true });

      let tick = 0, busy = false, base = performance.now();
      const vacant = Array.from({ length: Math.max(0, profile.seats - 1) }, (_, i) => i + 1);
      timer = setInterval(async () => {
        if (!valid() || busy || !shownHere()) { base = performance.now() - tick * 1000 / profile.hz; return; }
        if (!started) { base = performance.now() - tick * 1000 / profile.hz; return; }
        const target = Math.floor((performance.now() - base) * profile.hz / 1000);
        if (target <= tick) return;
        busy = true;
        try {
          const liveInputs = [];
          for (let t = tick + 1; t <= target; t++) liveInputs.push([0, t, controls.sample()]);
          const step = await worker.call('step', { live: liveInputs, durable: null, vacant, target });
          if (!valid()) return;
          tick = step.tick;
          if (step.sounds && sound && soundChoice && shownHere()) sound.play(step.sounds, lastPlayers?.[0]);
          if (step.frame) {
            paint(canvas, step.frame);
            showHud(step.frame.players);
          }
        } catch (e) { if (valid()) report(e); }
        finally { busy = false; }
      }, Math.max(8, Math.floor(500 / profile.hz)));
    } catch (e) { if (valid()) report(e); }
  }

  const startPlay = () => {
    started = true;
    overlay.hidden = true;
    canvas.dataset.input = 'on';
    unlockSound();
    showTouch();
    canvas.focus({ preventScroll: true });
  };
  btn('play').onclick = startPlay;
  overlay.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); startPlay(); }
  });
  btn('restart').onclick = () => { started = true; void bootSolo(); };
  void bootSolo();

  return {
    update() {},
    visibility(v) { onStage = v; if (!v) { controls.clear?.(); sound?.hush(); } },
    flush: async () => {},
    destroy() {
      closed = true;
      for (const off of unregister.splice(0)) off();
      controls.close();
      stopLoop();
      sound?.close();
    },
  };
}
