// A page stopped at a command: no write waits for ever behind it, and whoever may take that one
// command back can. A device that cannot finish a command decides nothing of it, so what follows it
// in its domain waits; Chronolog OS (`@chronolog/wasm-os/stopped`) says which command it is and who
// may take it back. This puts that on every session of a page: the log session itself, or the client
// of one another realm holds (a tab's Worker, an attached agent), which asks its owner
// (`stopExtensions`). While the page runs it costs a look at the status, and nothing is loaded.

export interface StopPerson {
  readonly principalHex: string;
  readonly name: string;
}

/**
 * A command the page stopped at. `title` says what, who and when, `next` what happens now and who can
 * end it; `takeBack.confirm` is what to ask first. `factId`: null when it stopped at one of its programs.
 */
export interface StoppedCommand {
  readonly code: string;
  readonly codes: readonly string[];
  readonly kind: string;
  readonly details: string | null;
  readonly title: string;
  readonly next: string;
  readonly domain: string;
  readonly factId: string | null;
  readonly what: string | null;
  readonly topics: readonly string[];
  readonly author: (StopPerson & { readonly you: boolean }) | null;
  readonly atMs: number | null;
  readonly takeBack: { readonly allowed: boolean; readonly confirm: string; readonly by: readonly StopPerson[] };
}

/** The same for an agent: names, never keys (`stopSummary`). */
export interface StopSummary {
  readonly factId: string | null;
  readonly what: string | null;
  readonly title: string;
  readonly next: string;
  readonly author: string | null;
  readonly at: string | null;
  readonly takeBack: { readonly allowed: boolean; readonly by: readonly string[] };
  readonly details: string | null;
}

/** `stopped`: where the page stands still now. `proposed`: the page's quorum decides, and this asked it. */
export interface TakenBack {
  readonly factId: string;
  readonly what: string | null;
  readonly stopped: readonly StoppedCommand[];
  readonly proposed?: { readonly proposalId: string; readonly applied: boolean };
}

export interface PageStops {
  list(): Promise<readonly StoppedCommand[]>;
  /** Cannot be undone: ask first (`takeBack.confirm`), then pass `confirmed: true`. */
  takeBack(factId: string, options?: { readonly confirmed?: boolean }): Promise<TakenBack>;
  /** How the words here and in this session's errors say a time, e.g. `today at 5:41`; without it, exactly and with its zone. */
  tellTime(when: ((ms: number) => string) | null): void;
  /** Read `list` again; returns the stop. */
  onChange(listener: () => void): () => void;
}

export interface Interruption {
  readonly domain: string;
  readonly reason: string;
  readonly factId?: string;
  readonly message?: string;
}

export interface WaitOptions {
  readonly signal?: AbortSignal;
}

export interface StoppableOperation {
  readonly id?: string;
  inspect?(): Promise<unknown>;
  materialized(options?: WaitOptions): Promise<unknown>;
}

export interface StoppableSubmission {
  readonly operationId?: string;
  readonly domain?: string;
  readonly updates?: readonly { readonly topic: string }[];
}

/** What this reads of a session, whichever kind it is. */
export interface StoppableSession {
  readonly status?: { readonly interruptedFolds?: readonly Interruption[] };
  readonly session?: {
    readonly interruptedFolds?: ReadonlyMap<string, Omit<Interruption, 'domain'>>;
    domainOfTopic?(topic: string): string | undefined;
  };
  readonly extensions?: { call(name: string, args?: readonly unknown[]): Promise<unknown> };
  readonly operations?: {
    get(id: string): Promise<StoppableOperation | null>;
    retry(id: string): Promise<StoppableOperation | null>;
  };
  readonly stopped?: PageStops;
  readonly logId?: string;
  readonly publicKeyHex?: string;
  sync?(): Promise<void>;
  propose?(assertions: unknown): Promise<{ readonly proposalId: string; readonly applied: boolean }>;
  onChange?(listener: () => void): () => void;
  onStatus?(listener: () => void): () => void;
  submit?(submission: StoppableSubmission): Promise<StoppableOperation>;
  write?(topic: string, command: string, input: unknown, options?: { readonly operationId?: string }): Promise<StoppableOperation>;
  simulate?(submission: StoppableSubmission): Promise<unknown>;
}

type StoppedModule = typeof import('@chronolog/wasm-os/stopped');
type OsAppParam = Parameters<StoppedModule['stoppedCommands']>[0];

/** Errors that say in their own words why a write ended here, or a command was not taken back. */
const STOP_CODE = /^(?:FOLD_STOPPED|OS_RUN_FAULT|OS_TAKE_BACK_[A-Z_]+)$/u;
export const isStopError = (error: unknown): error is Error & { code: string } =>
  error instanceof Error && STOP_CODE.test(String((error as { code?: unknown }).code));

// A write that folds within this is answered by itself; only a slower one looks for a stop
const QUICK_MS = 250;

let words: Promise<StoppedModule> | null = null;
const loadWords = (): Promise<StoppedModule> =>
  (words ??= import('@chronolog/wasm-os/stopped').catch(error => { words = null; throw error; }));
/** The same for a write, which without them (offline before they were ever needed) waits as it always did. */
const wordsIfHere = (): Promise<StoppedModule | null> => loadWords().catch(() => null);
/** The session as Chronolog OS types it. */
const osApp = (session: unknown): OsAppParam => session as OsAppParam;

/** Whether this realm holds the log session itself. */
const isNative = (session: StoppableSession): boolean => session.session?.interruptedFolds !== undefined;

/** Where a fault of this device holds the page, as `domain fact`. */
function faults(session: StoppableSession): string[] {
  const held = session.session?.interruptedFolds;
  const folds = held ? Array.from(held, ([domain, stop]) => ({ domain, ...stop })) : session.status?.interruptedFolds;
  return Array.isArray(folds) ? folds.filter(stop => stop?.reason === 'host-fault').map(stop => `${stop.domain} ${stop.factId ?? ''}`) : [];
}

/** Take a command back on the session that holds the log; what a quorum decides becomes a proposal. */
async function takeBackHere(app: StoppableSession, factId: string, { confirmed = false }: { readonly confirmed?: boolean } = {}): Promise<TakenBack> {
  const { stoppedCommands, takeBackCommand } = await loadWords();
  const what = stoppedCommands(osApp(app)).find(stop => stop.factId === factId)?.what ?? null;
  try {
    return await takeBackCommand(osApp(app), factId, { confirmed });
  } catch (error) {
    const { code, assertions } = (error ?? {}) as { code?: string; assertions?: unknown };
    if (code !== 'AUTHORITY_QUORUM_REQUIRED' || !assertions || !app.propose) throw error;
    const proposed = await app.propose(assertions);
    await app.sync?.();
    return { factId, what, stopped: stoppedCommands(osApp(app)), proposed };
  }
}

/** The owner's side for its attachments: `page.stopped` and `page.takeBack`, with this device's rights. */
export function stopExtensions(session: object) {
  const app = session as StoppableSession;
  return {
    methods: {
      /** The stops, and the domain `topic` is in, which an attachment cannot tell. */
      'page.stopped': async (topic: unknown) => ({
        stopped: (faults(app).length ? (await loadWords()).stoppedCommands(osApp(app)) : []) as readonly StoppedCommand[],
        domain: typeof topic === 'string' ? app.session?.domainOfTopic?.(topic) ?? null : null,
      }),
      'page.takeBack': (factId: string, options?: { readonly confirmed?: boolean }) => takeBackHere(app, factId, options),
    },
    access: { 'page.stopped': 'read' as const, 'page.takeBack': 'write' as const },
  };
}

/** For a terminal or an agent: names instead of keys. */
export async function summarizeStops(stops: readonly StoppedCommand[]): Promise<StopSummary[]> {
  if (!stops.length) return [];
  const { stopSummary } = await loadWords();
  return stops.map(stop => stopSummary(stop as Parameters<typeof stopSummary>[0]));
}

/**
 * `session` with `stopped`, whose writes end instead of waiting behind a stop: one that could only
 * wait is refused before it is sent, one already stored says it goes on once the page does, and a run
 * this device could not finish says nothing was recorded. A session that has it is returned as it is.
 */
export function withStops<S extends object>(raw: S): S & { readonly stopped: PageStops } {
  const session = raw as StoppableSession;
  if (session.stopped) return raw as S & { readonly stopped: PageStops };

  const ask = async (topic: string | null) =>
    (await session.extensions?.call('page.stopped', [topic])) as { stopped: readonly StoppedCommand[]; domain: string | null };
  let clock: ((ms: number) => string) | null = null;
  const stoppedImpl: PageStops = {
    list: async () => {
      if (!faults(session).length) return [];
      const stops = isNative(session) || !session.extensions ? (await loadWords()).stoppedCommands(osApp(session)) : (await ask(null)).stopped;
      if (clock === null) return stops;
      const { withTime } = await loadWords();
      const when = clock;
      return stops.map(stop => withTime(stop as Parameters<typeof withTime>[0], when));
    },
    tellTime: when => { clock = when; },
    takeBack: (factId, options) => isNative(session) || !session.extensions
      ? takeBackHere(session, factId, options)
      : (session.extensions.call('page.takeBack', [factId, options ?? {}]) as Promise<TakenBack>),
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
  };
  const stopped: PageStops = Object.freeze(stoppedImpl);

  /** The session as Chronolog OS reads it, for a write of `topic`. */
  const view = async (topic: string | undefined, domain: string | undefined): Promise<OsAppParam> => {
    if (isNative(session)) return osApp(session);
    const at = domain ?? (topic === undefined || !session.extensions ? null : (await ask(topic).catch(() => null))?.domain) ?? undefined;
    return osApp({
      get status() { return session.status; },
      logId: session.logId,
      publicKeyHex: session.publicKeyHex,
      operations: session.operations,
      sync: () => session.sync?.(),
      onChange: (listener: () => void) => session.onChange?.(listener),
      session: { domainOfTopic: () => at },
      stoppedCommands: stopped.list,
    });
  };

  const folding = <O extends StoppableOperation | null>(op: O, topic?: string, domain?: string): O => {
    if (typeof op?.materialized !== 'function') return op;
    const materialized = async (options: WaitOptions = {}): Promise<unknown> => {
      const waiting = new AbortController();
      const signal = options.signal ? AbortSignal.any([options.signal, waiting.signal]) : waiting.signal;
      // An aborted wait ends, whether or not the operation listens: nothing goes on looking for it
      const own = Promise.race([
        op.materialized({ ...options, signal }),
        new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const quick = await Promise.race([
          own.then(done => ({ done })),
          new Promise<null>(resolve => { timer = setTimeout(resolve, QUICK_MS, null); }),
        ]);
        if (quick) return quick.done;
      } finally { clearTimeout(timer); }
      const [stops, app] = await Promise.all([wordsIfHere(), view(topic, domain)]);
      return !stops
        ? own
        : stops.whenFolded(app, {
            id: op.id,
            inspect: () => op.inspect?.(),
            materialized: ({ signal: waitSignal }: WaitOptions = {}) => {
              waitSignal?.addEventListener('abort', () => waiting.abort(), { once: true });
              return own;
            },
          } as Parameters<StoppedModule['whenFolded']>[1], topic);
    };
    return new Proxy(op, {
      get(target, key) {
        if (key === 'materialized') return materialized;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  const send = async (
    { operationId, domain, updates = [] }: StoppableSubmission,
    submitFn: () => Promise<StoppableOperation>,
  ): Promise<StoppableOperation> => {
    const topic = updates[0]?.topic;
    if (operationId !== undefined && faults(session).length) {
      await (await wordsIfHere())?.assertGoesOn(await view(topic, domain), { operationId, updates });
    }
    let op: StoppableOperation;
    try { op = await submitFn(); } catch (error) { throw await recorded(error, operationId); }
    return folding(op, topic, domain);
  };

  /** A fault of this device while it tried the write: nothing was sent. */
  const recorded = async (error: unknown, operationId?: string): Promise<unknown> => {
    if (((error ?? {}) as { code?: string }).code !== 'FOLD_INTERRUPTED') return error;
    const stops = await wordsIfHere();
    return stops ? stops.notRecorded(osApp(operationId === undefined ? {} : { operations: session.operations }), error, operationId ?? '') : error;
  };

  const own: StoppableSession = {
    stopped,
    ...(session.submit ? { submit: submission => send(submission, () => session.submit!.call(session, submission)) } : {}),
    ...(session.write ? {
      write: (topic, command, input, options) => send(
        { operationId: options?.operationId, updates: [{ topic }] },
        () => session.write!.call(session, topic, command, input, options),
      ),
    } : {}),
    ...(session.simulate ? {
      simulate: async submission => {
        try { return await session.simulate?.(submission); } catch (error) { throw await recorded(error); }
      },
    } : {}),
    ...(session.operations ? {
      operations: new Proxy(session.operations, {
        get(target, key) {
          if (key === 'get' || key === 'retry') return async (id: string) => folding(await target[key](id));
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    } : {}),
  };
  const methods = new Map<PropertyKey, readonly [method: Function, bound: Function]>();
  return new Proxy(raw, {
    get(target, key) {
      if (Object.hasOwn(own, key)) return Reflect.get(own, key);
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      const held = methods.get(key);
      if (held?.[0] === value) return held[1];
      const bound = value.bind(target);
      methods.set(key, [value, bound]);
      return bound;
    },
    has: (target, key) => Object.hasOwn(own, key) || Reflect.has(target, key),
  }) as S & { readonly stopped: PageStops };
}
