// A page stopped at a command: no write waits for ever behind it, and whoever may take that one
// command back can. A device that cannot finish a command decides nothing of it, so what follows it
// in its domain waits; Chronolog OS (`@chronolog/wasm-os/stopped`) says which command it is and who
// may take it back. This puts that on every session of a page: the log session itself, or the client
// of one another realm holds (a tab's Worker, an attached agent), which asks its owner
// (`stopExtensions`). While the page runs it costs a look at the status, and nothing is loaded.

/** @typedef {{ readonly principalHex: string, readonly name: string }} StopPerson */
/**
 * A command the page stopped at. `title` says what, who and when, `next` what happens now and who can
 * end it; `takeBack.confirm` is what to ask first. `factId`: null when it stopped at one of its programs.
 * @typedef {{
 *   readonly code: string, readonly codes: readonly string[], readonly kind: string, readonly details: string | null,
 *   readonly title: string, readonly next: string, readonly domain: string, readonly factId: string | null,
 *   readonly what: string | null, readonly topics: readonly string[],
 *   readonly author: (StopPerson & { readonly you: boolean }) | null, readonly atMs: number | null,
 *   readonly takeBack: { readonly allowed: boolean, readonly confirm: string, readonly by: readonly StopPerson[] },
 * }} StoppedCommand
 */
/** The same for an agent: names, never keys (`stopSummary`). @typedef {{ readonly factId: string | null, readonly what: string | null, readonly title: string, readonly next: string, readonly author: string | null, readonly at: string | null, readonly takeBack: { readonly allowed: boolean, readonly by: readonly string[] }, readonly details: string | null }} StopSummary */
/** `stopped`: where the page stands still now. `proposed`: the page's quorum decides, and this asked it. @typedef {{ readonly factId: string, readonly what: string | null, readonly stopped: readonly StoppedCommand[], readonly proposed?: { readonly proposalId: string, readonly applied: boolean } }} TakenBack */
/**
 * @typedef {object} PageStops
 * @property {() => Promise<readonly StoppedCommand[]>} list
 * @property {(factId: string, options?: { readonly confirmed?: boolean }) => Promise<TakenBack>} takeBack Cannot be undone: ask first (`takeBack.confirm`), then pass `confirmed: true`.
 * @property {(when: ((ms: number) => string) | null) => void} tellTime How the words here and in this session's errors say a time, e.g. `today at 5:41`; without it, exactly and with its zone.
 * @property {(listener: () => void) => () => void} onChange Read `list` again; returns the stop.
 */
/** @typedef {{ readonly domain: string, readonly reason: string, readonly factId?: string, readonly message?: string }} Interruption */
/** @typedef {{ readonly signal?: AbortSignal }} WaitOptions */
/** @typedef {{ readonly id?: string, inspect?(): Promise<unknown>, materialized(options?: WaitOptions): Promise<any> }} Operation */
/** @typedef {{ readonly operationId?: string, readonly domain?: string, readonly updates?: readonly { readonly topic: string }[] }} Submission */
/**
 * What this reads of a session, whichever kind it is.
 * @typedef {{
 *   readonly status?: { readonly interruptedFolds?: readonly Interruption[] },
 *   readonly session?: { readonly interruptedFolds?: ReadonlyMap<string, Omit<Interruption, 'domain'>>, domainOfTopic?(topic: string): string | undefined },
 *   readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> },
 *   readonly operations?: { get(id: string): Promise<Operation | null>, retry(id: string): Promise<Operation | null> },
 *   readonly stopped?: PageStops,
 *   readonly logId?: string, readonly publicKeyHex?: string,
 *   sync?(): Promise<void>,
 *   propose?(assertions: unknown): Promise<{ readonly proposalId: string, readonly applied: boolean }>,
 *   onChange?(listener: () => void): () => void,
 *   onStatus?(listener: () => void): () => void,
 *   submit?(submission: Submission): Promise<Operation>,
 *   write?(topic: string, command: string, input: unknown, options?: { readonly operationId?: string }): Promise<Operation>,
 *   simulate?(submission: Submission): Promise<unknown>,
 * }} StoppableSession
 */

/** Errors that say in their own words why a write ended here, or a command was not taken back. */
const STOP_CODE = /^(?:FOLD_STOPPED|OS_RUN_FAULT|OS_TAKE_BACK_[A-Z_]+)$/u;
/** @param {unknown} error @returns {error is Error & { code: string }} */
export const isStopError = error => error instanceof Error && STOP_CODE.test(String(/** @type {{ code?: unknown }} */ (error).code));

// A write that folds within this is answered by itself; only a slower one looks for a stop
const QUICK_MS = 250;

let /** @type {Promise<typeof import('@chronolog/wasm-os/stopped')> | null} */ words = null;
const loadWords = () => (words ??= import('@chronolog/wasm-os/stopped').catch(error => { words = null; throw error; }));
/** The same for a write, which without them (offline before they were ever needed) waits as it always did. */
const wordsIfHere = () => loadWords().catch(() => null);
/** The session as Chronolog OS types it. @param {unknown} session */
const osApp = session => /** @type {Parameters<typeof import('@chronolog/wasm-os/stopped').stoppedCommands>[0]} */ (session);

/** Whether this realm holds the log session itself. @param {StoppableSession} session */
const native = session => session.session?.interruptedFolds !== undefined;

/** Where a fault of this device holds the page, as `domain fact`. @param {StoppableSession} session @returns {string[]} */
function faults(session) {
  const held = session.session?.interruptedFolds;
  const folds = held ? Array.from(held, ([domain, stop]) => ({ domain, ...stop })) : session.status?.interruptedFolds;
  return Array.isArray(folds) ? folds.filter(stop => stop?.reason === 'host-fault').map(stop => `${stop.domain} ${stop.factId ?? ''}`) : [];
}

/** Take a command back on the session that holds the log; what a quorum decides becomes a proposal. @param {StoppableSession} app @param {string} factId @param {{ readonly confirmed?: boolean }} [options] @returns {Promise<TakenBack>} */
async function takeBackHere(app, factId, { confirmed = false } = {}) {
  const { stoppedCommands, takeBackCommand } = await loadWords();
  const what = stoppedCommands(osApp(app)).find(stop => stop.factId === factId)?.what ?? null;
  try {
    return await takeBackCommand(osApp(app), factId, { confirmed });
  } catch (error) {
    const { code, assertions } = /** @type {{ code?: string, assertions?: unknown }} */ (error ?? {});
    if (code !== 'AUTHORITY_QUORUM_REQUIRED' || !assertions || !app.propose) throw error;
    const proposed = await app.propose(assertions);
    await app.sync?.();
    return { factId, what, stopped: stoppedCommands(osApp(app)), proposed };
  }
}

/**
 * The owner's side for its attachments: `page.stopped` and `page.takeBack`, with this device's rights.
 * @param {object} session
 */
export function stopExtensions(session) {
  const app = /** @type {StoppableSession} */ (session);
  return {
    methods: {
      /** The stops, and the domain `topic` is in, which an attachment cannot tell. */
      'page.stopped': async (/** @type {unknown} */ topic) => ({
        stopped: /** @type {readonly StoppedCommand[]} */ (faults(app).length ? (await loadWords()).stoppedCommands(osApp(app)) : []),
        domain: typeof topic === 'string' ? app.session?.domainOfTopic?.(topic) ?? null : null,
      }),
      'page.takeBack': (/** @type {string} */ factId, /** @type {{ readonly confirmed?: boolean } | undefined} */ options) => takeBackHere(app, factId, options),
    },
    access: { 'page.stopped': /** @type {const} */ ('read'), 'page.takeBack': /** @type {const} */ ('write') },
  };
}

/** For a terminal or an agent: names instead of keys. @param {readonly StoppedCommand[]} stops @returns {Promise<StopSummary[]>} */
export async function summarizeStops(stops) {
  if (!stops.length) return [];
  const { stopSummary } = await loadWords();
  return stops.map(stop => stopSummary(/** @type {Parameters<typeof stopSummary>[0]} */ (stop)));
}

/**
 * `session` with `stopped`, whose writes end instead of waiting behind a stop: one that could only
 * wait is refused before it is sent, one already stored says it goes on once the page does, and a run
 * this device could not finish says nothing was recorded. A session that has it is returned as it is.
 * @template {object} S
 * @param {S} raw
 * @returns {S & { readonly stopped: PageStops }}
 */
export function withStops(raw) {
  const session = /** @type {StoppableSession} */ (raw);
  if (session.stopped) return /** @type {S & { readonly stopped: PageStops }} */ (raw);

  const ask = async (/** @type {string | null} */ topic) =>
    /** @type {{ stopped: readonly StoppedCommand[], domain: string | null }} */ (await session.extensions?.call('page.stopped', [topic]));
  let /** @type {((ms: number) => string) | null} */ clock = null;
  /** @type {PageStops} */
  const stopped = Object.freeze({
    list: async () => {
      if (!faults(session).length) return [];
      const stops = native(session) || !session.extensions ? (await loadWords()).stoppedCommands(osApp(session)) : (await ask(null)).stopped;
      if (clock === null) return stops;
      const { withTime } = await loadWords(), when = clock;
      return stops.map(stop => withTime(/** @type {Parameters<typeof withTime>[0]} */ (stop), when));
    },
    tellTime: when => { clock = when; },
    takeBack: (factId, options) => native(session) || !session.extensions
      ? takeBackHere(session, factId, options)
      : /** @type {Promise<TakenBack>} */ (session.extensions.call('page.takeBack', [factId, options ?? {}])),
    onChange: listener => {
      let at = '';
      // While it stands still every change counts: who may take the command back may be one
      const look = () => {
        const now = faults(session).join();
        if (now === at && !now) return;
        at = now;
        listener();
      };
      const offs = [session.onChange?.(look), session.onStatus?.(look)];
      return () => { for (const off of offs) off?.(); };
    },
  });

  /** The session as Chronolog OS reads it, for a write of `topic`. @param {string | undefined} topic @param {string | undefined} domain */
  const view = async (topic, domain) => {
    if (native(session)) return osApp(session);
    const at = domain ?? (topic === undefined || !session.extensions ? null : (await ask(topic).catch(() => null))?.domain) ?? undefined;
    return osApp({
      get status() { return session.status; },
      logId: session.logId, publicKeyHex: session.publicKeyHex, operations: session.operations,
      sync: () => session.sync?.(),
      onChange: (/** @type {() => void} */ listener) => session.onChange?.(listener),
      session: { domainOfTopic: () => at },
      stoppedCommands: stopped.list,
    });
  };

  /**
   * @template {Operation | null} O
   * @param {O} op @param {string} [topic] @param {string} [domain]
   * @returns {O}
   */
  const folding = (op, topic, domain) => {
    if (typeof op?.materialized !== 'function') return op;
    const materialized = async (/** @type {WaitOptions} */ options = {}) => {
      const waiting = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, waiting.signal]) : waiting.signal;
      // An aborted wait ends, whether or not the operation listens: nothing goes on looking for it
      const own = Promise.race([op.materialized({ ...options, signal }), new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })]);
      let /** @type {ReturnType<typeof setTimeout> | undefined} */ timer;
      try {
        const quick = await Promise.race([own.then(done => ({ done })), new Promise(resolve => { timer = setTimeout(resolve, QUICK_MS, null); })]);
        if (quick) return quick.done;
      } finally { clearTimeout(timer); }
      const [stops, app] = await Promise.all([wordsIfHere(), view(topic, domain)]);
      return !stops ? own : stops.whenFolded(app, /** @type {Parameters<typeof stops.whenFolded>[1]} */ ({
        id: op.id,
        inspect: () => op.inspect?.(),
        materialized: (/** @type {WaitOptions} */ { signal } = {}) => { signal?.addEventListener('abort', () => waiting.abort(), { once: true }); return own; },
      }), topic);
    };
    return new Proxy(op, { get(target, key) {
      if (key === 'materialized') return materialized;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  };

  /** @param {Submission} submission @param {() => Promise<Operation>} send */
  const send = async ({ operationId, domain, updates = [] }, send) => {
    const topic = updates[0]?.topic;
    if (operationId !== undefined && faults(session).length) {
      await (await wordsIfHere())?.assertGoesOn(await view(topic, domain), { operationId, updates });
    }
    let op;
    try { op = await send(); } catch (error) { throw await recorded(error, operationId); }
    return folding(op, topic, domain);
  };
  /** A fault of this device while it tried the write: nothing was sent. @param {unknown} error @param {string} [operationId] */
  const recorded = async (error, operationId) => {
    if (/** @type {{ code?: string }} */ (error ?? {}).code !== 'FOLD_INTERRUPTED') return error;
    const stops = await wordsIfHere();
    return stops ? stops.notRecorded(osApp(operationId === undefined ? {} : { operations: session.operations }), error, operationId ?? '') : error;
  };

  /** @type {StoppableSession} */
  const own = {
    stopped,
    ...(session.submit ? { submit: submission => send(submission, () => /** @type {NonNullable<StoppableSession['submit']>} */ (session.submit).call(session, submission)) } : {}),
    ...(session.write ? { write: (topic, command, input, options) => send({ operationId: options?.operationId, updates: [{ topic }] },
      () => /** @type {NonNullable<StoppableSession['write']>} */ (session.write).call(session, topic, command, input, options)) } : {}),
    ...(session.simulate ? { simulate: async submission => {
      try { return await session.simulate?.(submission); } catch (error) { throw await recorded(error); }
    } } : {}),
    ...(session.operations ? { operations: new Proxy(session.operations, { get(target, key) {
      if (key === 'get' || key === 'retry') return async (/** @type {string} */ id) => folding(await target[key](id));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) } : {}),
  };
  /** @type {Map<PropertyKey, readonly [method: Function, bound: Function]>} */
  const methods = new Map();
  return /** @type {S & { readonly stopped: PageStops }} */ (new Proxy(raw, {
    get(target, key) {
      if (Object.hasOwn(own, key)) return Reflect.get(own, key);
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      const held = methods.get(key);
      if (held?.[0] === value) return held[1];
      const bound = value.bind(target);
      methods.set(key, [value, bound]);
      return bound;
    },
    has: (target, key) => Object.hasOwn(own, key) || Reflect.has(target, key),
  }));
}
