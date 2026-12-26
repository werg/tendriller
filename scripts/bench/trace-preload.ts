// Bench tracing for a CLI process (`node --import scripts/bench/trace-preload.ts ...`), inert
// unless TENDRIL_BENCH_TRACE names a file. It appends JSON lines to that file:
//
// - `process`: this process (pid, its step: the CLI's first argument), from its start
//   (performance.timeOrigin) to its exit.
// - `span`: a phase the product code marks through the global tracer the code calls
//   (`globalThis[Symbol.for('tendriller.trace')].span(name, run)`: tools/cli/lib/trace.ts, the
//   kit's and the SDK's inline helpers; each is a plain call of `run` when no tracer is installed).
//   Spans nest by async context (AsyncLocalStorage): `parent` is the span the code ran in.
// - `fetch`: each request made through globalThis.fetch: route, status, timing, bytes, the span it
//   ran in and the code that made it (stack frames); a `pullAfter` also records the domain and
//   cursor it asked for and what came back (array lengths, `more`), so the bench can tell polls
//   that waited from pulls that brought entries.
//
// Nothing here changes what the process does: the tracer runs `run` as is, and fetch answers with
// the response the original fetch gave (a pull's body is read from a clone).
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';

export interface PullShape {
  arrays: Record<string, number>;
  values: Record<string, boolean | number>;
}

export interface PullArgsInfo {
  domain: string;
  cursor: string;
  options?: string[];
  notice: boolean;
}

export type TraceRecord =
  | { type: 'process'; pid: number; step: string | null; script: string | null; start: number; ready: number }
  | { type: 'process-exit'; pid: number; step: string | null; end: number; code: number }
  | { type: 'span'; pid: number; id: string; parent: string | null; name: string; start: number; end: number; error?: string }
  | {
      type: 'fetch';
      pid: number;
      method: string;
      route: string | null;
      span: string | null;
      start: number;
      headersAt?: number;
      end: number;
      status?: number;
      sent: number | null;
      received?: number | null;
      frames: string[];
      pull?: PullArgsInfo | null;
      result?: PullShape | null;
      error?: string;
    };

const file = process.env.TENDRIL_BENCH_TRACE;
const KEY = Symbol.for('tendriller.trace');

/** A route as the bench host names it (scripts/harness/front-worker.ts benchRoute). */
export function traceRoute(url: URL): string {
  const page = /^[a-z2-7]{8,}\.pages\.localhost$/u.test(url.hostname);
  const path = url.pathname
    .replace(/\/[a-f0-9]{64}(?=\/|$)/gu, '/:hash')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gu, '/:uuid')
    .replace(/\/[a-z2-7]{12,40}(?=\/|$)/gu, '/:id')
    .replace(/\/\d+(?=\/|$)/gu, '/:n');
  return (page ? 'page ' : 'service ') + path;
}

/** The frames of `stack` that are the program's own (not node internals or this file), shortened. */
export function traceFrames(stack: string | undefined, max = 14): string[] {
  const frames: string[] = [];
  for (const line of String(stack ?? '').split('\n').slice(1)) {
    const m = /^\s*at (?:async )?(?:(.*?) \()?(.*?)(?::(\d+):\d+)?\)?$/u.exec(line);
    if (!m) continue;
    const [, fn = '', where = '', lineNo = ''] = m;
    if (where.startsWith('node:') || where.includes('trace-preload.') || where === 'native' || where === '<anonymous>') continue;
    const short = where
      .replace(/^file:\/\//u, '')
      .replace(/^.*\/node_modules\//u, '')
      .replace(/^.*\/(templates\/[^/]+\/)/u, '$1')
      .replace(/^.*\/(pages\/[^/]+\/)/u, '$1');
    frames.push(`${fn || '(anonymous)'} ${short}${lineNo ? ':' + lineNo : ''}`);
    if (frames.length >= max) break;
  }
  return frames;
}

/** What a pull's `result` held: each array's length (`arrays`), and its booleans and numbers (`values`, `more` among them). */
export function pullShape(body: unknown): PullShape | null {
  const result = (body as { result?: unknown } | null)?.result;
  if (!result || typeof result !== 'object') return null;
  const arrays: Record<string, number> = {};
  const values: Record<string, boolean | number> = {};
  for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
    if (Array.isArray(value)) arrays[key] = value.length;
    else if (typeof value === 'boolean' || typeof value === 'number') values[key] = value;
  }
  return { arrays, values };
}

/** The domain, cursor and option names of a GET pull's wire arguments (`a`: [logId, domain, cursor, options]). */
export function pullArgs(url: URL): PullArgsInfo | null {
  try {
    const args = JSON.parse(url.searchParams.get('a') ?? 'null') as unknown;
    if (!Array.isArray(args)) return null;
    const cursor = JSON.stringify(args[2] ?? null);
    return {
      domain: typeof args[1] === 'string' ? args[1] : JSON.stringify(args[1] ?? null).slice(0, 80),
      cursor: cursor.length > 120 ? cursor.slice(0, 120) + '…' : cursor,
      ...(args[3] && typeof args[3] === 'object' ? { options: Object.keys(args[3] as object).sort() } : {}),
      notice: url.searchParams.has('s'),
    };
  } catch {
    return null;
  }
}

const bodyBytes = (body: BodyInit | null | undefined): number | null =>
  typeof body === 'string'
    ? Buffer.byteLength(body)
    : body instanceof ArrayBuffer
      ? body.byteLength
      : ArrayBuffer.isView(body)
        ? body.byteLength
        : null;

const traceGlobal = globalThis as unknown as Record<symbol, unknown>;

if (file && !traceGlobal[KEY]) {
  const pid = process.pid;
  const step = process.argv[2] ?? null;
  const now = (): number => performance.timeOrigin + performance.now();
  const write = (record: Record<string, unknown>): void => {
    try {
      appendFileSync(file, JSON.stringify({ ...record, pid }) + '\n');
    } catch { /* a trace never fails the run */ }
  };
  const context = new AsyncLocalStorage<string>();
  let ids = 0;
  write({ type: 'process', step, script: process.argv[1]?.split('/').slice(-2).join('/') ?? null, start: performance.timeOrigin, ready: now() });
  process.on('exit', (code) => write({ type: 'process-exit', step, end: now(), code }));

  traceGlobal[KEY] = Object.freeze({
    span<T>(name: string, run: () => T): T {
      const parent = context.getStore() ?? null;
      const id = `${pid}.${++ids}`;
      const start = now();
      const done = (error?: unknown): void => {
        const err = error as { code?: unknown; message?: unknown } | undefined;
        write({
          type: 'span',
          id,
          parent,
          name: String(name),
          start,
          end: now(),
          ...(error ? { error: String(err?.code ?? err?.message ?? error).slice(0, 120) } : {}),
        });
      };
      let result: T;
      try {
        result = context.run(id, run);
      } catch (error) {
        done(error);
        throw error;
      }
      if (result && typeof (result as unknown as { then?: unknown }).then === 'function') {
        return (result as unknown as Promise<unknown>).then(
          (value) => { done(); return value; },
          (error: unknown) => { done(error); throw error; },
        ) as T;
      }
      done();
      return result;
    },
  });

  const original = globalThis.fetch;
  if (typeof original === 'function') {
    globalThis.fetch = async function tracedFetch(this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      // The bookkeeping never fails the request: anything it cannot read is left out
      let record: Record<string, unknown> | null = null;
      let pull = false;
      try {
        let url: URL | null = null;
        try {
          url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
        } catch { /* keep null */ }
        const method = String(init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        record = {
          type: 'fetch',
          method,
          route: url ? traceRoute(url) : null,
          span: context.getStore() ?? null,
          start: now(),
          frames: traceFrames(new Error().stack),
          sent: bodyBytes(init?.body),
        };
        pull = url?.pathname.endsWith('/pullAfter') ?? false;
        if (pull) record.pull = method === 'GET' && url ? pullArgs(url) : null;
      } catch {
        record = null;
      }
      if (record === null) return original.call(this, input, init);
      let response: Response;
      try {
        response = await original.call(this, input, init);
      } catch (error) {
        write({ ...record, end: now(), error: String((error as Error)?.name ?? error).slice(0, 80) });
        throw error;
      }
      try {
        const length = response.headers.get('content-length');
        Object.assign(record, { headersAt: now(), status: response.status, received: length === null ? null : Number(length) });
        if (pull && response.ok) {
          response.clone().text().then(
            (text) => {
              let shape: PullShape | null = null;
              try { shape = pullShape(JSON.parse(text)); } catch { /* not JSON */ }
              write({ ...record!, end: now(), received: record!.received ?? Buffer.byteLength(text), result: shape });
            },
            () => write({ ...record!, end: now() }),
          );
        } else {
          write({ ...record, end: record.headersAt });
        }
      } catch { /* a trace never fails the run */ }
      return response;
    };
  }
}
