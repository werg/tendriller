// Bounded, disposable request/reply over authenticated live signals. Replies are
// JSON, not journal entries. Retries reuse an ID; fragments from different
// computations never mix. Signal topics are visible to application members, not
// a private channel to the requesting device.
const MAX_FRAME = 16_384, MAX_REPLY = 4 * 1024 * 1024, MAX_PARTS = 512;
// The signed CBOR frame is limited to 16 KiB. Reserve 7 KiB for the full
// 1952-byte public key, 3309-byte signature and bounded protocol metadata.
const PAYLOAD_BUDGET = 9 * 1024;
const MAX_CACHE = 32, MAX_CACHE_BYTES = 8 * 1024 * 1024, MAX_WAITING = 16;
const encoder = new TextEncoder();

export interface SubscribeOptions {
  topics?: readonly string[];
  mode?: 'all';
  signal?: AbortSignal;
}

/** A received signal, as far as it is read. */
export interface ReceivedSignal {
  readonly authorId: string;
  readonly payload: unknown;
}

/** The live signals these helpers use; a page session's `signals` are these. */
export interface RequestSignals {
  send(topic: string, payload: unknown, options?: { ttlMs?: number; signal?: AbortSignal }): unknown;
  subscribe(options?: SubscribeOptions): AsyncIterable<ReceivedSignal>;
}

export interface ReachStatus {
  readonly online?: boolean;
  readonly connectedPeers?: number;
}

export interface ConnectableSession {
  status: ReachStatus;
  onStatus(listener: (status: ReachStatus) => void): () => void;
}

export interface SendingSession {
  readonly signals: RequestSignals;
  readonly signal?: AbortSignal;
}

export type RequestingSession = ConnectableSession & SendingSession & {
  readonly identity: { readonly publicKey: string };
};

export type ServingSession = SendingSession & {
  readonly identity: { readonly publicKey: string };
};

/** The untrusted fields of a reply frame. */
export interface Frame {
  id?: string;
  g?: unknown;
  r?: unknown;
  i?: number;
  n?: number;
  z?: unknown;
  error?: unknown;
  code?: unknown;
  to?: unknown;
  q?: unknown;
  input?: unknown;
}

/** One frame of a reply: a piece of its JSON, or why it failed. */
export interface ReplyPart {
  id: string;
  g: string;
  r: string;
  i?: number;
  n?: number;
  z?: string;
  error?: string;
  code?: string;
}

/** A request awaiting its reply. */
interface Pending {
  /** By computation. */
  assemblies: Map<string, { pieces: Map<number, string>; n: number | undefined }>;
  total: number;
  done: boolean;
  progressAt: number;
  resolve(answer: unknown): void;
  reject(error: unknown): void;
  /** The only author whose reply counts (`createAgentRpc`). */
  target?: string;
}

export type RequestHandler = (method: string, input: unknown, context: { from: string; signal: AbortSignal }) => unknown;

export interface ServeOptions {
  handle: RequestHandler;
  requestTopic?: string;
  replyTopic?: string;
  signal?: AbortSignal;
  cacheMs?: number;
}

export interface RequestCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface Cached {
  bytes: number;
  pending: boolean;
  active: Promise<void> | null;
  until: number;
  parts?: Promise<ReplyPart[]>;
}

const recipientId = async (key: string): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key))), byte => byte.toString(16).padStart(2, '0')).join('');
const bytes = (value: unknown): number => encoder.encode(JSON.stringify(value)).length;
const TRANSIENT = new Set(['SIGNAL_ROUTE_UNAVAILABLE', 'SIGNAL_BACKPRESSURE', 'SIGNAL_SEND_TIMEOUT']);
const fail = (code: string, message = code): Error & { code: string } => Object.assign(new Error(message), { code });
const combine = (...signals: (AbortSignal | null | undefined)[]): AbortSignal =>
  AbortSignal.any(signals.filter((s): s is AbortSignal => s !== undefined && s !== null));

function owned<T>(task: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  const promise = Promise.resolve(task);
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    if (signal.aborted) { void promise.catch(() => {}); abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function deadline(signal: AbortSignal, timeoutMs: number, code: string): { signal: AbortSignal; close(): void } {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw fail('REQUEST_OPTIONS_INVALID');
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(fail(code)), timeoutMs);
  return { signal: combine(signal, stop.signal), close() { clearTimeout(timer); stop.abort(fail('REQUEST_FINISHED')); } };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      error ? reject(error) : resolve();
    };
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(), ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

/**
 * Wait until the session can route signals.
 * `_peer`: the peer the caller waits to reach (connection is session-wide; replies authenticate the peer).
 */
export function whenConnected(
  session: ConnectableSession,
  _peer: string | undefined,
  { signal }: { signal?: AbortSignal } = {},
): Promise<void> {
  signal?.throwIfAborted();
  // Signals leave this device when it reaches the host (`online`) or has a direct link
  // (`connectedPeers`). That only permits an attempt; replies still authenticate the named peer
  // and request identity below.
  const source = session;
  const routed = (status: ReachStatus | null | undefined) => status?.online === true || Number(status?.connectedPeers) > 0;
  if (routed(source.status)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let off: (() => void) | undefined;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      off?.();
      signal?.removeEventListener('abort', abort);
      error ? reject(error) : resolve();
    };
    const abort = () => finish(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      off = source.onStatus(status => { if (routed(status)) finish(); });
      if (settled) off();
      if (signal?.aborted) abort();
      else if (routed(source.status)) finish();
    } catch (error) { finish(error); }
  });
}

/** Complete generated payloads leave room for the signed wire envelope. */
function splitReply(id: string, g: string, r: string, value: unknown): ReplyPart[] {
  const text = JSON.stringify(value);
  if (typeof text !== 'string') throw fail('REQUEST_REPLY_INVALID');
  if (encoder.encode(text).length > MAX_REPLY) throw fail('REQUEST_REPLY_TOO_LARGE');
  const parts: ReplyPart[] = [];
  const boundary = (end: number) => end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '') && /[\uDC00-\uDFFF]/.test(text[end] ?? '') ? end - 1 : end;
  for (let start = 0; start < text.length;) {
    if (parts.length === MAX_PARTS) throw fail('REQUEST_REPLY_TOO_LARGE');
    let low = start, high = Math.min(text.length, start + MAX_FRAME);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2), end = boundary(middle);
      if (bytes({ id, g, r, i: MAX_PARTS - 1, n: MAX_PARTS, z: text.slice(start, end) }) <= PAYLOAD_BUDGET) low = middle;
      else high = middle - 1;
    }
    const end = boundary(low);
    if (end <= start) throw fail('REQUEST_REPLY_TOO_LARGE');
    parts.push({ id, g, r, i: parts.length, n: 0, z: text.slice(start, end) });
    start = end;
  }
  for (const part of parts) part.n = parts.length;
  return parts;
}

/**
 * Browser/facade side. Close cancels pending sends and connectivity waits too.
 * `peer` is the answering device's key; without one no reply is accepted.
 */
export function createSignalRequests(
  session: RequestingSession,
  {
    peer,
    requestTopic = 'app/request',
    replyTopic = 'app/reply',
    retryMs = 3000,
  }: { peer?: string; requestTopic?: string; replyTopic?: string; retryMs?: number },
) {
  if (!Number.isSafeInteger(retryMs) || retryMs < 1 || retryMs > 60_000) throw fail('REQUEST_OPTIONS_INVALID');
  const waiting = new Map<string | undefined, Pending>();
  const stop = new AbortController(), lifetime = combine(stop.signal, session.signal);
  const recipient = recipientId(session.identity.publicKey);
  void (async () => {
    for await (const signal of session.signals.subscribe({ topics: [replyTopic], mode: 'all', signal: lifetime })) {
      if (signal.authorId !== peer) continue;
      const { id, g, r, i, n, z, error, code } = (signal.payload ?? {}) as Frame;
      if (r !== await recipient) continue;
      const entry = waiting.get(id);
      if (!entry || entry.done) continue;
      try {
        if (typeof g !== 'string' || !g.length || g.length > 128 || bytes(signal.payload) > MAX_FRAME) throw fail('REQUEST_REPLY_INVALID');
        let assembly = entry.assemblies.get(g);
        if (!assembly) {
          if (entry.assemblies.size >= 32) throw fail('REQUEST_REPLY_INVALID');
          entry.assemblies.set(g, assembly = { pieces: new Map(), n: undefined });
        }
        if (typeof error === 'string') throw fail(typeof code === 'string' ? code.slice(0, 128) : 'REQUEST_FAILED', error.slice(0, 2000));
        if (
          typeof i !== 'number' || typeof n !== 'number' || !Number.isSafeInteger(i) || !Number.isSafeInteger(n)
          || n < 1 || n > MAX_PARTS || i < 0 || i >= n || typeof z !== 'string'
          || (assembly.n !== undefined && n !== assembly.n)
        ) throw fail('REQUEST_REPLY_INVALID');
        assembly.n = n;
        if (assembly.pieces.has(i)) { if (assembly.pieces.get(i) !== z) throw fail('REQUEST_REPLY_INVALID'); continue; }
        entry.total += encoder.encode(z).length;
        if (entry.total > MAX_REPLY) throw fail('REQUEST_REPLY_TOO_LARGE');
        assembly.pieces.set(i, z);
        entry.progressAt = Date.now();
        if (assembly.pieces.size === n) {
          const text = Array.from({ length: n }, (_, index) => assembly.pieces.get(index)).join('');
          let answer: unknown;
          try { answer = JSON.parse(text); } catch { throw fail('REQUEST_REPLY_INVALID'); }
          entry.done = true;
          entry.resolve(answer);
        }
      } catch (error) { entry.done = true; entry.reject(error); }
    }
    if (!lifetime.aborted) stop.abort(fail('REQUEST_STREAM_CLOSED'));
  })().catch(error => stop.abort(error));
  return Object.freeze({
    async request<T = unknown>(name: string, input: unknown = null, { signal, timeoutMs = 30_000 }: RequestCallOptions = {}): Promise<T> {
      const base = combine(lifetime, signal);
      base.throwIfAborted();
      if (waiting.size >= MAX_WAITING) throw fail('REQUEST_BUSY');
      const id = crypto.randomUUID(), payload = { id, q: name, input };
      if (typeof name !== 'string' || bytes(payload) > PAYLOAD_BUDGET) throw fail('REQUEST_TOO_LARGE');
      const scope = deadline(base, timeoutMs, 'REQUEST_TIMEOUT');
      let resolve!: (answer: unknown) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
      const entry: Pending = { assemblies: new Map(), total: 0, done: false, progressAt: 0, resolve, reject };
      waiting.set(id, entry);
      const abort = () => { entry.done = true; entry.reject(scope.signal.reason); };
      scope.signal.addEventListener('abort', abort, { once: true });
      if (scope.signal.aborted) abort();
      const sending = (async () => {
        while (!entry.done) {
          scope.signal.throwIfAborted();
          if (Date.now() - entry.progressAt >= retryMs) {
            await whenConnected(session, peer, { signal: scope.signal });
            scope.signal.throwIfAborted();
            try { await owned(session.signals.send(requestTopic, payload, { ttlMs: 20_000, signal: scope.signal }), scope.signal); }
            catch (error) { if (!TRANSIENT.has((error as { code: string }).code)) throw error; }
          }
          if (!entry.done) await sleep(retryMs, scope.signal);
        }
      })();
      void sending.catch(error => { entry.done = true; entry.reject(error); });
      try { return (await result) as T; }
      finally {
        entry.done = true;
        waiting.delete(id);
        scope.signal.removeEventListener('abort', abort);
        scope.close();
        await sending.catch(() => {});
      }
    },
    close() { stop.abort(fail('REQUEST_CLOSED')); },
  });
}

/**
 * Retry refused pieces within one fixed batch lifetime, never once per piece.
 * Returns how many sends were retried.
 */
export async function sendPieces(
  session: SendingSession,
  topic: string,
  parts: readonly unknown[],
  { signal, ttlMs = 30_000 }: { signal?: AbortSignal; ttlMs?: number } = {},
): Promise<number> {
  const base = combine(session.signal, signal);
  base.throwIfAborted();
  const scope = deadline(base, ttlMs, 'SIGNAL_SEND_TIMEOUT');
  let retries = 0;
  try {
    for (const part of parts) {
      if (bytes(part) > MAX_FRAME) throw fail('SIGNAL_FRAME_TOO_LARGE');
      for (let attempt = 0;; attempt++) {
        scope.signal.throwIfAborted();
        // The deadline bounds this wait only. Delivery follows the caller's lifetime:
        // a session may resolve after local delivery while remote delivery continues,
        // and closing the per-call deadline must not cancel that in-flight frame.
        try { await owned(session.signals.send(topic, part, { ttlMs, signal: base }), scope.signal); break; }
        catch (error) {
          if (!TRANSIENT.has((error as { code: string }).code) || scope.signal.aborted) throw error;
          retries++;
          await sleep(250 * 2 ** Math.min(attempt, 4), scope.signal);
        }
      }
    }
    return retries;
  } finally { scope.close(); }
}

/**
 * Native side. Cache scope is authenticated author + ID, never ID alone.
 * 4 MiB / 512-piece answers, 32 entries and 8 MiB cached payloads are hard caps.
 * Terminal delivery failures reject this service promise instead of disappearing.
 */
export async function serveSignalRequests(
  session: ServingSession | SendingSession,
  { handle, requestTopic = 'app/request', replyTopic = 'app/reply', signal, cacheMs = 60_000 }: ServeOptions,
): Promise<void> {
  if (!Number.isSafeInteger(cacheMs) || cacheMs < 0 || cacheMs > 300_000) throw fail('REQUEST_OPTIONS_INVALID');
  const stop = new AbortController(), lifetime = combine(stop.signal, session.signal, signal);
  const recent = new Map<string, Cached>();
  const jobs = new Set<Promise<void>>();
  const executions = new Set<Promise<unknown>>();
  let cachedBytes = 0;
  let failure: unknown;
  let failed = false;
  const forget = (key: string) => { const entry = recent.get(key); if (entry) cachedBytes -= entry.bytes; recent.delete(key); };
  const evict = () => { for (const [key, entry] of recent) if (!entry.pending && !entry.active) { forget(key); return true; } return false; };
  const errorPart = (id: string, g: string, r: string, error: unknown): ReplyPart[] => {
    let message = 'Request failed', code = 'REQUEST_FAILED';
    const thrown = error as { message?: unknown; code?: unknown } | null | undefined;
    try { message = String(thrown?.message ?? error).slice(0, 2000); code = String(thrown?.code || code).slice(0, 128); } catch { /* Hostile thrown values are not protocol objects. */ }
    const part = { id, g, r, error: message, code };
    while (bytes(part) > PAYLOAD_BUDGET && part.error.length) part.error = part.error.slice(0, Math.floor(part.error.length / 2));
    return [part];
  };
  const dispatch = (entry: Cached) => {
    if (entry.active) return;
    const job = (async () => {
      const parts = await entry.parts;
      if (!parts) return;
      lifetime.throwIfAborted();
      await sendPieces(session, replyTopic, parts, { signal: lifetime });
    })();
    entry.active = job;
    jobs.add(job);
    void job.catch(error => { if (!lifetime.aborted) { failed = true; failure = error; stop.abort(error); } }).finally(() => { entry.active = null; jobs.delete(job); });
  };
  try {
    lifetime.throwIfAborted();
    for await (const request of session.signals.subscribe({ topics: [requestTopic], mode: 'all', signal: lifetime })) {
      lifetime.throwIfAborted();
      const { id, q, input } = (request.payload ?? {}) as Frame;
      if (typeof request.authorId !== 'string' || typeof id !== 'string' || !id.length || id.length > 128 || typeof q !== 'string' || bytes(request.payload) > MAX_FRAME) continue;
      for (const [key, entry] of recent) if (!entry.pending && !entry.active && entry.until <= Date.now()) forget(key);
      const key = JSON.stringify([request.authorId, id]), cached = recent.get(key);
      if (cached) { dispatch(cached); continue; } // Same author/ID retains its ORIGINAL name/input.
      while (recent.size >= MAX_CACHE && evict()) { /* bounded cache */ }
      if (recent.size >= MAX_CACHE) continue; // Busy requests can retry; never grow work without bound.
      const g = crypto.randomUUID();
      const entry: Cached = { bytes: 0, pending: true, active: null, until: Infinity };
      recent.set(key, entry);
      entry.parts = (async () => {
        const address = await recipientId(request.authorId);
        const scope = deadline(lifetime, 30_000, 'REQUEST_TIMEOUT');
        let parts: ReplyPart[];
        try {
          if (executions.size >= MAX_CACHE) throw fail('REQUEST_BUSY');
          const execution = Promise.resolve().then(() => handle(q, input ?? null, { from: request.authorId, signal: scope.signal }));
          executions.add(execution);
          // A deadline releases its waiter, not the underlying provider slot.
          void execution.then(() => executions.delete(execution), () => executions.delete(execution));
          parts = splitReply(id, g, address, await owned(execution, scope.signal));
        }
        catch (error) { parts = errorPart(id, g, address, error); }
        finally { scope.close(); }
        lifetime.throwIfAborted();
        let size = parts.reduce((sum, part) => sum + bytes(part), 0);
        // Reserve one bounded error envelope per entry, including when all data
        // replies are active and therefore cannot be evicted.
        const limit = typeof parts[0]?.error === 'string' ? MAX_CACHE_BYTES : MAX_CACHE_BYTES - MAX_CACHE * MAX_FRAME;
        while (cachedBytes + size > limit && evict()) { /* retain active replies */ }
        if (cachedBytes + size > limit) { parts = errorPart(id, g, address, fail('REQUEST_BUSY')); size = parts.reduce((sum, part) => sum + bytes(part), 0); }
        entry.bytes = size;
        cachedBytes += size;
        entry.pending = false;
        entry.until = Date.now() + cacheMs;
        return parts;
      })();
      dispatch(entry);
    }
  } catch (error) { if (!lifetime.aborted) { failed = true; failure = error; } }
  // Uncooperative provider promises retain capacity until they settle, but do
  // not prevent service shutdown. Late results cannot send or alter the cache.
  finally { stop.abort(failed ? failure : fail('REQUEST_CLOSED')); await Promise.allSettled([...jobs]); recent.clear(); }
  if (failed) throw failure;
}

/**
 * Multi-agent ephemeral RPC client: address any agent dynamically by public key
 * over session.signals (4 MiB / 512-piece chunked JSON replies, zero durable journal writes).
 */
export function createAgentRpc(
  session: RequestingSession,
  {
    requestTopic = 'agent/rpc/req',
    replyTopic = 'agent/rpc/res',
    retryMs = 3000,
  }: { requestTopic?: string; replyTopic?: string; retryMs?: number } = {},
) {
  if (!Number.isSafeInteger(retryMs) || retryMs < 1 || retryMs > 60_000) throw fail('REQUEST_OPTIONS_INVALID');
  const waiting = new Map<string | undefined, Pending>();
  const stop = new AbortController(), lifetime = combine(stop.signal, session.signal);
  const recipient = recipientId(session.identity.publicKey);
  void (async () => {
    for await (const signal of session.signals.subscribe({ topics: [replyTopic], mode: 'all', signal: lifetime })) {
      const { id, g, r, i, n, z, error, code } = (signal.payload ?? {}) as Frame;
      if (r !== await recipient) continue;
      const entry = waiting.get(id);
      if (!entry || entry.done || signal.authorId !== entry.target) continue;
      try {
        if (typeof g !== 'string' || !g.length || g.length > 128 || bytes(signal.payload) > MAX_FRAME) throw fail('REQUEST_REPLY_INVALID');
        let assembly = entry.assemblies.get(g);
        if (!assembly) {
          if (entry.assemblies.size >= 32) throw fail('REQUEST_REPLY_INVALID');
          entry.assemblies.set(g, assembly = { pieces: new Map(), n: undefined });
        }
        if (typeof error === 'string') throw fail(typeof code === 'string' ? code.slice(0, 128) : 'REQUEST_FAILED', error.slice(0, 2000));
        if (
          typeof i !== 'number' || typeof n !== 'number' || !Number.isSafeInteger(i) || !Number.isSafeInteger(n)
          || n < 1 || n > MAX_PARTS || i < 0 || i >= n || typeof z !== 'string'
          || (assembly.n !== undefined && n !== assembly.n)
        ) throw fail('REQUEST_REPLY_INVALID');
        assembly.n = n;
        if (assembly.pieces.has(i)) { if (assembly.pieces.get(i) !== z) throw fail('REQUEST_REPLY_INVALID'); continue; }
        entry.total += encoder.encode(z).length;
        if (entry.total > MAX_REPLY) throw fail('REQUEST_REPLY_TOO_LARGE');
        assembly.pieces.set(i, z);
        entry.progressAt = Date.now();
        if (assembly.pieces.size === n) {
          const text = Array.from({ length: n }, (_, index) => assembly.pieces.get(index)).join('');
          let answer: unknown;
          try { answer = JSON.parse(text); } catch { throw fail('REQUEST_REPLY_INVALID'); }
          entry.done = true;
          entry.resolve(answer);
        }
      } catch (err) { entry.done = true; entry.reject(err); }
    }
    if (!lifetime.aborted) stop.abort(fail('REQUEST_STREAM_CLOSED'));
  })().catch(error => stop.abort(error));
  return Object.freeze({
    async call<T = unknown>(
      targetPublicKey: string,
      method: string,
      input: unknown = null,
      { signal, timeoutMs = 30_000 }: RequestCallOptions = {},
    ): Promise<T> {
      if (typeof targetPublicKey !== 'string' || !/^[a-f0-9]{3904}$/u.test(targetPublicKey)) throw fail('REQUEST_TARGET_INVALID');
      const base = combine(lifetime, signal);
      base.throwIfAborted();
      const id = crypto.randomUUID(), payload = { id, to: await recipientId(targetPublicKey), q: method, input };
      base.throwIfAborted();
      if (waiting.size >= MAX_WAITING) throw fail('REQUEST_BUSY');
      if (typeof method !== 'string' || bytes(payload) > PAYLOAD_BUDGET) throw fail('REQUEST_TOO_LARGE');
      const scope = deadline(base, timeoutMs, 'REQUEST_TIMEOUT');
      let resolve!: (answer: unknown) => void;
      let reject!: (error: unknown) => void;
      const result = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
      const entry: Pending = { target: targetPublicKey, assemblies: new Map(), total: 0, done: false, progressAt: 0, resolve, reject };
      waiting.set(id, entry);
      const abort = () => { entry.done = true; entry.reject(scope.signal.reason); };
      scope.signal.addEventListener('abort', abort, { once: true });
      if (scope.signal.aborted) abort();
      const sending = (async () => {
        while (!entry.done) {
          scope.signal.throwIfAborted();
          if (Date.now() - entry.progressAt >= retryMs) {
            await whenConnected(session, targetPublicKey, { signal: scope.signal });
            scope.signal.throwIfAborted();
            try { await owned(session.signals.send(requestTopic, payload, { ttlMs: 20_000, signal: scope.signal }), scope.signal); }
            catch (err) { if (!TRANSIENT.has((err as { code: string }).code)) throw err; }
          }
          if (!entry.done) await sleep(retryMs, scope.signal);
        }
      })();
      void sending.catch(err => { entry.done = true; entry.reject(err); });
      try { return (await result) as T; }
      finally {
        entry.done = true;
        waiting.delete(id);
        scope.signal.removeEventListener('abort', abort);
        scope.close();
        await sending.catch(() => {});
      }
    },
    close() { stop.abort(fail('REQUEST_CLOSED')); },
  });
}

/**
 * Multi-agent ephemeral RPC server: handles requests explicitly addressed to this agent's public key.
 */
export function serveAgentRpc(
  session: ServingSession,
  { handle, requestTopic = 'agent/rpc/req', replyTopic = 'agent/rpc/res', signal, cacheMs = 60_000 }: ServeOptions,
): Promise<void> {
  const recipient = recipientId(session.identity.publicKey);
  const wrappedSession: ServingSession = {
    ...session,
    signals: {
      ...session.signals,
      async *subscribe(opts?: SubscribeOptions) {
        for await (const frame of session.signals.subscribe(opts)) {
          if ((frame?.payload as Frame | null | undefined)?.to !== await recipient) continue;
          yield frame;
        }
      },
    },
  };
  return serveSignalRequests(wrappedSession, { handle, requestTopic, replyTopic, signal, cacheMs });
}
