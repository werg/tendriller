// A shared window's live group: while a window is open in this tab, the device is in the window's
// signal group (`session.signals.join`), so the page's presence lists it among the window's
// viewers (helpers/presence.mjs `presenceViewers`) and Chronolog's mesh links the viewers to each
// other. Live drafts, cursors and previews of the window go to the group alone, over those links
// (the page log service relays a frame to a viewer no link reaches). Closing or hiding the window
// leaves the group; nothing is buffered meanwhile, and durable work always goes through the log.
//
// Group signals are disposable: a frame can be lost or arrive out of order. Send state (the latest
// draft, the latest cursor), never a step another viewer must not miss.
import { presenceViewers } from './presence.mjs';

/** The signal topic of window `id`'s group. */
export function windowGroupTopic(id) {
  const clean = String(id ?? '').replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 150);
  if (!clean) throw new TypeError('A window group needs the window id');
  return `window/${clean}`;
}

const MAX_LANES = 32;
const MAX_QUEUE = 64;

/**
 * Window `id`'s group on a page `session`. `open()` joins it (the window is shown here) and
 * `hide()` leaves it; `close()` leaves for good. `signals` is the group's surface for the
 * window's views: `send(lane, payload)` reaches the other viewers (0 when the window is not open
 * here), `subscribe({ topics: lanes, signal })` yields `{ topic: lane, payload, authorId, via }`
 * while it is open. `viewers()` lists the other devices that have the window open.
 */
export function joinWindowGroup(session, { id } = {}) {
  const source = session?.signals;
  if (!source || source.available === false || typeof source.join !== 'function' || typeof source.subscribe !== 'function') {
    throw Object.assign(Error('This page has no live signals to share a window with'), { code: 'WINDOW_GROUP_UNAVAILABLE' });
  }
  const topic = windowGroupTopic(id);
  let joined = null;      // AbortController of the current membership
  let closed = false;
  const waiters = new Set();
  const wake = () => { for (const fn of [...waiters]) fn(); };

  function open() {
    if (closed || joined) return;
    const membership = joined = new AbortController();
    void Promise.resolve().then(() => source.join(topic)).then(leave => {
      if (membership.signal.aborted) { leave?.(); return null; }
      membership.signal.addEventListener('abort', () => leave?.(), { once: true });
      return leave;
    }, () => null);
    wake();
  }
  function hide() {
    if (!joined) return;
    joined.abort();
    joined = null;
    wake();
  }
  const lanesOf = topics => {
    const lanes = new Set(topics);
    if (!lanes.size || lanes.size > MAX_LANES || [...lanes].some(lane => typeof lane !== 'string' || !lane || lane.length > 128)) {
      throw new TypeError(`A window group subscription names 1-${MAX_LANES} lanes`);
    }
    return lanes;
  };
  const signals = Object.freeze({
    available: true,
    async send(lane, payload) {
      if (closed || !joined || typeof lane !== 'string' || !lane) return 0;
      await source.send(topic, { lane, payload });
      return 1;
    },
    async *subscribe({ topics, signal } = {}) {
      const lanes = lanesOf(topics);
      while (!closed && !signal?.aborted) {
        // Only while the window is open here: subscribing to the topic is being in its group
        if (!joined) {
          await new Promise(resolve => {
            const done = () => { waiters.delete(done); signal?.removeEventListener('abort', done); resolve(); };
            waiters.add(done);
            signal?.addEventListener('abort', done, { once: true });
          });
          continue;
        }
        // Ends with the membership, the caller's signal, or the caller leaving the loop
        const local = new AbortController();
        const stop = AbortSignal.any([joined.signal, local.signal, ...(signal ? [signal] : [])]);
        const queue = [];
        let next = null;
        const pump = (async () => {
          try {
            for await (const frame of source.subscribe({ topics: [topic], signal: stop })) {
              const body = frame?.payload;
              if (!body || typeof body !== 'object' || !lanes.has(body.lane)) continue;
              if (queue.length >= MAX_QUEUE) queue.shift();
              queue.push(Object.freeze({ topic: body.lane, payload: body.payload, authorId: frame.authorId, via: frame.via }));
              next?.();
            }
          } catch { /* The group ended with the session or the membership */ }
          next?.();
        })();
        const ended = () => next?.();
        stop.addEventListener('abort', ended, { once: true });
        try {
          while (!stop.aborted) {
            if (queue.length) { yield queue.shift(); continue; }
            await new Promise(resolve => { next = resolve; });
            next = null;
          }
        } finally {
          stop.removeEventListener('abort', ended);
          local.abort();
        }
        await pump;
      }
    },
  });
  function close() {
    if (closed) return;
    hide();
    closed = true;
    wake();
  }
  session.signal?.addEventListener?.('abort', close, { once: true });
  return Object.freeze({
    topic,
    signals,
    open,
    hide,
    close,
    get isOpen() { return Boolean(joined); },
    /** The other devices that have this window open (from the page's presence). */
    viewers: () => (session.presence?.available === true ? presenceViewers(session.presence.entries(), topic) : []),
  });
}

/**
 * An ordered, reliable lane over a group's disposable signals, for a protocol that must not miss a
 * step (the desktop's co-op lockstep). Each sender numbers its packets and resends them until every
 * device it has heard on the lane acknowledges them; a receiver delivers each sender's packets once
 * and in order, starting from the oldest one the sender still holds when they first meet.
 * Packets go out in batches, one signed frame every `flushMs` at most, so a 35 Hz protocol does not
 * cost 35 signatures a second. `onMessage(authorId, payload)` gets them. `forget(authorId)` drops a
 * device that left (its acknowledgements no longer hold packets back).
 */
export function createOrderedLane(signals, lane, {
  onMessage, signal, flushMs = 50, resendMs = 300, maxPending = 512, maxBatch = 64, now = () => Date.now(),
} = {}) {
  if (typeof signals?.send !== 'function' || typeof signals.subscribe !== 'function') throw new TypeError('An ordered lane needs group signals');
  if (typeof onMessage !== 'function') throw new TypeError('An ordered lane needs onMessage');
  const stream = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  let out = 0, ackDue = false, timer = null;
  const pending = new Map();  // n -> { payload, at (last sent, or null), tries }
  const received = new Map(); // `${author}/${stream}` -> { author, stream, next, buffer }
  const ackedBy = new Map();  // `${author}/${stream}` -> { author, n }: what each device holds of ours
  const acks = () => Object.fromEntries([...received.values()].map(state => [state.stream, state.next - 1]));

  function flush() {
    timer = null;
    if (lifetime.aborted) return;
    const holders = [...ackedBy.values()];
    if (holders.length) {
      const floor = Math.min(...holders.map(holder => holder.n));
      for (const n of pending.keys()) if (n <= floor) pending.delete(n);
    }
    // New packets, then the oldest unacknowledged ones whose wait (backing off) is over; nobody
    // heard yet means nobody to resend to
    const at = now();
    const batch = [];
    for (const [n, item] of pending) {
      if (batch.length >= maxBatch) break;
      const fresh = item.at === null;
      if (!fresh && (!holders.length || at - item.at < resendMs * 2 ** Math.min(item.tries - 1, 3))) continue;
      item.at = at;
      item.tries++;
      batch.push([n, item.payload]);
    }
    if (batch.length || ackDue) {
      const body = { s: stream, a: acks(), ...(batch.length ? { f: pending.keys().next().value, p: batch } : {}) };
      void signals.send(lane, body).catch(() => { /* Resent on a later round */ });
    }
    ackDue = false;
    schedule();
  }
  // Flush soon while there is something new or something to acknowledge; otherwise at the resend pace
  let soon = false;
  function schedule() {
    if (lifetime.aborted) return;
    const waiting = ackDue || [...pending.values()].some(item => item.at === null);
    if (timer && (soon || !waiting)) return;
    if (!waiting && !pending.size) return;
    clearTimeout(timer);
    soon = waiting;
    timer = setTimeout(flush, waiting ? flushMs : resendMs);
    timer.unref?.();
  }
  lifetime.addEventListener('abort', () => { clearTimeout(timer); timer = null; }, { once: true });

  const deliver = (state, n, payload) => {
    if (n < state.next || state.buffer.has(n) || state.buffer.size >= maxPending) return;
    state.buffer.set(n, payload);
    while (state.buffer.has(state.next)) {
      const item = state.buffer.get(state.next);
      state.buffer.delete(state.next);
      state.next++;
      try { onMessage(state.author, item); } catch { /* A handler's failure is its own */ }
    }
  };
  const receive = ({ payload: body, authorId }) => {
    if (!body || typeof body !== 'object' || typeof body.s !== 'string' || body.s === stream || typeof authorId !== 'string') return;
    const key = `${authorId}/${body.s}`;
    // Any frame makes its device a holder: packets from here on wait for its acknowledgement
    const ack = body.a && typeof body.a === 'object' ? body.a[stream] : undefined;
    ackedBy.set(key, { author: authorId, n: Math.max(Number.isSafeInteger(ack) ? ack : 0, ackedBy.get(key)?.n ?? 0) });
    const packets = Array.isArray(body.p) ? body.p.filter(item => Array.isArray(item) && Number.isSafeInteger(item[0]) && item[0] >= 1) : [];
    if (!packets.length) return;
    let state = received.get(key);
    if (!state) {
      // First contact: start from the oldest packet the sender still holds (`f`)
      const lowest = Math.min(...packets.map(item => item[0]));
      const first = Number.isSafeInteger(body.f) && body.f >= 1 && body.f <= lowest ? body.f : lowest;
      received.set(key, state = { author: authorId, stream: body.s, next: first, buffer: new Map() });
    }
    for (const [n, payload] of packets) deliver(state, n, payload);
    ackDue = true;
    schedule();
  };

  const done = (async () => {
    try {
      for await (const frame of signals.subscribe({ topics: [lane], signal: lifetime })) receive(frame);
    } catch { /* The lane ended with its group */ }
  })();

  return Object.freeze({
    /** Send `payload` to the lane's other devices, in order and until acknowledged. */
    send(payload) {
      if (lifetime.aborted) return;
      pending.set(++out, { payload, at: null, tries: 0 });
      while (pending.size > maxPending) pending.delete(pending.keys().next().value);
      schedule();
    },
    forget(authorId) {
      for (const [key, holder] of ackedBy) if (holder.author === authorId) ackedBy.delete(key);
      for (const [key, state] of received) if (state.author === authorId) received.delete(key);
    },
    done,
    close() { stop.abort(); },
  });
}
