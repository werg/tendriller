import { joinWindowGroup } from '@tendriller/kit/helpers/window-group';
import { whenNearScreen } from '@tendriller/kit/helpers/lazy-media';
import {
  createLiveLink, encodeRuns, foldSegments, simulationLedger, simulationProfile,
} from '@tendriller/kit/helpers/simulation-runtime';
import { unpackAsset } from './app-assets.mjs';
import { decodePoint, encode, fingerprint } from './app-saves.mjs';
import { readChunks, writeChunked } from './shared-points.mjs';

// A shared real-time simulation without a host: every viewer runs the engine, every seat sends
// its own inputs to the window's group and commits them to the log a segment at a time
// (kit `simulation-runtime` explains the freeze rule). Anyone who may write takes a free seat.
// The match is the log's facts: a viewer joins from the newest snapshot and the tape since, the
// timeline rebuilds any sealed moment, and "Take over from here" forks the match at that moment.

const { tapeText, ...ledgerView } = simulationLedger({}, null);
const LIFE_TOOLS = [['draw', 'Draw'], ['erase', 'Erase'], ['glider', 'Glider'], ['pulsar', 'Pulsar'], ['soup', 'Soup']];
const LIFE_OPS = { draw: 1, erase: 2, glider: 3, pulsar: 4, pause: 5, resume: 6, step: 7, clear: 8, soup: 9, speed: 10 };

function engineWorker() {
  const worker = new Worker(new URL('./sim/simulation-worker.mjs', import.meta.url), { type: 'module' });
  const calls = new Map();
  let next = 0;
  const failAll = error => { for (const call of calls.values()) call.reject(error); calls.clear(); };
  worker.onmessage = ({ data }) => {
    const call = calls.get(data.id);
    if (!call) return;
    calls.delete(data.id);
    if (data.error) call.reject(Error(data.error)); else call.resolve(data.result);
  };
  worker.onerror = e => failAll(Error(e.message || 'Simulation worker stopped'));
  return {
    call: (op, args = {}, transfer = []) => new Promise((resolve, reject) => {
      const id = ++next;
      calls.set(id, { resolve, reject });
      worker.postMessage({ id, op, ...args }, transfer);
    }),
    close() { worker.terminate(); failAll(Error('Simulation closed')); },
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

// Held keys: opposite directions cancel; sampled once per tick, never on DOM key repeat
function keyControls(canvas, app) {
  const pressed = new Set();
  const keys = new Set((app.keys ?? []).flatMap(([, , a, b]) => [...a, ...b]));
  const index = new Map(app.fields.map(([name], i) => [name, i]));
  const clear = () => pressed.clear();
  canvas.onkeydown = e => { if (keys.has(e.code)) { e.preventDefault(); pressed.add(e.code); } };
  canvas.onkeyup = e => { if (pressed.delete(e.code)) e.preventDefault(); };
  canvas.onblur = clear;
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', clear);
  return {
    sample() {
      const vector = app.fields.map(() => 0);
      for (const [field, scale, negative, positive] of app.keys ?? [])
        vector[index.get(field)] = scale * (Number(positive.some(k => pressed.has(k))) - Number(negative.some(k => pressed.has(k))));
      return vector;
    },
    close() {
      clear();
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', clear);
    },
  };
}

// Life: strokes become one line op per tick; stamps and board actions queue one op per tick
function lifeControls(canvas, app, tools, onTool) {
  const [width, height] = [app.fields[1][2] + 1, app.fields[2][2] + 1];
  const queue = [];
  let tool = 'draw', stroke = null, facing = 0;
  const cell = e => {
    // The board is letterboxed inside the element (object-fit: contain)
    const box = canvas.getBoundingClientRect(), scale = Math.min(box.width / width, box.height / height);
    const left = box.left + (box.width - width * scale) / 2, top = box.top + (box.height - height * scale) / 2;
    return [Math.min(width - 1, Math.max(0, Math.floor((e.clientX - left) / scale))),
      Math.min(height - 1, Math.max(0, Math.floor((e.clientY - top) / scale)))];
  };
  canvas.oncontextmenu = e => e.preventDefault();
  canvas.onpointerdown = e => {
    if (canvas.dataset.input !== 'on') return;
    e.preventDefault();
    const [x, y] = cell(e);
    if (tool === 'glider' || tool === 'pulsar' || tool === 'soup') {
      const at = tool === 'pulsar' ? [Math.max(0, x - 6), Math.max(0, y - 6)] : tool === 'soup' ? [Math.max(0, x - 8), Math.max(0, y - 8)] : [x, y];
      if (queue.length < 32) queue.push([LIFE_OPS[tool], ...at, tool === 'glider' ? facing++ & 3 : 0, 0]);
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    stroke = { op: e.button === 2 || tool === 'erase' ? LIFE_OPS.erase : LIFE_OPS.draw, from: [x, y], to: [x, y], pending: true };
  };
  canvas.onpointermove = e => {
    if (!stroke) return;
    const [x, y] = cell(e);
    if (x !== stroke.to[0] || y !== stroke.to[1]) { stroke.to = [x, y]; stroke.pending = true; }
  };
  canvas.onpointerup = canvas.onpointercancel = () => { if (stroke) stroke.ended = true; };
  for (const [name, label] of LIFE_TOOLS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.tool = name;
    b.textContent = label;
    b.onclick = () => { tool = name; onTool(name); };
    tools.append(b);
  }
  onTool(tool);
  return {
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

export function mountSimulation(body, { app, win, os, session, tabId, canWrite, setSeat, fork, visible = true }) {
  const profile = simulationProfile(app);
  const S = profile.segment;
  const root = document.createElement('section');
  root.className = 'sim-view';
  root.innerHTML = `
    <div class="sim-bar"><strong></strong><span class="sim-seats"></span>
      <button data-sim="rewind" title="Scrub through the match">Rewind</button>
      <button data-sim="verify" title="Replay the latest sealed stretch in a separate engine and compare digests">Verify</button>
    </div>
    <div class="sim-tools" hidden><span class="sim-tool-list"></span>
      <button data-sim="pause">Pause</button><button data-sim="step">Step</button><button data-sim="clear">Clear</button>
      <select data-sim="speed" aria-label="Speed"><option value="1">Fast</option><option value="2" selected>Normal</option>
        <option value="4">Slow</option><option value="8">Very slow</option></select></div>
    <div class="sim-scene"><div class="sim-intro"><b></b><p></p></div>
      <canvas class="sim-live" tabindex="0" hidden></canvas><canvas class="sim-preview" hidden></canvas></div>
    <div class="sim-timeline" hidden>
      <div class="sim-thumbs"></div>
      <input type="range" min="0" max="0" step="1" aria-label="Match time">
      <span class="sim-at"></span>
      <button data-sim="takeover">Take over from here</button><button data-sim="live">Back to live</button>
    </div>
    <div class="sim-readout"><span role="status"></span><output></output></div>
    <div class="sim-help"><span></span><a target="_blank" rel="noopener" hidden>Credits</a><button data-sim="source" hidden>Engine source</button></div>`;
  body.replaceChildren(root);
  const el = s => root.querySelector(s), btn = name => el('[data-sim="' + name + '"]');
  const status = el('[role=status]'), canvas = el('.sim-live'), preview = el('.sim-preview'), intro = el('.sim-intro');
  const timeline = el('.sim-timeline'), range = timeline.querySelector('input');
  el('strong').textContent = app.title;
  el('b').textContent = app.seats + ' seats · ' + app.hz + ' ticks a second';
  el('p').textContent = 'Everyone watching runs the match. Take a free seat to play; it has no host and no one to wait for.';
  canvas.setAttribute('aria-label', app.title + ' · ' + app.help);
  el('.sim-help span').textContent = (app.pointer ? '' : 'Click the view for controls · ') + app.help;
  if (app.licenses) {
    el('a').hidden = false;
    el('a').href = './' + app.licenses + '.json';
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
  const tapes = new Map();
  const finals = new Map();
  root.simFinals = finals;
  const mine = s => s && s.author === session.identity.publicKey && s.client === tabId;
  const report = e => { status.textContent = e?.message || String(e); };

  let controls;
  if (app.pointer === 'life') {
    el('.sim-tools').hidden = false;
    controls = lifeControls(canvas, app, el('.sim-tool-list'), name => {
      for (const b of root.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', String(b.dataset.tool === name));
    });
    btn('pause').onclick = () => controls.action(root.dataset.paused === 'true' ? 'resume' : 'pause');
    btn('step').onclick = () => controls.action('step');
    btn('clear').onclick = () => controls.action('clear');
    btn('speed').onchange = () => controls.action('speed', Number(btn('speed').value));
  } else controls = keyControls(canvas, app);

  async function data() {
    asset ??= unpackAsset(app.id, app.parts).then(a => {
      if (a.digest !== app.digest) throw Error('Application data changed');
      return a;
    });
    asset.catch(() => { asset = null; });
    return (await asset).bytes;
  }
  async function readTape(record) {
    if (!tapes.has(record.file)) tapes.set(record.file, (async () => {
      const bytes = new Uint8Array(await (await readChunks(os, record.file, record.size)).arrayBuffer());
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
  // The newest base at or before `until`: a snapshot no attestation contradicts, else the origin
  function basePlan(sim, until, skip = new Set()) {
    const own = sim.snaps.filter(s => s.tick <= until && !skip.has(s.tick) && (sim.split === null || s.tick < sim.split)).at(-1);
    const snap = own ?? (skip.has('origin') ? null : sim.origin?.snap ?? null);
    const from = own ? own.tick / S : sim.origin ? sim.origin.from : 0;
    return { snap, from, tick: snap ? snap.tick : from * S };
  }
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
  async function snapshotBytes(snap) {
    return decodePoint(await readChunks(os, snap.file, snap.size), snap);
  }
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

  function renderSeats() {
    const area = el('.sim-seats');
    area.replaceChildren();
    current.seats.forEach((s, i) => {
      const b = document.createElement('button');
      b.dataset.seat = i;
      const here = mine(s), free = !s || ledgerView.stale(current, s), reclaim = s && !here && s.author === session.identity.publicKey;
      b.textContent = (here ? 'Leave ' : reclaim ? 'Reclaim ' : !s ? 'Join ' : free ? 'Take ' : '● ') + 'P' + (i + 1);
      if (s && !here && free) b.title = 'Its player has been idle; anyone may take it';
      b.disabled = !canWrite() || (!here && !reclaim && !free) || (!here && seat >= 0);
      b.onclick = async () => {
        b.disabled = true;
        try {
          joined = !here;
          await setSeat({ id: current.id, slot: i, client: tabId, join: !here, epoch: current.epoch });
        } catch (e) { report(e); renderSeats(); }
      };
      area.append(b);
    });
  }

  function stop() {
    generation++;
    live?.close();
    live = null;
    canvas.dataset.input = 'off';
  }

  // Boot from the newest usable snapshot plus the tape since, then run the match
  async function play() {
    stop();
    const gen = generation;
    const valid = () => !closed && gen === generation;
    const worker = engineWorker();
    const lifetime = new AbortController();
    live = { close() { lifetime.abort(); worker.close(); } };
    status.textContent = 'Loading the match…';
    try {
      const bytes = await data();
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
      canvas.hidden = false;
      intro.hidden = true;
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
    try {
      group = joinWindowGroup(session, { id: current.id + '.sim' });
      group.open();
      lifetime.addEventListener('abort', () => group.close(), { once: true });
      void (async () => {
        for await (const frame of group.signals.subscribe({ topics: ['sim'], signal: lifetime })) {
          const from = current.seats.findIndex(s => s?.author === frame.authorId);
          if (from >= 0) queue.push(...link.receive(frame.authorId, from, frame.payload));
        }
      })().catch(() => {});
    } catch { /* No live signals here: the log alone carries every seat's inputs, seconds late */ }
    // The match time: the newest committed segment, then what peers say
    const committedEnd = Math.max(durable.sealed, ...current.sim.open.map(([k]) => (k + 1) * S));
    let base = performance.now() - committedEnd * 1000 / profile.hz;
    let lastTarget = committedEnd, sampled = committedEnd - 1, busy = false, sent = 0;
    const own = new Map();
    let committed = seat >= 0 ? Math.floor((committedEnd + profile.delay) / S) : Infinity, lastMark = 0;
    let lastSnapTick = current.sim.snaps.at(-1)?.tick ?? current.sim.start * S, snapping = false, compacting = false;
    canvas.dataset.input = seat >= 0 ? 'on' : 'off';
    live.update = w => {
      const sim = w.sim;
      // Queued after anything not yet sent (the boot's tape); a later copy of a segment wins
      pendingDurable = { sealed: sim.sealed * S, segments: [...(pendingDurable?.segments ?? []), ...foldSegments(sim)] };
      vacant = w.seats.flatMap((s, i) => s ? [] : [i]);
      lastSnapTick = Math.max(lastSnapTick, sim.snaps.at(-1)?.tick ?? 0);
    };
    // Whether this seat writes the shared snapshots and tapes: the lowest seat whose holder is here
    const writer = () => {
      if (seat < 0) return false;
      const here = new Set([session.identity.publicKey, ...(group?.viewers().map(v => v.device) ?? [])]);
      return current.seats.findIndex(s => s && here.has(s.author)) === seat;
    };
    const commit = k => {
      const vectors = Array.from({ length: S }, (_, i) => own.get(k * S + i) ?? profile.neutral);
      for (let i = 0; i < S; i++) own.delete(k * S + i);
      const mark = [...finals].filter(([t]) => t > lastMark).at(-1);
      if (mark) lastMark = mark[0];
      const args = { id: current.id, seat, k, runs: encodeRuns(vectors), ...(mark && { mark }) };
      void (async () => {
        const op = await session.command('simInput', args,
          { operationId: `sim.${current.id}.${seat}.${k}.${session.identity.publicKey.slice(0, 12)}` });
        const done = await op.materialized();
        if (done.outcome !== 'accepted' && valid())
          status.textContent = done.rejectionCode === 'wm:sim_sealed'
            ? 'Your inputs reached the log after the segment sealed; the others see you idle there.'
            : 'Input refused · ' + (done.rejectionCode ?? 'refused');
      })().catch(e => { if (valid()) report(e); });
    };
    const snapshot = async tick => {
      snapping = true;
      try {
        const state = await worker.call('final', { tick });
        if (!state || !valid()) return;
        const packed = await encode(state.bytes);
        if (packed.blob.size > 4194304) return;
        const file = 'sim-' + crypto.randomUUID();
        const op = await writeChunked({ os, session, operationId: 'sim.snap.' + file, file, blob: packed.blob, closed: () => !valid(),
          wm: { command: 'simSnapshot', arguments: { id: current.id, tick, state: state.digest,
            point: { file, size: packed.blob.size, length: state.bytes.length, digest: packed.digest, gzip: packed.gzip } } } });
        await op.materialized();
      } finally { snapping = false; }
    };
    const compact = async () => {
      compacting = true;
      try {
        const sim = current.sim, count = Math.min(sim.sealed - sim.base, 24);
        const text = tapeText(sim.base, sim.tail.slice(0, count));
        const bytes = new TextEncoder().encode(text);
        const file = 'tape-' + crypto.randomUUID();
        const op = await writeChunked({ os, session, operationId: 'sim.tape.' + file, file, blob: new Blob([bytes]), closed: () => !valid(),
          wm: { command: 'simTape', arguments: { id: current.id, from: sim.base, to: sim.base + count,
            point: { file, size: bytes.length, digest: await fingerprint(bytes) } } } });
        await op.materialized();
      } finally { compacting = false; }
    };

    async function frame() {
      if (!valid() || busy) return;
      busy = true;
      try {
        let target = Math.floor((performance.now() - base) * profile.hz / 1000);
        const peers = link.peers().filter(p => p.seat !== seat);
        if (seat < 0) {
          // Players advance the match; a viewer follows them, or the log when nobody plays live
          const sim = current.sim;
          const logged = Math.max(sim.sealed * S, ...sim.open.map(([k]) => (k + 1) * S));
          target = peers.length ? Math.max(lastTarget, ...peers.map(p => p.now)) : Math.max(lastTarget, logged);
          base = performance.now() - target * 1000 / profile.hz;
        } else if (peers.length) {
          // Catch up to the furthest peer; never predict more than `window` past the slowest one
          const ahead = Math.max(...peers.map(p => p.now));
          if (ahead > target + 2) { base -= (ahead - target) * 1000 / profile.hz; target = ahead; }
          const slowest = Math.min(...peers.map(p => p.latest - profile.delay));
          if (target - slowest > profile.window && target > lastTarget) {
            base += (target - lastTarget) * 1000 / profile.hz;
            target = lastTarget;
          }
        }
        target = Math.max(target, lastTarget);
        if (seat >= 0) {
          for (let t = sampled + 1; t <= target; t++) {
            const vector = controls.sample();
            own.set(t + profile.delay, vector);
            link.push(t + profile.delay, vector);
            queue.push([seat, t + profile.delay, vector]);
          }
        }
        sampled = target;
        const step = await worker.call('step', { live: queue.splice(0), durable: pendingDurable, vacant, target });
        pendingDurable = null;
        if (!valid()) return;
        if (step.lost) { void play(); return; }
        lastTarget = step.tick;
        durable.sealed = step.sealed;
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
        // Send this seat's unacknowledged inputs, at most about 18 frames a second
        if (seat >= 0 && group && step.tick - sent >= Math.ceil(profile.hz / 18)) {
          sent = step.tick;
          void group.signals.send('sim', link.packet(step.tick, step.sealed)).catch(() => {});
        }
        if (seat >= 0) {
          committed = Math.max(committed, current.sim.sealed);
          while ((committed + 1) * S <= step.tick && committed <= current.sim.sealed + profile.lag) commit(committed++);
        }
        const sim = current.sim, interval = (app.snapshotSeconds ?? 20) * profile.hz;
        const latest = [...finals.keys()].at(-1) ?? 0;
        const backup = writer() ? 1 : 2;
        if (seat >= 0 && !snapping && latest - lastSnapTick >= interval * backup && latest > sim.start * S)
          void snapshot(latest).catch(() => {});
        if (seat >= 0 && !compacting && sim.sealed - sim.base >= 8 * backup) void compact().catch(() => {});
        renderStatus(step, peers.length);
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
    el('output').textContent = (app.hud || []).map(([field, label]) => label + ' ' + values[field]).join(' · ');
    root.dataset.players = JSON.stringify(players);
    if (values.paused !== undefined) {
      root.dataset.paused = String(values.paused);
      btn('pause').textContent = values.paused ? 'Resume' : 'Pause';
    }
  }
  function renderStatus(step, peers) {
    status.textContent = (seat >= 0 ? 'P' + (seat + 1) : 'Watching') + ' · Tick ' + step.tick +
      ' · sealed ' + step.sealed + ' · ' + (peers ? peers + (peers === 1 ? ' player' : ' players') + ' live' : 'no live peers') +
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
  };
  btn('takeover').onclick = async () => {
    btn('takeover').disabled = true;
    try { await fork(Number(range.value) * S); } catch (e) { report(e); } finally { btn('takeover').disabled = !canWrite(); }
  };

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
      const replayed = new Map(result.finals);
      const expected = [...sim.snaps.map(s => [s.tick, s.state, 'snapshot']), ...sim.marks.map(m => [m[0], m[1], 'P' + (m[2] + 1)]),
        ...[...finals].map(([t, d]) => [t, d, 'this replica'])].filter(([t]) => replayed.has(t));
      const wrong = expected.find(([t, d]) => replayed.get(t) !== d);
      if (wrong) {
        status.textContent = 'Mismatch at tick ' + wrong[0] + ' against ' + wrong[2];
        delete root.dataset.verified;
      } else {
        root.dataset.verified = until + ':' + result.digest;
        status.textContent = 'Verified ticks ' + base.tick + '–' + until + ' · ' + expected.length + ' digests agree · ' + result.digest;
      }
    } catch (e) { report(e); } finally { btn('verify').disabled = false; }
  };

  // A spectator's engine parked while its window is off stage or its tab is hidden (visibility
  // below). A window mounted off stage starts parked: nothing boots until it is shown.
  let onStage = visible;
  const shownHere = () => onStage && !document.hidden;
  let parked = !shownHere();
  function update(w) {
    const prior = current;
    current = w;
    const next = w.seats.findIndex(mine);
    if (next !== seat && (joined || next < 0)) {
      seat = joined ? next : -1;
      root.dataset.seat = String(seat);
      if (!parked || seat >= 0) {
        parked = false;
        void play();
      }
    } else if (live?.update && w.sim !== prior.sim) live.update(w);
    else if (live?.update && w.seats !== prior.seats) live.update(w);
    renderSeats();
    if (!timeline.hidden) refreshTimeline();
  }
  renderSeats();
  root.dataset.seat = '-1';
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
      document.removeEventListener('visibilitychange', apply);
      for (const stop of thumbStops.splice(0)) stop();
      controls.close();
      stop();
      replayer?.close();
    },
  };
}
