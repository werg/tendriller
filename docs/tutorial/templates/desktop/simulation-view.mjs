import { joinTopicAffinity, requireAffinityAccess } from '@tendriller/kit/helpers/topic-affinity';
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

export function mountSimulation(
  body,
  { app, win, session, tabId, canWrite, setSeat, saves, record, onPoint, fork, lab }
) {
  const root = document.createElement('section');
  root.className = 'sim-view';
  root.innerHTML = `
    <div class="sim-bar"><strong></strong><span class="sim-seats"></span>
      <button data-sim="play" hidden>Start</button><button data-sim="save" hidden>Save replay</button>
      <button data-sim="replay" hidden>Verify replay</button><button data-sim="fork" hidden>Fork</button>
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
    'Join as a player in two browsers with page membership. P1 starts and pauses. Each player gets a separate view over a direct connection.';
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
          if (join) await requireAffinityAccess(session);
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
        onPoint();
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
    btn('fork').title = point ? 'Fork from ' + point.label : '';
    btn('replay').title = point ? 'Verify ' + point.label : '';
    btn('replay').hidden = !branch.head || seat !== -1 || replaying;
    btn('fork').hidden = !branch.head || !canWrite();
    if (point && !active && !lastState?.failed && !replaying && seat >= 0)
      btn('fork').textContent = 'Fork · ' + point.label.split(' · ')[0];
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
      const index = (peer) =>
        current.seats.findIndex((s) => s && s.author === peer.authorId && s.client === peer.id);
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
      status.textContent = 'P' + (seat + 1) + ' · Connecting directly…';
      const connection = await joinTopicAffinity(session, {
        topic: 'window/' + win.id + '/' + term,
        id: tabId,
        signal: memberController.signal,
        targets: current.seats.filter((_, i) => i !== seat).map((player) => player.author),
        allowPeer: (peer) => index(peer) >= 0,
        onPeer: ({ state, peer }) => {
          if (!valid() || index(peer) < 0) return;
          if (state === 'connected') runner.hello();
          else runner.disconnect();
        },
        onMessage: ({ peer, data }) => {
          if (valid()) runner.receive(index(peer), data);
        },
      });
      if (!valid()) return connection.close();
      link = connection;
      const timer = setTimeout(() => {
        if (valid() && !link.peers().length)
          status.textContent = 'Still connecting. Check page membership and try the same local network.';
      }, 15000);
      memberController.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      if (link.peers().length) runner.hello();
    } catch (e) {
      if (valid()) report(e);
    }
  }
  function inspectPause() {
    const point=branch.entries.at(-1);
    if(!lab || !point || runner.snapshot().runs.length<2)return;
    const run=runner.snapshot();
    // Bound background work on long recordings. Full replay stays available.
    if(run.tick>app.hz*120){lab.note('Long recording · use Verify replay for the complete tape.');return;}
    const kind=([,vectors])=>vectors.some(v=>v.some(Boolean))?23:22;
    lab.submit({id:point.id,point:point.id,type:'fixed',build:app.build,pair:run.runs.slice(-2).map(kind),
      branch:{...branch,entries:[point]}},async(job,signal)=>{
      const [asset,bytes]=await Promise.all([unpackAsset(app.id,app.parts),saves.load(job.branch,job.branch.entries[0],app)]);
      if(asset.digest!==app.digest)throw Error('Simulation data changed.');
      const input=runtime.decodeRecording(job.build,bytes);
      return runtime.compareRuns(job.build,input,()=>{
        const copy=simulator(document.createElement('canvas'),()=>{});
        const cancel=()=>copy.close();
        signal.addEventListener('abort',cancel,{once:true});
        return {advance:(runs,boot)=>copy.request(boot?{boot:{profile:app,seat:0,bytes:asset.bytes},runs}:{runs}),
          close(){signal.removeEventListener('abort',cancel);copy.close()}};
      },signal);
    });
  }
  btn('play').onclick = async () => {
    if (active) {
      btn('play').disabled = true;
      try {
        await runner.pause();
        await saving;
        await save();
        if(runner && savedTick===runner.snapshot().tick)inspectPause();
      } finally {
        btn('play').disabled = false;
      }
    } else if (runner.start()) canvas.focus({ preventScroll: true });
  };
  btn('save').onclick = () => void save();
  btn('fork').onclick = () => fork(branch, branch.entries.length - 1);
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
      onPoint();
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
    machinePoint() {
      if (!branch.head) return null;
      const r = branch,
        entry = r.entries.at(-1);
      return {
        entry,
        count: r.entries.length,
        app,
        load: () => saves.load(r, entry, app),
        fork: () => fork(r, r.entries.length - 1),
      };
    },
    destroy() {
      closed = true;
      cleanKeys();
      reset();
    },
  };
}
