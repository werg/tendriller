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
 * and in order, starting from the oldest one the sender still holds when they first meet. `onMessage(authorId, payload)` gets them.
 * `forget(authorId)` drops a device that left (its acknowledgements no longer hold packets back).
 */
export function createOrderedLane(signals, lane, {
  onMessage, signal, resendMs = 200, maxPending = 512, maxResends = 8, now = () => Date.now(),
} = {}) {
  if (typeof signals?.send !== 'function' || typeof signals.subscribe !== 'function') throw new TypeError('An ordered lane needs group signals');
  if (typeof onMessage !== 'function') throw new TypeError('An ordered lane needs onMessage');
  const stream = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  let out = 0, ackDue = false;
  const pending = new Map();  // n -> { payload, at }
  const received = new Map(); // `${author}/${stream}` -> { author, stream, next, buffer }
  const ackedBy = new Map();  // `${author}/${stream}` -> { author, n }: what each device holds of ours
  const acks = () => Object.fromEntries([...received.values()].map(state => [state.stream, state.next - 1]));
  const transmit = body => { void signals.send(lane, body).catch(() => { /* Resent on the next round */ }); };

  const receive = ({ payload: body, authorId }) => {
    if (!body || typeof body !== 'object' || typeof body.s !== 'string' || body.s === stream || typeof authorId !== 'string') return;
    const key = `${authorId}/${body.s}`;
    // Any frame makes its device a holder: packets from here on wait for its acknowledgement
    const ack = body.a && typeof body.a === 'object' ? body.a[stream] : undefined;
    ackedBy.set(key, { author: authorId, n: Math.max(Number.isSafeInteger(ack) ? ack : 0, ackedBy.get(key)?.n ?? 0) });
    if (!Number.isSafeInteger(body.n) || body.n < 1) return;
    let state = received.get(key);
    // First contact: start from the oldest packet the sender still holds (`f`)
    const first = Number.isSafeInteger(body.f) && body.f >= 1 && body.f <= body.n ? body.f : body.n;
    if (!state) received.set(key, state = { author: authorId, stream: body.s, next: first, buffer: new Map() });
    ackDue = true;
    if (body.n < state.next || state.buffer.has(body.n) || state.buffer.size >= maxPending) return;
    state.buffer.set(body.n, body.d);
    while (state.buffer.has(state.next)) {
      const payload = state.buffer.get(state.next);
      state.buffer.delete(state.next);
      state.next++;
      try { onMessage(authorId, payload); } catch { /* A handler's failure is its own */ }
    }
  };

  const round = () => {
    if (lifetime.aborted) return;
    const holders = [...ackedBy.values()];
    if (holders.length) {
      const floor = Math.min(...holders.map(holder => holder.n));
      for (const n of pending.keys()) if (n <= floor) pending.delete(n);
    }
    // Resend the oldest unacknowledged packets, a few per round, each backing off: a slow
    // receiver must not turn into a storm of signed frames. Nobody heard yet: nobody to resend to.
    const at = now();
    let sent = 0;
    if (holders.length) {
      for (const [n, item] of pending) {
        if (sent >= maxResends) break;
        if (at - item.at < resendMs * 2 ** Math.min(item.tries, 3)) continue;
        item.at = at;
        item.tries++;
        sent++;
        transmit({ s: stream, n, f: pending.keys().next().value, d: item.payload, a: acks() });
      }
    }
    if (ackDue && !sent) transmit({ s: stream, a: acks() });
    ackDue = false;
  };
  const timer = setInterval(round, resendMs);
  timer.unref?.();
  lifetime.addEventListener('abort', () => clearInterval(timer), { once: true });

  const done = (async () => {
    try {
      for await (const frame of signals.subscribe({ topics: [lane], signal: lifetime })) receive(frame);
    } catch { /* The lane ended with its group */ }
  })();

  return Object.freeze({
    /** Send `payload` to the lane's other devices, in order and until acknowledged. */
    send(payload) {
      if (lifetime.aborted) return;
      const n = ++out;
      pending.set(n, { payload, at: now(), tries: 0 });
      while (pending.size > maxPending) pending.delete(pending.keys().next().value);
      transmit({ s: stream, n, f: pending.keys().next().value, d: payload, a: acks() });
      ackDue = false;
    },
    forget(authorId) {
      for (const [key, holder] of ackedBy) if (holder.author === authorId) ackedBy.delete(key);
      for (const [key, state] of received) if (state.author === authorId) received.delete(key);
    },
    done,
    close() { stop.abort(); },
  });
}
