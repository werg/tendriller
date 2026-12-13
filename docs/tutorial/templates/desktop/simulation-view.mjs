import { createOrderedLane, joinWindowGroup } from '@tendriller/kit/helpers/window-group';
import { createSimulationRuntime } from '@tendriller/kit/helpers/simulation-runtime';
import { unpackAsset } from './app-assets.mjs';

// Fixed-step apps share this adapter. Input bindings come from the app
// descriptor. The worker never sees a session, credentials or other peers.
function simulator(canvas, info) {
  const worker = new Worker(new URL('./simulation-worker.mjs', import.meta.url), { type: 'module' });
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
  let pending;
  function reject(e) {
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(e);
      pending = null;
    }
  }
  worker.onerror = (e) => reject(Error(e.message || 'Simulation worker stopped'));
  worker.onmessage = ({ data }) => {
    if (!pending) return;
    if (data.error) return reject(Error(data.error));
    clearTimeout(pending.timer);
    pending.resolve(data);
    pending = null;
  };
  return {
    present({ width, height, rgba, players }) {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
      canvas.hidden = false;
      info(players);
    },
    request(message) {
      if (pending) throw Error('Overlapping simulation step');
      return new Promise((resolve, rejectRequest) => {
        pending = {
          resolve,
          reject: rejectRequest,
          timer: setTimeout(() => reject(Error('Simulation timed out')), 30000),
        };
        const bootBytes = message?.boot?.bytes;
        if (bootBytes instanceof Uint8Array && bootBytes.byteOffset === 0 && bootBytes.byteLength === bootBytes.buffer.byteLength) {
          worker.postMessage(message, [bootBytes.buffer]);
        } else {
          worker.postMessage(message);
        }
      });
    },
    close() {
      worker.terminate();
      reject(Error('Simulation closed'));
    },
  };
}

function controls(canvas, fields, send) {
  const pressed = new Set();
  const keys = new Set(fields.flatMap(([, , a, b]) => [...a, ...b]));
  const sample = () =>
    send(
      fields.map(
        ([, scale, a, b]) =>
          scale * (Number(b.some((k) => pressed.has(k))) - Number(a.some((k) => pressed.has(k))))
      )
    );
  const clear = () => {
    pressed.clear();
    sample();
  };
  canvas.onkeydown = (e) => {
    if (!keys.has(e.code)) return;
    e.preventDefault();
    if (!e.repeat) {
      pressed.add(e.code);
      sample();
    }
  };
  canvas.onkeyup = (e) => {
    if (pressed.delete(e.code)) {
      e.preventDefault();
      sample();
    }
  };
  canvas.onblur = clear;
  window.addEventListener('blur', clear);
  document.addEventListener('visibilitychange', clear);
  return () => {
    clear();
    window.removeEventListener('blur', clear);
    document.removeEventListener('visibilitychange', clear);
  };
}

// Players exchange live input over the page's peer fabric, which carries live traffic only for
// the page's members (a guest's edits are accepted without admitting it there). Check before
// taking a player slot.
async function requireMembership(session) {
  if (typeof session?.isReader === 'function' && !(await session.isReader()))
    throw Error('Live play requires page membership. Ask the owner for a writer invite and open it in this browser.');
}

export function mountSimulation(
  body,
  { app, win, session, tabId, canWrite, setSeat, saves, record, fork, setFork = () => {} }
) {
  const root = document.createElement('section');
  root.className = 'sim-view';
  root.innerHTML = `
    <div class="sim-bar"><strong></strong><span class="sim-seats"></span>
      <button data-sim="play" hidden>Start</button><button data-sim="save" hidden>Save replay</button>
      <button data-sim="replay" hidden>Verify replay</button>
    </div>
    <div class="sim-scene"><div class="sim-intro"><b></b><p></p></div>
      <canvas tabindex="0" hidden></canvas></div>
    <div class="sim-readout"><span role="status"></span><output></output></div>
    <div class="sim-help"><span></span><a target="_blank" rel="noopener">Credits</a><button data-sim="source">Engine source</button></div>`;
  body.replaceChildren(root);
  const el = (s) => root.querySelector(s),
    btn = (name) => el('[data-sim="' + name + '"]');
  const status = el('[role=status]'),
    canvas = el('canvas'),
    intro = el('.sim-intro');
  el('strong').textContent = app.title;
  el('b').textContent = app.seats + ' players · ' + app.hz + ' Hz';
  el('p').textContent =
    'Join as a player in two browsers with page membership. P1 starts and pauses. Each player gets a separate view; the players exchange input directly.';
  canvas.setAttribute('aria-label', app.title + ' · ' + app.help);
  el('.sim-help span').textContent = 'Click the view for controls · ' + app.help;
  el('a').href = './' + app.licenses + '.json';
  btn('source').onclick = async () => {
    try {
      const { bytes } = await unpackAsset(app.source);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([bytes]));
      a.download = app.source + '.tar';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    } catch (e) {
      status.textContent = e.message;
    }
  };
  const runtime = createSimulationRuntime(app);
  let current = win,
    epoch = -1,
    branch = record(win),
    seat = -1,
    joined = false,
    generation = 0,
    sim,
    link,
    runner;
  let closed = false,
    active = false,
    saving,
    savedTick = 0,
    changed = false,
    replaying = false,
    memberController,
    lastState;
  const mine = (s) => s && s.author === session.identity.publicKey;
  function report(e) {
    status.textContent = e.message || String(e);
  }
  function renderSeats() {
    const area = el('.sim-seats');
    area.replaceChildren();
    current.seats.forEach((s, i) => {
      const b = document.createElement('button');
      b.dataset.seat = i;
      const here = mine(s) && s.client === tabId;
      b.textContent = (here ? 'Leave ' : s ? (mine(s) ? 'Reclaim ' : '● ') : 'Join ') + 'P' + (i + 1);
      const canRemove = seat === 0 && i !== 0;
      if (s && !mine(s) && canRemove) {
        b.textContent += ' ×';
        b.title = 'Release this player slot';
      }
      b.disabled = !canWrite() || (s && !mine(s) && !canRemove) || (!s && seat >= 0);
      b.onclick = async () => {
        b.disabled = true;
        try {
          const join = !s || (mine(s) && !here);
          if (join) await requireMembership(session);
          if (!join && seat === 0) {
            await runner?.pause();
            await saving;
            await save();
          }
          joined = join || (!here && joined);
          await setSeat({ id: win.id, slot: i, client: tabId, join, epoch: current.epoch });
        } catch (e) {
          report(e);
          renderSeats();
        }
      };
      area.append(b);
    });
  }
  const cleanKeys = controls(canvas, app.fields, (value) => runner?.input(value));
  function reset() {
    generation++;
    active = false;
    runner?.close();
    runner = null;
    memberController?.abort();
    link?.close();
    link = null;
    sim?.close();
    sim = null;
    canvas.hidden = true;
    intro.hidden = false;
    lastState = null;
    for (const key of ['tick', 'digest', 'players', 'verified', 'playing']) delete root.dataset[key];
    btn('save').hidden = btn('play').hidden = true;
    el('output').textContent = '';
  }
  async function save() {
    if (saving) return saving;
    if (!runner || seat !== 0 || !changed || lastState?.failed) return;
    const snap = runner.snapshot();
    if (!snap.tick || snap.tick === savedTick) return;
    const gen = generation;
    const bytes = runtime.encodeRecording(app.build, snap);
    const label = 'Tick ' + snap.tick + ' · ' + snap.runs.length + ' input runs';
    const action = {
      summary: label,
      scope: 'Simulation state',
      verdict: 'saved',
      tick: snap.tick,
      observed: snap.digest,
    };
    btn('save').disabled = true;
    saving = saves
      .save(branch, bytes, label, branch.head, '/', action)
      .then((next) => {
        if (gen !== generation) return;
        branch = next;
        savedTick = snap.tick;
        refreshButtons();
      })
      .catch(report)
      .finally(() => {
        saving = null;
        btn('save').disabled = false;
      });
    return saving;
  }
  async function initialState() {
    if (!branch.head) return { runs: [], tick: 0 };
    const bytes = await saves.load(branch, branch.entries.at(-1), app);
    return runtime.decodeRecording(app.build, bytes);
  }
  function refreshButtons() {
    const point = branch.entries.at(-1);
    root.dataset.saved = point?.action?.observed ?? '';
    btn('replay').title = point ? 'Verify ' + point.label : '';
    btn('replay').hidden = !branch.head || seat !== -1 || replaying;
    setFork(branch.head ? {
      label: point ? 'Fork · ' + point.label.split(' · ')[0] : 'Fork',
      title: point ? 'Fork from ' + point.label : '',
      enabled: canWrite() && !!point && !replaying,
      run: () => fork(branch, branch.entries.length - 1),
    } : null);
  }
  function state(st) {
    lastState = st;
    active = st.playing;
    changed = st.tick !== savedTick;
    const connected = st.ready === app.seats;
    btn('play').hidden = seat !== 0 || !connected || st.failed;
    btn('play').textContent = active ? 'Pause' : st.tick ? 'Resume' : 'Start';
    btn('save').hidden = seat !== 0 || !st.tick || st.failed;
    root.dataset.tick = st.tick;
    root.dataset.digest = st.digest;
    root.dataset.playing = String(active);
    if (!st.failed)
      status.textContent =
        'P' +
        (seat + 1) +
        ' · ' +
        (connected ? (active ? 'Direct · Live' : 'Direct · Ready') : 'Connecting…') +
        ' · Tick ' +
        st.tick +
        ' · ' +
        st.digest.slice(0, 8) +
        (savedTick ? ' · Saved ' + savedTick : '');
    if (active && seat === 0 && st.tick - savedTick >= app.hz * 5) void save();
  }
  async function boot(viewOnly = false) {
    reset();
    const gen = generation;
    const mySeat = viewOnly ? 0 : seat;
    const term = current.epoch;
    const valid = () => !closed && gen === generation;
    status.textContent = viewOnly ? 'Replaying recorded inputs…' : 'Starting simulation…';
    try {
      const [initial, asset] = await Promise.all([initialState(), unpackAsset(app.id, app.parts)]);
      if (!valid()) return;
      if (asset.digest !== app.digest) throw Error('Application data changed');
      sim = simulator(canvas, (players) => {
        if (!players) return;
        const values = players[mySeat];
        el('output').textContent = (app.hud || [])
          .map(([field, label]) => label + ' ' + values[field])
          .join(' · ');
        root.dataset.players = JSON.stringify(players);
      });
      const frame = await runtime.replay(initial, runs => sim.request({
        boot: { profile: app, seat: mySeat, bytes: asset.bytes }, runs,
      }));
      if (!valid()) return;
      sim.present(frame);
      intro.hidden = true;
      if (viewOnly) {
        root.dataset.verified = frame.digest;
        status.textContent = 'Replay verified · Tick ' + initial.tick + ' · ' + frame.digest;
        return;
      }
      savedTick = initial.tick;
      // The other players by device key: one seat each (a device's own tabs share its key)
      const players = current.seats.map((s, i) => (i === seat || !s ? null : s.author));
      const index = (authorId) => players.indexOf(authorId);
      runner = runtime.session({
        seat,
        epoch: term,
        initial: { ...initial, digest: frame.digest },
        advance: (runs) => sim.request({ runs }),
        onFrame: (frame) => { if (valid()) sim.present(frame); },
        send: (p) => link?.send(p),
        onState: state,
        onError: (error) => {
          memberController?.abort();
          report(error);
        },
      });
      status.textContent = 'P' + (seat + 1) + ' · Waiting for other players';
      if (current.seats.some((s) => !s)) return;
      memberController = new AbortController();
      const lifetime = memberController.signal;
      status.textContent = 'P' + (seat + 1) + ' · Connecting…';
      // The players meet in this game's group: Chronolog's mesh links them, and the lockstep runs
      // on an ordered lane over the group's signals (a missed step would fail the game)
      const group = joinWindowGroup(session, { id: win.id + '.coop.' + term });
      group.open();
      lifetime.addEventListener('abort', () => group.close(), { once: true });
      const lane = createOrderedLane(group.signals, 'lockstep', {
        signal: lifetime,
        onMessage: (authorId, data) => { if (valid() && index(authorId) >= 0) runner.receive(index(authorId), data); },
      });
      link = { send: (p) => lane.send(p), close: () => memberController?.abort() };
      // A player is here while its device is in the group (the page's presence says so)
      const present = new Set();
      const follow = () => {
        if (!valid() || lifetime.aborted) return;
        const here = new Set(group.viewers().map((viewer) => viewer.device));
        for (const author of players) {
          if (!author) continue;
          if (here.has(author) && !present.has(author)) { present.add(author); runner.hello(); }
          else if (!here.has(author) && present.has(author)) { present.delete(author); lane.forget(author); runner.disconnect(); }
        }
      };
      const offPresence = session.presence?.onChange?.(follow) ?? (() => {});
      lifetime.addEventListener('abort', offPresence, { once: true });
      follow();
      const timer = setTimeout(() => {
        if (valid() && !lifetime.aborted && present.size < players.filter(Boolean).length)
          status.textContent = 'Still waiting for the other players to open this game.';
      }, 15000);
      lifetime.addEventListener('abort', () => clearTimeout(timer), { once: true });
    } catch (e) {
      if (valid()) report(e);
    }
  }
  btn('play').onclick = async () => {
    if (active) {
      btn('play').disabled = true;
      try {
        await runner.pause();
        await saving;
        await save();
      } finally {
        btn('play').disabled = false;
      }
    } else if (runner.start()) canvas.focus({ preventScroll: true });
  };
  btn('save').onclick = () => void save();
  btn('replay').onclick = async () => {
    replaying = true;
    refreshButtons();
    await boot(true);
    replaying = false;
    refreshButtons();
  };
  function update(w) {
    current = w;
    const head = w.points.at(-1)?.id ?? null;
    if (head !== branch.head) {
      branch = record(w);
    }
    if (epoch !== w.epoch) {
      epoch = w.epoch;
      seat = joined ? w.seats.findIndex((s) => mine(s) && s.client === tabId) : -1;
      renderSeats();
      if (seat >= 0) void boot();
      else {
        reset();
        status.textContent = 'Join as a player to start';
      }
    }
    refreshButtons();
  }
  update(win);
  return {
    update,
    flush: save,
    destroy() {
      closed = true;
      cleanKeys();
      reset();
    },
  };
}
