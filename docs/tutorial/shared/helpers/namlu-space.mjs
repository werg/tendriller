/**
 * A Space on Namlu as a session a live view can follow (`createLiveView`, like a page's own log), and
 * the change stream behind it. How to reach Namlu and who asks comes from namlu.mjs (`SpaceAccess`):
 * nothing here knows of windows, tokens or storage.
 *
 * The first rows come first, then the stream, so nothing holds them up. Each answer names the position it was read at and
 * the tables it read, and the stream names the position of each change. So a session tells of a change
 * exactly when something it has shown may lack it.
 */

/** @typedef {import('./namlu-types.d.mts').NamluStatement} NamluStatement */
/** @template [T=Record<string, any>]
 *  @typedef {import('./namlu-types.d.mts').NamluRows<T>} NamluRows */
/** @typedef {import('./namlu-types.d.mts').NamluExtras} NamluExtras */
/** @typedef {import('./namlu-types.d.mts').NamluSpace} NamluSpace */
/** @typedef {import('./namlu-types.d.mts').NamluSpaceStatus} NamluSpaceStatus */
/** @typedef {import('./namlu-types.d.mts').NamluChange} NamluChange */
/** @typedef {import('./namlu-types.d.mts').NamluView} NamluView */
/** @typedef {import('./namlu-types.d.mts').NamluGranted} NamluGranted */
/** `tag` names the rows of a reading; without `rows` they are those of the tag that was sent. @typedef {{ command?: string, rows?: Record<string, any>[], rowCount?: number, tag?: string }} Result */
/** `at` is null only while the gateway can't listen to the Space. @typedef {{ results: Result[], tables: string[] | null, at: string | null }} QueryAnswer */
/**
 * What a Space needs of the page's connection.
 * @typedef {{
 *   granted(name: string): NamluGranted | null, connected(): boolean, refused(): NamluError | null,
 *   query(id: string, statements: readonly (NamluStatement & { tag?: string })[], readOnly: boolean): Promise<QueryAnswer>,
 *   stream(id: string, signal: AbortSignal, sure: boolean): Promise<Response>,
 *   online(): boolean, hidden(): boolean, app(name: string): string, closed(): void,
 *   join(request?: { choose?: boolean }): Promise<unknown>, leave(): Promise<void>, rules(name: string): Promise<import('./namlu-types.d.mts').NamluRules>,
 * }} SpaceAccess
 */
/** An answer as it was given, without its rows once they may no longer be handed out again. @typedef {{ asked: number, at: string | null, tables: string[] | null, json: string | null, rowCount: number }} Answer */
/** The last change heard of at a table, and when. @typedef {{ at: string, when: number }} Heard */
/** @typedef {{ start(): void, stop(): void, restart(): void, nudge(): void, readonly ready: boolean, readonly started: boolean, readonly heard: ReadonlyMap<string | symbol, Heard>, readonly sessions: Set<Session> }} Stream */
/** @typedef {{ check(): void, doubt(): void, again(): void, wrote(): void, status(): void }} Session */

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
  /**
   * @param {string} code @param {string} [message]
   * @param {{ status?: number, sqlstate?: string }} [details]
   */
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'NamluError';
    this.code = code;
    this.status = details.status;
    this.sqlstate = details.sqlstate;
  }
}

/** @param {string | null | undefined} text */
export function parseJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

/** @param {unknown} value */
function parameter(value) {
  if (value === undefined) return null;
  if (typeof value === 'bigint') return String(value);
  if (value && typeof value === 'object' && STATEMENT in value) throw new TypeError('A statement cannot be used as a value; pass it to transaction()');
  return value;
}

/**
 * A tagged template as one statement with `$1` parameters. Values are never part of the SQL text.
 * @param {TemplateStringsArray} strings @param {...unknown} values
 * @returns {NamluStatement}
 */
export function statement(strings, ...values) {
  if (!Array.isArray(strings) || !('raw' in strings)) throw new TypeError('Use it as a tagged template: sql`select ${value}`');
  let text = strings[0];
  for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
  return Object.freeze({ sql: text, params: values.map(parameter), [STATEMENT]: true });
}

/**
 * @template [T=Record<string, any>]
 * @param {{ rows?: T[], rowCount?: number } | undefined} result
 */
function rowsOf(result) {
  const rows = result?.rows ?? [];
  Object.defineProperty(rows, 'rowCount', { value: result?.rowCount ?? rows.length });
  return /** @type {NamluRows<T>} */ (rows);
}

/** Whether what was read at position `a` contains the change at `b`: `<run>.<number>`, comparable within one run of the gateway. @param {string} a @param {string} b */
function covers(a, b) {
  const [run, number] = a.split('.'), [otherRun, other] = b.split('.');
  return run === otherRun && Number(number) >= Number(other);
}

/** A short name for `text`, to tell one answer from another (cyrb53). @param {string} text */
function digestOf(text) {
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

/** Calls each listener; one that throws disturbs neither the others nor the session. @template T @param {Iterable<(value: T) => void>} listeners @param {T} value */
function tell(listeners, value) {
  for (const listener of [...listeners]) {
    try { listener(value); } catch (error) { setTimeout(() => { throw error; }); }
  }
}

/** One session for each of `names`, all on one connection. @param {readonly string[]} names @param {SpaceAccess} access */
export function createSpaces(names, access) {
  /** One change stream for each Space, by its id. @type {Map<string, Stream>} */
  const streams = new Map();
  /** @type {Set<Session>} */
  const sessions = new Set();
  /** What each session does to follow the right stream. @type {Map<Session, () => void>} */
  const follows = new Map();
  /** The order in which questions went out and changes were heard. */
  let clock = 0;

  /** @param {string} id @returns {Stream} */
  function openStream(id) {
    let generation = 0, ready = false, running = false, started = false;
    /** @type {AbortController | null} */
    let controller = null;
    /** @type {(() => void) | null} */
    let wake = null;
    /** @type {Set<Session>} */
    const following = new Set();
    /** @type {Map<string | symbol, Heard>} */
    const heard = new Map();

    /** @param {string} event @param {string} data */
    function onEvent(event, data) {
      if (event !== 'ready' && event !== 'changes') return;
      const { tables, at } = parseJson(data);
      clock += 1;
      if (event === 'ready') ready = true;
      // What changed before the stream was ready was not told, only up to where that was
      for (const table of event === 'ready' ? [ANY] : tables) heard.set(table, { at, when: clock });
      for (const session of [...following]) session.check();
    }

    /** The stream's `ready` says whether something was missed. What is shown is asked for again beside it, but not the first time, and after a failure only then. @param {number} current @param {number} failures */
    async function listen(current, failures) {
      heard.clear();
      // Access can end without a notice, so an earlier answer is not taken as good
      if (started) for (const session of [...following]) { if (failures) session.doubt(); else session.again(); }
      started = true;
      const stream = controller = new AbortController();
      let silence = setTimeout(() => stream.abort(), STREAM_SILENCE_MS);
      try {
        const response = await access.stream(id, stream.signal, failures > 0);
        const reader = /** @type {ReadableStream<Uint8Array>} */ (response.body).getReader();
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

    /** @param {number} current */
    async function loop(current) {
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
        await new Promise(/** @param {(value?: unknown) => void} resolve */ resolve => { const timer = setTimeout(resolve, delay); wake = () => { clearTimeout(timer); resolve(); }; });
        wake = null;
      }
    }

    const stream = {
      sessions: following, heard,
      get ready() { return ready; },
      get started() { return started; },
      start() {
        if (running || !following.size || access.hidden()) return;
        running = true;
        loop(++generation);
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

  /** The id of the Space that the person chose for `name`. @param {string} name */
  function idOf(name) {
    const id = access.granted(name)?.id;
    if (id) return id;
    if (access.connected()) throw new NamluError('not_connected', `This page was not allowed a Space for ${name}. Ask with join() from a click.`);
    throw new NamluError('disconnected', 'Not connected to Namlu. Ask with join() from a click.');
  }

  /** @param {string} name @returns {NamluSpace} */
  function open(name) {
    /** @type {Set<(change: NamluChange) => void>} */
    const changeListeners = new Set();
    /** @type {Set<(status: NamluSpaceStatus) => void>} */
    const statusListeners = new Set();
    /** The last answer to each statement asked in a view, until a change is told of that it lacks. @type {Map<string, Answer>} */
    const answers = new Map();
    /** The last rows of each, whatever has changed since: asked for again, they come only if they are others. @type {Map<string, { tag: string, json: string }>} */
    const kept = new Map();
    /** @type {Stream | null} */
    let stream = null;
    /** `caughtUp`: since the stream is up, a read has shown everything heard of. `owed`: a change was told of and nothing read since. */
    let closed = false, caughtUp = false, owed = false, asking = 0, writes = 0, told = 0, lastStatus = '';

    // --- status ---
    const member = () => access.granted(name) !== null;
    /** @returns {NamluSpaceStatus['extensions']['history']} */
    function history() {
      if (!member()) return 'awaiting-admission';
      if (!access.online()) return 'unknown';
      // Without anybody to tell of changes, each read is as new as it gets
      return caughtUp || !changeListeners.size ? 'current' : 'catching-up';
    }
    /** @returns {NamluSpaceStatus} */
    function status() {
      const error = member() ? null : access.refused();
      return { phase: closed ? 'closed' : 'ready', online: !closed && member() && access.online(), extensions: { history: history() }, ...(error ? { error: { code: error.code, message: error.message } } : {}) };
    }
    function emitStatus() {
      if (!stream?.ready) caughtUp = false;
      const now = status(), signature = JSON.stringify(now);
      if (signature === lastStatus) return;
      lastStatus = signature;
      tell(statusListeners, now);
    }

    // --- changes ---
    /** The tables at which something changed that this answer may lack: heard of since it was asked for, and later than the position it was read at. @param {Answer} answer */
    const lacking = ({ asked, at, tables }) => [...stream?.heard ?? []].flatMap(([table, change]) =>
      change.when > asked && !(at !== null && covers(at, change.at)) && (table === ANY || !tables || tables.includes(/** @type {string} */ (table))) ? [table] : []);

    /** Tells of a change; `tables` are those concerned, or it may be any. @param {(string | symbol)[]} tables */
    function changed(tables) {
      owed = true;
      told = Date.now();
      const names = tables.filter(table => typeof table === 'string');
      tell(changeListeners, { kind: 'materialized', ...(names.length && names.length === tables.length ? { changedTables: [...new Set(names)] } : {}) });
    }

    /** @type {Session} */
    const session = {
      check() {
        /** @type {(string | symbol)[]} */
        const tables = [];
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
    function follow() {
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
    function begin() { if (!asking && stream && !stream.started) stream.start(); }

    // --- reading ---
    /** @param {string} asked @param {Answer} answer */
    function remember(asked, answer) {
      if ((answers.get(asked)?.asked ?? 0) > answer.asked) return;
      answers.delete(asked);
      answers.set(asked, answer);
      const [oldest] = answers.keys();
      // The oldest become one, about which nothing is known but that it was given
      if (answers.size > MAX_ANSWERS) { answers.delete(oldest); answers.set('', { asked: 0, at: '.0', tables: null, json: null, rowCount: 0 }); }
    }

    /** What the statements answer, read at one position. @param {readonly NamluStatement[]} statements @returns {Promise<Answer[]>} */
    async function ask(statements) {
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
          const json = rows ? JSON.stringify(rows) : had[i]?.json ?? '[]';
          kept.delete(keys[i]);
          if (tag) kept.set(keys[i], { tag, json });
          if (kept.size > MAX_ANSWERS) kept.delete(kept.keys().next().value ?? '');
          // Without a position, a stream that is ready later makes it be asked again
          const answer = { asked, at: at ?? '.0', tables, json, rowCount: rowCount ?? rows?.length ?? 0 };
          // A write of this page's own while it was read: it may lack that before anybody tells
          remember(keys[i], before === writes ? answer : { ...answer, json: null });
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

    /** @returns {Promise<NamluView>} */
    async function readView() {
      /** @type {string[]} */
      const read = [];
      /** @type {{ statement: NamluStatement, resolve(rows: any): void, reject(error: unknown): void }[]} */
      let together = [];
      const flush = async () => {
        const batch = together;
        together = [];
        try {
          const found = await ask(batch.map(one => one.statement));
          for (const [i, { json, rowCount }] of found.entries()) {
            read.push(`${batch[i].statement.sql} ${JSON.stringify(batch[i].statement.params)} ${json}`);
            batch[i].resolve(rowsOf({ rows: JSON.parse(/** @type {string} */ (json)), rowCount }));
          }
        } catch (error) { for (const one of batch) one.reject(error); }
      };
      return {
        /** Of what this view has read. The same rows have the same digest, so nothing is drawn again for them. */
        revision: Object.defineProperty(/** @type {any} */ ({}), 'digest', { enumerable: true, get: () => digestOf(read.join('\n')) }),
        /**
         * @template [T=Record<string, any>]
         * @param {TemplateStringsArray} strings @param {...unknown} values
         * @returns {Promise<NamluRows<T>>}
         */
        sql(strings, ...values) {
          const built = statement(strings, ...values);
          return new Promise((resolve, reject) => {
            // What is asked in one go is read in one transaction
            if (!together.length) queueMicrotask(flush);
            together.push({ statement: built, resolve, reject });
          });
        },
        release() {},
      };
    }

    // --- writing, and what goes past the live view ---
    /** @param {readonly NamluStatement[]} statements */
    async function run(statements) {
      const id = idOf(name), wrote = () => { for (const one of sessions) one.wrote(); };
      wrote();
      try { return await access.query(id, statements, false); }
      finally { wrote(); }
    }
    /** @param {readonly NamluStatement[]} statements */
    const look = async statements => access.query(idOf(name), statements, true);
    const app = () => access.app(name);
    /** @type {NamluExtras} */
    const extras = {
      async set(collection, key, value) {
        await run([statement`insert into namlu.extras (app, collection, key, value)
          values (${app()}, ${collection}, ${key}, ${JSON.stringify(value ?? null)}::text::jsonb)
          on conflict (nml_owner, app, collection, key) do update set value = excluded.value`]);
      },
      /** Your own value; with `owner`, the one that person shared with you. */
      async get(collection, key, { owner } = {}) {
        const answer = await look([owner
          ? statement`select value from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = ${owner}`
          : statement`select value from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = namlu.owner_self()`]);
        return answer.results[0].rows?.[0]?.value;
      },
      /** Yours and those shared with you. */
      async list(collection) {
        const answer = await look([statement`select key, value, nml_owner as owner, nml_owner = namlu.owner_self() as mine
          from namlu.extras where app = ${app()} and collection = ${collection} order by key, nml_owner`]);
        return /** @type {any[]} */ (answer.results[0].rows);
      },
      async remove(collection, key) {
        await run([statement`delete from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = namlu.owner_self()`]);
      },
      /** Lets `person` (their id in this Space) read your entry, or with `edit` also change it. */
      async share(collection, key, person, { edit = false } = {}) {
        const answer = await run([statement`select namlu.grant_to(${person}::uuid, ${edit ? 'editor' : 'viewer'},
          jsonb_build_object('table', 'namlu.extras', 'pk', extra_id::text), ${JSON.stringify(edit ? { select: true, update: true } : { select: true })}::text::jsonb) as grant_id
          from namlu.extras where app = ${app()} and collection = ${collection} and key = ${key} and nml_owner = namlu.owner_self()`]);
        const grant = answer.results[0].rows?.[0]?.grant_id;
        if (!grant) throw new NamluError('not_found', 'You have no such entry to share.');
        return grant;
      },
    };

    sessions.add(session);
    lastStatus = JSON.stringify(status());
    follows.set(session, follow);
    return Object.freeze({
      get id() { return access.granted(name)?.id ?? null; },
      get name() { return access.granted(name)?.name ?? null; },
      get rights() { return access.granted(name)?.rights ?? null; },
      /**
       * One statement in its own transaction.
       * @template [T=Record<string, any>]
       * @param {TemplateStringsArray} strings @param {...unknown} values
       * @returns {Promise<NamluRows<T>>}
       */
      sql: async (strings, ...values) => rowsOf(/** @type {{ rows?: T[], rowCount?: number }} */ ((await run([statement(strings, ...values)])).results[0])),
      stmt: statement,
      /** @param {NamluStatement[]} statements */
      transaction: async statements => (await run(statements)).results.map(rowsOf),
      extras: Object.freeze(extras),
      rules: () => access.rules(name),
      isMember: member,
      /** @param {{ choose?: boolean }} [request] */
      join: async request => { await access.join(request); },
      leave: access.leave,
      readView,
      /** @param {(change: NamluChange) => void} listener */
      onChange(listener) {
        // Whoever starts to listen reads after that
        if (!changeListeners.size) { answers.clear(); owed = false; }
        changeListeners.add(listener);
        follow();
        emitStatus();
        return () => { changeListeners.delete(listener); follow(); emitStatus(); };
      },
      /** @param {(status: NamluSpaceStatus) => void} listener */
      onStatus(listener) { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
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
  const spaces = Object.fromEntries(names.map(name => [name, open(name)]));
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
