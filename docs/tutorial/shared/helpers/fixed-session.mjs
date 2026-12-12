// Transport-agnostic, fixed-step co-op. The first seat orders samples. Peers
// advance only on that ordered stream. Persist the stream, never live leases.
import { heldControls, inputSchema, inputTape } from './fixed-input.mjs';

export function fixedSession({
  profile,
  seat,
  epoch,
  initial,
  send,
  step,
  onState,
  onError,
  now = () => performance.now(),
}) {
  const { hz, fields, seats, maxSeconds } = profile;
  const schema = inputSchema(fields.map(([, scale, negative]) => [negative.length ? -scale : 0, scale]));
  const limit = hz * maxSeconds;
  const tape = inputTape({ seats, limit, schema });
  tape.restore(initial.runs);
  const controls = Array.from({ length: seats }, () => heldControls(schema, Math.ceil(hz * 0.22)));
  let frame = initial,
    playing = false,
    disposed = false,
    failed = false,
    clock,
    start,
    startAt;
  let next = tape.tick,
    sequence = 0,
    local = schema.neutral,
    lastSample = -Infinity;
  let pending = [],
    busy = false,
    idle;
  const progress = Array(seats).fill(-1);
  const ready = new Set([seat]);
  const emit = () =>
    onState({ tick: tape.tick, limit, digest: frame.digest, playing, ready: ready.size, failed });
  const sendPacket = (type, body = {}) => send({ type, epoch, ...body });
  const hello = () => sendPacket('ready', { tick: tape.tick, digest: frame.digest });
  // An open channel does not guarantee a live simulation. Require progress
  // from every seat while playing, with no background traffic while paused.
  const deadlines = new Map();
  function watch(i) {
    clearTimeout(deadlines.get(i));
    deadlines.set(
      i,
      setTimeout(() => fail('Peer timed out. Rejoin from the last shared save.'), 2000)
    );
  }
  function clearDeadlines() {
    for (const timer of deadlines.values()) clearTimeout(timer);
    deadlines.clear();
  }
  function stop() {
    clearDeadlines();
    playing = false;
    clearTimeout(clock);
    controls.forEach((c) => c.release());
    local = schema.neutral;
    emit();
  }
  function fail(reason) {
    if (failed || disposed) return;
    failed = true;
    stop();
    sendPacket('stop');
    onError(reason instanceof Error ? reason : Error(reason));
  }
  function input(value) {
    if (!playing || !schema.accepts(value)) return;
    local = value.slice();
    lastSample = now();
    if (seat) sendPacket('input', { sequence: ++sequence, value: local, tick: next });
  }
  function advance() {
    if (!playing || disposed) return;
    const target = Math.min(limit, startAt + 1 + Math.floor(((now() - start) * hz) / 1000));
    // Clamp wall-clock catch-up. A suspended tab cannot generate minutes of
    // old input or a burst of unbounded work on return.
    if (target - next > hz) {
      fail('Clock suspended. Rejoin from the last shared save.');
      return;
    }
    while (next < target) {
      const values = controls.map((c, i) => (i === 0 ? local : c.at(next)));
      pending.push({ values });
      sendPacket('tick', { tick: next++, values });
    }
    void drain();
    if (next < limit)
      clock = setTimeout(advance, Math.max(1, start + ((next - startAt) * 1000) / hz - now()));
  }
  function begin() {
    playing = true;
    if (seat) watch(0);
    else for (let i = 1; i < seats; i++) watch(i);
    if (!seat) {
      start = now();
      startAt = next;
      advance();
    }
    emit();
  }
  function startPlay() {
    if (seat || playing || busy || failed || ready.size !== seats || next >= limit) return false;
    sendPacket('play', { tick: next });
    begin();
    return true;
  }
  async function pause() {
    if (seat) return;
    if (playing) {
      sendPacket('pause', { tick: next });
      stop();
    }
    // A worker can still be rendering the last ordered sample. Capture only
    // after the exact same prefix is visible on the clock and its followers.
    if (busy) await idle.promise;
  }
  async function drain() {
    if (busy || disposed || failed) return;
    busy = true;
    idle = Promise.withResolvers();
    try {
      while (pending.length && !disposed && !failed) {
        const batch = pending.splice(0, Math.min(8, hz - (tape.tick % hz)));
        const result = await step(batch.map((b) => b.values));
        if (disposed || failed) return;
        for (const b of batch) tape.append(b.values);
        frame = result;
        if (
          seat &&
          playing &&
          Math.floor(((tape.tick - batch.length) * 4) / hz) !== Math.floor((tape.tick * 4) / hz)
        )
          sendPacket('progress', { tick: tape.tick });
        if (tape.tick % hz === 0) {
          checks.set(tape.tick, result.digest);
          if (!seat) sendPacket('check', { tick: tape.tick, digest: result.digest });
          compare(tape.tick);
        }
        if (tape.tick === limit) stop();
        emit();
      }
    } catch (e) {
      fail(e);
    } finally {
      busy = false;
      idle.resolve();
    }
  }
  const checks = new Map(),
    expected = new Map();
  function compare(tick) {
    if (checks.has(tick) && expected.has(tick)) {
      if (checks.get(tick) !== expected.get(tick)) fail('Simulation diverged at tick ' + tick);
      expected.delete(tick);
      checks.delete(tick);
    }
    for (const map of [checks, expected]) if (map.size > 10) map.delete(map.keys().next().value);
  }
  function receive(from, p) {
    if (
      disposed ||
      failed ||
      p?.epoch !== epoch ||
      from === seat ||
      !Number.isInteger(from) ||
      from < 0 ||
      from >= seats
    )
      return;
    if (p.type === 'ready' && !playing) {
      if (p.tick !== tape.tick || p.digest !== frame.digest)
        return fail('Different starting state. Rejoin the latest save.');
      if (!ready.has(from)) {
        ready.add(from);
        hello();
        emit();
      }
    } else if (p.type === 'stop') fail('Peer stopped. Rejoin the last shared save.');
    else if (
      !seat &&
      playing &&
      p.type === 'progress' &&
      Number.isSafeInteger(p.tick) &&
      p.tick <= next &&
      next - p.tick < hz &&
      p.tick > progress[from]
    ) {
      progress[from] = p.tick;
      watch(from);
    } else if (
      !seat &&
      p.type === 'input' &&
      playing &&
      Number.isSafeInteger(p.tick) &&
      p.tick <= next &&
      next - p.tick < hz
    ) {
      controls[from].receive(p.sequence, p.value, next);
    } else if (seat && from === 0) {
      if (p.type === 'play' && !playing && p.tick === next) begin();
      if (p.type === 'pause' && p.tick === next) stop();
      if (p.type === 'check' && Number.isSafeInteger(p.tick) && p.tick <= next && p.tick >= next - 2 * hz) {
        expected.set(p.tick, p.digest);
        compare(p.tick);
      }
      if (p.type === 'tick' && playing) {
        if (
          p.tick !== next ||
          next >= limit ||
          pending.length >= hz * 2 ||
          !Array.isArray(p.values) ||
          p.values.length !== seats ||
          !p.values.every(schema.accepts)
        )
          return fail('Missing or invalid tick. Rejoin from a save.');
        next++;
        watch(0);
        pending.push({ values: p.values });
        if (local.some(Boolean) && now() - lastSample >= 75) input(local);
        void drain();
      }
    }
  }
  return {
    receive,
    input,
    hello,
    start: startPlay,
    pause,
    disconnect: () => fail('Peer disconnected. Rejoin from the last shared save.'),
    snapshot: () => ({ runs: tape.snapshot(), tick: tape.tick, digest: frame.digest }),
    close() {
      clearDeadlines();
      disposed = true;
      clearTimeout(clock);
      pending = [];
    },
  };
}
