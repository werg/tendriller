/**
 * A Space on Namlu as a session a live view can follow (`createLiveView`, like a page's own log), and
 * the change stream behind it. How to reach Namlu and who asks comes from namlu.mjs (`SpaceAccess`):
 * nothing here knows of windows, tokens or storage.
 *
 * The first rows come first, then the stream, so nothing holds them up. Each answer names the position it was read at and
 * the tables it read, and the stream names the position of each change. So a session tells of a change
 * exactly when something it has shown may lack it.
 */

import type {
  NamluStatement,
  NamluRows,
  NamluExtras,
  NamluExtra,
  NamluSpace,
  NamluSpaceStatus,
  NamluChange,
  NamluView,
  NamluGranted,
  NamluRules,
} from './namlu-types.d.mts';

/** `tag` names the rows of a reading; without `rows` they are those of the tag that was sent. */
export interface Result {
  command?: string;
  rows?: Record<string, unknown>[];
  rowCount?: number;
  tag?: string;
}

/** `at` is null only while the gateway can't listen to the Space. */
export interface QueryAnswer {
  results: Result[];
  tables: string[] | null;
  at: string | null;
}

/** What a Space needs of the page's connection. */
export interface SpaceAccess {
  granted(name: string): NamluGranted | null;
  connected(): boolean;
  refused(): NamluError | null;
  query(id: string, statements: readonly (NamluStatement & { tag?: string })[], readOnly: boolean): Promise<QueryAnswer>;
  stream(id: string, signal: AbortSignal, sure: boolean): Promise<Response>;
  online(): boolean;
  hidden(): boolean;
  app(name: string): string;
  closed(): void;
  join(request?: { choose?: boolean }): Promise<unknown>;
  leave(): Promise<void>;
  rules(name: string): Promise<NamluRules>;
}

/** An answer as it was given, without its rows once they may no longer be handed out again. */
interface Answer {
  asked: number;
  at: string | null;
  tables: string[] | null;
  json: string | null;
  rowCount: number;
}

/** The last change heard of at a table, and when. */
interface Heard {
  at: string;
  when: number;
}

interface Stream {
  start(): void;
  stop(): void;
  restart(): void;
  nudge(): void;
  readonly ready: boolean;
  readonly started: boolean;
  readonly heard: ReadonlyMap<string | symbol, Heard>;
  readonly sessions: Set<Session>;
}

interface Session {
  check(): void;
  doubt(): void;
  again(): void;
  wrote(): void;
  status(): void;
}

/** The gateway pings every 20 seconds; a stream this quiet is dead. */
const STREAM_SILENCE_MS = 50_000;
/** So long after a change was told of, a statement it does not touch is answered from what is held. */
const HELD_MS = 1_000;
/** The most answers a session remembers one by one. */
const MAX_ANSWERS = 256;
const STATEMENT = Symbol('namlu.statement');
/** Every table. */
const ANY = Symbol('namlu.any');
/** Codes after which the stream is not tried again until the connection changes. */
const REFUSED = ['disconnected', 'not_a_member', 'not_found', 'not_connected'];

export class NamluError extends Error {
  code: string;
  status?: number;
  sqlstate?: string;

  constructor(code: string, message?: string, details: { status?: number; sqlstate?: string } = {}) {
    super(message || code);
    this.name = 'NamluError';
    this.code = code;
    this.status = details.status;
    this.sqlstate = details.sqlstate;
  }
}

export function parseJson(text: string | null | undefined): unknown {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function parameter(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return String(value);
  if (value && typeof value === 'object' && STATEMENT in value) throw new TypeError('A statement cannot be used as a value; pass it to transaction()');
  return value;
}

/**
 * A tagged template as one statement with `$1` parameters. Values are never part of the SQL text.
 */
export function statement(strings: TemplateStringsArray, ...values: unknown[]): NamluStatement {
  if (!Array.isArray(strings) || !('raw' in strings)) throw new TypeError('Use it as a tagged template: sql`select ${value}`');
  let text = strings[0];
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
  return Object.freeze({ sql: text, params: values.map(parameter), [STATEMENT]: true });
}

function rowsOf<T = Record<string, unknown>>(result: { rows?: T[]; rowCount?: number } | undefined): NamluRows<T> {
  const rows = result?.rows ?? [];
  Object.defineProperty(rows, 'rowCount', { value: result?.rowCount ?? rows.length });
  return rows as NamluRows<T>;
}

/** Whether what was read at position `a` contains the change at `b`: `<run>.<number>`, comparable within one run of the gateway. */
function covers(a: string, b: string): boolean {
  const [run, number] = a.split('.'), [otherRun, other] = b.split('.');
  return run === otherRun && Number(number) >= Number(other);
}

/** A short name for `text`, to tell one answer from another (cyrb53). */
function digestOf(text: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** Calls each listener; one that throws disturbs neither the others nor the session. */
function tell<T>(listeners: Iterable<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try { listener(value); } catch (error) { setTimeout(() => { throw error; }); }
  }
}

/** One session for each of `names`, all on one connection. */
export function createSpaces(names: readonly string[], access: SpaceAccess) {
  /** One change stream for each Space, by its id. */
  const streams = new Map<string, Stream>();
  const sessions = new Set<Session>();
  /** What each session does to follow the right stream. */
  const follows = new Map<Session, () => void>();
  /** The order in which questions went out and changes were heard. */
  let clock = 0;

  function openStream(id: string): Stream {
    let generation = 0, ready = false, running = false, started = false;
    let controller: AbortController | null = null;
    let wake: (() => void) | null = null;
    const following = new Set<Session>();
    const heard = new Map<string | symbol, Heard>();

    function onEvent(event: string, data: string): void {
      if (event !== 'ready' && event !== 'changes') return;
      const { tables, at } = parseJson(data) as { tables: string[]; at: string };
      clock += 1;
      if (event === 'ready') ready = true;
      // What changed before the stream was ready was not told, only up to where that was
      for (const table of event === 'ready' ? [ANY] : tables) heard.set(table, { at, when: clock });
      for (const session of [...following]) session.check();
    }

    /** The stream's `ready` says whether something was missed. What is shown is asked for again beside it, but not the first time, and after a failure only then. */
    async function listen(current: number, failures: number): Promise<void> {
      heard.clear();
      // Access can end without a notice, so an earlier answer is not taken as good
      if (started) for (const session of [...following]) { if (failures) session.doubt(); else session.again(); }
      started = true;
      const stream = controller = new AbortController();
      let silence = setTimeout(() => stream.abort(), STREAM_SILENCE_MS);
      try {
        const response = await access.stream(id, stream.signal, failures > 0);
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let buffered = '';
        while (current === generation) {
          const { done, value } = await reader.read();
          if (done) return;
          clearTimeout(silence);
          silence = setTimeout(() => stream.abort(), STREAM_SILENCE_MS);
          buffered += decoder.decode(value, { stream: true });
          const blocks = buffered.split(/\r?\n\r?\n/u);
          buffered = blocks.pop() ?? '';
          for (const block of blocks) {
            let event = 'message', data = '';
            for (const line of block.split(/\r?\n/u)) {
              if (line.startsWith('event:')) event = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (current === generation) onEvent(event, data);
          }
        }
      } finally { clearTimeout(silence); }
    }

    async function loop(current: number): Promise<void> {
      let failures = 0;
      while (current === generation) {
        const since = Date.now();
        try { await listen(current, failures); }
        catch (error) {
          if (current !== generation) return;
          if (error instanceof NamluError && REFUSED.includes(error.code)) {
            running = ready = false;
            // Asking again says why
            for (const session of [...following]) { session.again(); session.status(); }
            return;
          }
        }
        if (current !== generation) return;
        // A healthy stream that ended (its token expired) comes straight back; failures back off
        failures = ready && Date.now() - since > 5_000 ? 0 : failures + 1;
        ready = false;
        for (const session of [...following]) session.status();
        const delay = (failures ? Math.min(30_000, 500 * 2 ** failures) : 400) * (0.5 + Math.random() / 2);
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); wake = () => { clearTimeout(timer); resolve(); }; });
        wake = null;
      }
    }

    const stream: Stream = {
      sessions: following, heard,
      get ready() { return ready; },
      get started() { return started; },
      start() {
        if (running || !following.size || access.hidden()) return;
        running = true;
        void loop(++generation);
      },
      stop() {
        generation += 1;
        running = ready = false;
        controller?.abort();
        wake?.();
        for (const session of [...following]) session.status();
      },
      restart() { stream.stop(); stream.start(); },
      /** Try again now, if it is waiting out a failure. */
      nudge() { if (!running) stream.start(); else wake?.(); },
    };
    return stream;
  }

  /** The id of the Space that the person chose for `name`. */
  function idOf(name: string): string {
    const id = access.granted(name)?.id;
    if (id) return id;
    if (access.connected()) throw new NamluError('not_connected', `This page was not allowed a Space for ${name}. Ask with join() from a click.`);
    throw new NamluError('disconnected', 'Not connected to Namlu. Ask with join() from a click.');
  }

  function open(name: string): NamluSpace {
    const changeListeners = new Set<(change: NamluChange) => void>();
    const statusListeners = new Set<(status: NamluSpaceStatus) => void>();
    /** The last answer to each statement asked in a view, until a change is told of that it lacks. */
    const answers = new Map<string, Answer>();
    /** The last rows of each, whatever has changed since: asked for again, they come only if they are others. */
    const kept = new Map<string, { tag: string; json: string }>();
    let stream: Stream | null = null;
    /** `caughtUp`: since the stream is up, a read has shown everything heard of. `owed`: a change was told of and nothing read since. */
    let closed = false, caughtUp = false, owed = false, asking = 0, writes = 0, told = 0, lastStatus = '';

    // --- status ---
    const member = () => access.granted(name) !== null;
    function history(): NamluSpaceStatus['extensions']['history'] {
      if (!member()) return 'awaiting-admission';
      if (!access.online()) return 'unknown';
      // Without anybody to tell of changes, each read is as new as it gets
      return caughtUp || !changeListeners.size ? 'current' : 'catching-up';
    }
    function status(): NamluSpaceStatus {
      const error = member() ? null : access.refused();
      return { phase: closed ? 'closed' : 'ready', online: !closed && member() && access.online(), extensions: { history: history() }, ...(error ? { error: { code: error.code, message: error.message } } : {}) };
    }
    function emitStatus(): void {
      if (!stream?.ready) caughtUp = false;
      const now = status(), signature = JSON.stringify(now);
      if (signature === lastStatus) return;
      lastStatus = signature;
      tell(statusListeners, now);
    }

    // --- changes ---
    /** The tables at which something changed that this answer may lack: heard of since it was asked for, and later than the position it was read at. */
    const lacking = ({ asked, at, tables }: Answer): (string | symbol)[] => [...stream?.heard ?? []].flatMap(([table, change]) =>
      change.when > asked && !(at !== null && covers(at, change.at)) && (table === ANY || !tables || tables.includes(table as string)) ? [table] : []);

    /** Tells of a change; `tables` are those concerned, or it may be any. */
    function changed(tables: (string | symbol)[]): void {
      owed = true;
      told = Date.now();
      const names = tables.filter((table): table is string => typeof table === 'string');
      tell(changeListeners, { kind: 'materialized', ...(names.length && names.length === tables.length ? { changedTables: [...new Set(names)] } : {}) });
    }

    const session: Session = {
      check() {
        const tables: (string | symbol)[] = [];
        // An answer that lacks something is forgotten: whoever still shows it asks again
        for (const [asked, answer] of answers) { const found = lacking(answer); if (found.length) { answers.delete(asked); tables.push(...found); } }
        if (tables.length) changed(tables);
        if (stream?.ready && !asking && !owed && ![...answers.values()].some(answer => answer.at === null)) caughtUp = true;
        emitStatus();
      },
      doubt() { for (const answer of answers.values()) { answer.at = null; answer.json = null; } },
      again() {
        if (!answers.size) return;
        answers.clear();
        changed([ANY]);
      },
      wrote() {
        writes += 1;
        for (const answer of answers.values()) answer.json = null;
      },
      status: emitStatus,
    };

    /** Follows the Space's stream as long as somebody wants to hear of changes. */
    function follow(): void {
      // Without a Space yet, `connectionChanged` comes back here
      const id = changeListeners.size && !closed ? access.granted(name)?.id ?? null : null;
      const wanted = id === null ? null : streams.get(id) ?? openStream(id);
      if (wanted === stream) return;
      if (stream) {
        const left = stream;
        left.sessions.delete(session);
        if (!left.sessions.size) { left.stop(); for (const [of, one] of streams) if (one === left) streams.delete(of); }
      }
      stream = wanted;
      // Asking again says that the connection is gone
      if (!wanted || id === null) { kept.clear(); if (changeListeners.size && !closed) session.again(); return; }
      streams.set(id, wanted);
      wanted.sessions.add(session);
      if (wanted.started) wanted.start(); else setTimeout(begin);
    }

    /** The first time, the stream waits until nothing is being asked: opened beside a question, it slows that down. */
    function begin(): void { if (!asking && stream && !stream.started) stream.start(); }

    // --- reading ---
    function remember(asked: string, answer: Answer): void {
      if ((answers.get(asked)?.asked ?? 0) > answer.asked) return;
      answers.delete(asked);
      answers.set(asked, answer);
      const [oldest] = answers.keys();
      // The oldest become one, about which nothing is known but that it was given
      if (answers.size > MAX_ANSWERS) {
        if (oldest !== undefined) answers.delete(oldest);
        answers.set('', { asked: 0, at: '.0', tables: null, json: null, rowCount: 0 });
      }
    }

    /** What the statements answer, read at one position. */
    async function ask(statements: readonly NamluStatement[]): Promise<Answer[]> {
      const keys = statements.map(({ sql, params }) => JSON.stringify([sql, params]));
      if (stream?.ready && Date.now() - told < HELD_MS) {
        const held = keys.flatMap(one => { const answer = answers.get(one); return answer && answer.json !== null ? [answer] : []; });
        if (held.length === keys.length) { owed = false; setTimeout(session.check); return held; }
      }
      const asked = clock += 1, before = writes, had = keys.map(one => kept.get(one));
      asking += 1;
      owed = false;
      try {
        const { results, tables, at } = await access.query(idOf(name), statements.map((one, i) => ({ ...one, tag: had[i]?.tag })), true);
        return results.map(({ rows, rowCount, tag }, i) => {
          const key = keys[i] ?? '';
          const json = rows ? JSON.stringify(rows) : had[i]?.json ?? '[]';
          kept.delete(key);
          if (tag) kept.set(key, { tag, json });
          if (kept.size > MAX_ANSWERS) kept.delete(kept.keys().next().value ?? '');
          // Without a position, a stream that is ready later makes it be asked again
          const answer: Answer = { asked, at: at ?? '.0', tables, json, rowCount: rowCount ?? rows?.length ?? 0 };
          // A write of this page's own while it was read: it may lack that before anybody tells
          remember(key, before === writes ? answer : { ...answer, json: null });
          return answer;
        });
      } catch (error) {
        for (const one of keys) remember(one, { asked, at: null, tables: null, json: null, rowCount: 0 });
        throw error;
      } finally {
        asking -= 1;
        // Once whoever asked has drawn the answer: what came meanwhile, and whether it is all
        setTimeout(() => { begin(); session.check(); });
      }
    }

    async function readView(): Promise<NamluView> {
      const read: string[] = [];
      let together: { statement: NamluStatement; resolve(rows: unknown): void; reject(error: unknown): void }[] = [];
      const flush = async () => {
        const batch = together;
        together = [];
        try {
          const found = await ask(batch.map(one => one.statement));
          for (const [i, { json, rowCount }] of found.entries()) {
            const item = batch[i];
            if (!item) continue;
            read.push(`${item.statement.sql} ${JSON.stringify(item.statement.params)} ${json}`);
            item.resolve(rowsOf({ rows: JSON.parse(json as string) as Record<string, unknown>[], rowCount }));
          }
        } catch (error) { for (const one of batch) one.reject(error); }
      };
      return {
        /** Of what this view has read. The same rows have the same digest, so nothing is drawn again for them. */
        revision: Object.defineProperty({} as { readonly digest: string }, 'digest', { enumerable: true, get: () => digestOf(read.join('\n')) }),
        sql<T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<NamluRows<T>> {
          const built = statement(strings, ...values);
          return new Promise<NamluRows<T>>((resolve, reject) => {
            // What is asked in one go is read in one transaction
            if (!together.length) queueMicrotask(flush);
            together.push({ statement: built, resolve: resolve as (rows: unknown) => void, reject });
          });
        },
        release() {},
      };
    }

    // --- writing, and what goes past the live view ---
    async function run(statements: readonly NamluStatement[]): Promise<QueryAnswer> {
      const id = idOf(name), wrote = () => { for (const one of sessions) one.wrote(); };
      wrote();
      try { return await access.query(id, statements, false); }
      finally { wrote(); }
    }
    const look = async (statements: readonly NamluStatement[]) => access.query(idOf(name), statements, true);
    const app = () => access.app(name);
    const extras: NamluExtras = {
      async set(collection, key, value) {
        await run([statement`insert into namlu.extras (app, collection, key, value)
          values (${app()}, ${collection}, ${key}, ${JSON.stringify(value ?? null)}::text::jsonb)
          on conflict (nml_owner, app, collection, key) do update set value = excluded.value`]);
      },
      /** Your own value; with `owner`, the one that person shared with you. */
      async get<T = unknown>(collection: string, key: string, { owner }: { owner?: string } = {}): Promise<T | undefined> {
        const answer = await look([owner
          ? statement`select value from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = ${owner}`
          : statement`select value from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = namlu.owner_self()`]);
        return answer.results[0]?.rows?.[0]?.value as T | undefined;
      },
      /** Yours and those shared with you. */
      async list<T = unknown>(collection: string): Promise<NamluExtra<T>[]> {
        const answer = await look([statement`select key, value, nml_owner as owner, nml_owner = namlu.owner_self() as mine
          from namlu.extras where app = ${app()} and collection = ${collection} order by key, nml_owner`]);
        return (answer.results[0]?.rows ?? []) as unknown as NamluExtra<T>[];
      },
      async remove(collection, key) {
        await run([statement`delete from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = namlu.owner_self()`]);
      },
      /** Lets `person` (their id in this Space) read your entry, or with `edit` also change it. */
      async share(collection, key, person, { edit = false } = {}) {
        const answer = await run([statement`select namlu.grant_to(${person}::uuid, ${edit ? 'editor' : 'viewer'},
          jsonb_build_object('table', 'namlu.extras', 'pk', extra_id::text), ${JSON.stringify(edit ? { select: true, update: true } : { select: true })}::text::jsonb) as grant_id
          from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = namlu.owner_self()`]);
        const grant = answer.results[0]?.rows?.[0]?.grant_id;
        if (!grant) throw new NamluError('not_found', 'You have no such entry to share.');
        return grant as string;
      },
    };

    sessions.add(session);
    lastStatus = JSON.stringify(status());
    follows.set(session, follow);
    return Object.freeze({
      get id() { return access.granted(name)?.id ?? null; },
      get name() { return access.granted(name)?.name ?? null; },
      get rights() { return access.granted(name)?.rights ?? null; },
      /** One statement in its own transaction. */
      sql: async <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<NamluRows<T>> =>
        rowsOf((await run([statement(strings, ...values)])).results[0] as { rows?: T[]; rowCount?: number } | undefined),
      stmt: statement,
      transaction: async (statements: readonly NamluStatement[]) => (await run(statements)).results.map(rowsOf),
      extras: Object.freeze(extras),
      rules: () => access.rules(name),
      isMember: member,
      join: async (request?: { choose?: boolean }) => { await access.join(request); },
      leave: access.leave,
      readView,
      onChange(listener: (change: NamluChange) => void) {
        // Whoever starts to listen reads after that
        if (!changeListeners.size) { answers.clear(); owed = false; }
        changeListeners.add(listener);
        follow();
        emitStatus();
        return () => { changeListeners.delete(listener); follow(); emitStatus(); };
      },
      onStatus(listener: (status: NamluSpaceStatus) => void) { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
      get status() { return status(); },
      close() {
        if (closed) return;
        closed = true;
        follow();
        emitStatus();
        for (const listeners of [changeListeners, statusListeners]) listeners.clear();
        sessions.delete(session);
        follows.delete(session);
        if (!sessions.size) access.closed();
      },
    });
  }
  const spaces = Object.fromEntries(names.map(name => [name, open(name)])) as Record<string, NamluSpace>;
  return {
    spaces,
    /** The connection, or the Spaces it allows, changed. */
    connectionChanged() {
      const before = new Set(streams.values());
      for (const follow of follows.values()) follow();
      for (const stream of streams.values()) if (before.has(stream)) stream.restart();
      for (const session of sessions) session.status();
    },
    statusChanged() { for (const session of sessions) session.status(); },
    nudge() { for (const stream of streams.values()) stream.nudge(); },
    restart() { for (const stream of streams.values()) stream.restart(); },
    /** A hidden tab holds no stream; on return it asks again. */
    visibilityChanged() { for (const stream of streams.values()) { if (access.hidden()) stream.stop(); else stream.start(); } },
    close() { for (const space of Object.values(spaces)) space.close(); },
  };
}
