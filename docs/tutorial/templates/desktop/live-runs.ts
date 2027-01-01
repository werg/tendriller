// The page Worker's side of the games that run live (live-games.ts): it starts a game's process,
// opens and drives its run, and reads the game's inputs and checkpoints back out of the log for a
// replay. A game stands in the page's log, or in the visitor's private workspace, where it runs in
// the same way with nobody else there. Loaded with the first game (worker-extensions.ts).
import { openLiveTopic, type LiveTopic, type LogApplicationSession, type LogBranch } from '@chronolog/peer-session';
import { decodeTreeNode, readBlobDag } from '@chronolog/peer-session/kernel';
import { liveDigest } from '@chronolog/wasm-os/live-lines';
import type { LivePicture, LiveProcessArgs } from '@chronolog/wasm-os/live-process';
import type { LiveTree } from '@chronolog/wasm-os/live-session';
import type { ProcFrame, ProcRecord } from '@chronolog/wasm-os/shapes';
import { soundLumps } from './doom-sound.ts';
import type { LivePace } from './live-games.ts';

type App = LogApplicationSession;
type Update = { readonly topic: string; readonly command: string; readonly input: unknown };
type LiveSeat = NonNullable<LiveTree['seats'][number]>;
type Outcome = { readonly outcome: string; readonly rejectionCode?: string | null };
type Runs = readonly (readonly [count: number, row: readonly string[]])[];

/** Where a game is: the tree `topic` of the page's log, or of a private workspace (`fork`: a private fork of the page). */
export interface GamePlace {
  readonly topic: string;
  readonly isPrivate?: boolean;
  readonly fork?: string | null;
}

/** A game as its tree says it. */
export interface GameState {
  readonly live: LiveTree | null;
  readonly proc: ProcRecord | null;
  /** Why this device can't read on in the log, if it is a fault of its own that it has given up on for now. */
  readonly fault: string | null;
}

/** What a run is at, after a step. */
export interface RunState {
  readonly tick: number;
  /** Up to here no input can change any more, and up to here it is in the log. */
  readonly closed: number;
  readonly sealed: number;
  readonly seats: readonly (string | null)[];
  /** This device's seat, or -1. */
  readonly seat: number;
  readonly counts: LiveTopic['counts'];
}
export interface RunStep {
  readonly at: RunState;
  readonly out: { readonly picture?: LivePicture; readonly events: readonly unknown[] } | null;
  /** What went wrong beside the ticks; the run goes on. */
  readonly fault: string | null;
}

/** One stretch of a game in the log: its inputs, and what it came to. */
export interface Stretch {
  readonly from: number;
  readonly to: number;
  readonly runs: Runs;
  readonly digest: string;
  readonly atMs: number;
  /** Who put it there. */
  readonly author: string | null;
  /** Its write, and the one before it on the tree. */
  readonly id: string;
  readonly before: string | null;
  /** The process as it stood before, and the picture after, where the process still remembers them. */
  readonly root: string | null;
  readonly frame: ProcFrame | null;
}

export interface LiveRunsOptions {
  readonly app: App;
  /** The visitor's private workspace, or the private fork with that id. */
  readonly privateBranch: (fork?: string | null) => Promise<LogBranch>;
}

const HASH = /^cas:sha256-([0-9a-f]{64})$/u;
const hashOf = (ref: unknown): string | null => (typeof ref === 'string' ? HASH.exec(ref)?.[1] ?? null : null);
const refused = (code: string | null | undefined) => Object.assign(new Error(code || 'refused'), { outcome: 'rejected' });
const lastTick = (stdout: unknown): number => Number([...String(stdout ?? '').matchAll(/"tick":(\d+)/gu)].at(-1)?.[1] ?? NaN);
/** A game's process is the root of its tree. */
const pidOf = (place: GamePlace) => place.topic.slice(place.topic.indexOf('/') + 1);
const ticksOf = (runs: Runs) => runs.reduce((sum, [count]) => sum + count, 0);

/** The tree as the log holds it here. */
interface TreeState { readonly live?: LiveTree; readonly procs?: Readonly<Record<string, ProcRecord | undefined>> }

export function liveRuns({ app, privateBranch }: LiveRunsOptions) {
  interface Run { live: LiveTopic<LivePicture> | null; loaded: number; fault: string | null; stop: AbortController; free: () => void }
  const runs = new Map<string, Run>();
  const stores = new WeakMap<LogBranch, Map<string, Uint8Array>>();

  /** A node of content: what this device has, else the private workspace's own, else fetched with all it links. */
  async function node(branch: LogBranch | null, hash: string, partition: 'public' | 'private'): Promise<Uint8Array | null> {
    const here = await app.cas.getRaw(hash, partition);
    if (here !== null) return here;
    if (branch !== null) {
      const store = stores.get(branch) ?? new Map<string, Uint8Array>();
      stores.set(branch, store);
      if (!store.has(hash)) {
        const own = await branch.exportCas?.([hash], { maxNodes: 65_536, maxBytes: 256 << 20, allowPrivate: true }).catch(() => null);
        for (const part of own ?? []) store.set(part.hash, part.bytes);
      }
      const own = store.get(hash);
      if (own !== undefined) return own;
    }
    await app.session.fetchContent([hash], undefined, { isPublic: partition === 'public' });
    return app.cas.getRaw(hash, partition);
  }

  /** Many of them at once, those that are here as they are stored. */
  async function nodes(branch: LogBranch | null, asked: readonly { hash: string; partition: 'public' | 'private' }[]): Promise<(Uint8Array | null)[]> {
    const here = await app.cas.getStoredMany(asked);
    return Promise.all(asked.map(({ hash, partition }, i) => here[i] ?? node(branch, hash, partition)));
  }

  /** The session as a live run uses it, over a private workspace: nobody else is there. */
  function alone(branch: LogBranch, name: string): App {
    const { domain } = branch;
    return {
      id: app.id,
      cas: {
        getStoredMany: (asked: readonly { hash: string; partition: 'public' | 'private' }[]) => nodes(branch, asked),
      },
      session: {
        logId: app.session.logId,
        get authority() { return app.session.authority; },
        bindings: () => app.session.bindings(),
        programOf: (topic: string) => app.session.programOf(topic),
        domainOf: () => domain,
        factFuel: () => app.session.factFuel(domain),
        hasTopic: () => true,
        arrived: async () => {},
        flushDeferredFolds: async () => {},
        keptLive: (topic: string) => app.session.keptLive(`${name}/${topic}`),
        keepLive: (topic: string, kept: Parameters<App['session']['keepLive']>[1]) => { app.session.keepLive(`${name}/${topic}`, kept); },
        // Its content was brought whole before
        fetchForTopic: async () => {},
        getEngine: () => ({
          label: app.session.getEngine(domain).label,
          ahead: { hydrateTopics: async () => {}, getTopicState: (topic: string) => branch.topic(topic) },
        }),
      },
      signals: { subscribe: async function* () {}, send: async () => 0 },
      presence: { list: () => [] },
      onChange: (listener: () => void) => branch.onChange(listener),
      write: async (topic: string, command: string, input: unknown) => {
        const { outcomes } = await branch.write(topic, command, input);
        const bad = outcomes.find(o => o.outcome !== 'accepted');
        return { materialized: async (): Promise<Outcome> => ({ outcome: bad?.outcome ?? 'accepted', rejectionCode: bad?.reason ?? null }) };
      },
    } as unknown as App;
  }

  async function at(place: GamePlace) {
    const branch = place.isPrivate ? await privateBranch(place.fork ?? null) : null;
    const session = branch === null ? app : alone(branch, place.fork ?? 'private');
    const domain = session.session.domainOf(place.topic);
    if (!session.session.hasTopic(place.topic)) throw new Error('This page has no processes.');
    /** A fault of this device, such as no memory left for a program, that several tries didn't get past. */
    const stuck = (): string | null => {
      const stop = branch === null ? app.session.interruptedFolds.get(domain) : undefined;
      return stop?.reason === 'host-fault' && stop.resting ? stop.message : null;
    };
    const state = async (): Promise<GameState> => {
      await session.session.flushDeferredFolds(domain);
      const engine = session.session.getEngine(domain).ahead;
      await engine.hydrateTopics([place.topic]);
      const tree = engine.getTopicState(place.topic) as TreeState | null | undefined;
      const live = tree?.live ?? null, procs = tree?.procs ?? {};
      return { live, proc: procs[live?.pid ?? pidOf(place)] ?? null, fault: stuck() };
    };
    /** `operationId`: a write whose refusal is told where it was made has one that says so (`background.`). */
    const submit = async (updates: readonly Update[], operationId?: string): Promise<void> => {
      if (branch !== null) {
        const { outcomes } = await branch.submit({ updates });
        const bad = outcomes.find(o => o.outcome !== 'accepted');
        if (bad) throw refused(bad.reason);
        return;
      }
      // Somebody asks for it: what this device gave up on is tried again first
      if (stuck() !== null) await app.session.retryFold(domain);
      const op = await app.submit({ updates, ...(operationId === undefined ? {} : { operationId }) });
      let quiet = () => {};
      const fault = new Promise<never>((_, failed) => {
        const look = () => { const why = stuck(); if (why !== null) failed(new Error(why)); };
        const off = app.onStatus(look);
        quiet = () => { off(); };
        look();
      });
      // The write stays: it counts here too once the fault is over. Whoever waits is told of the fault now
      const done: Outcome = await Promise.race([op.materialized(), fault]).finally(quiet);
      if (done.outcome !== 'accepted') throw refused(done.rejectionCode);
    };
    const partition: 'public' | 'private' = session.session.getEngine(domain).label === 'public' ? 'public' : 'private';
    return { branch, session, state, submit, partition };
  }

  /** Bring what `refs` name, whole, and count it in `run`. */
  async function bring(refs: readonly unknown[], run?: Run): Promise<void> {
    const hashes = refs.flatMap(ref => hashOf(ref) ?? []);
    await app.session.fetchContent(hashes, undefined, {
      onBytes: bytes => { if (run) run.loaded += bytes; },
      ...(run ? { signal: run.stop.signal } : {}),
    });
  }
  const contentOf = (proc: ProcRecord) => [proc.descriptorRef, ...Object.values(proc.packages ?? {})];

  function close(id: string): void {
    const run = runs.get(id);
    runs.delete(id);
    run?.stop.abort();
    run?.live?.close();
    run?.free();
  }

  /** Only one tab of a device plays on its seat: the first one that has it, or the one that takes it over. */
  async function holdSeat(topic: string, take: boolean, lost: () => void): Promise<(() => void) | null> {
    const locks = globalThis.navigator?.locks;
    if (!locks) return () => {};
    return new Promise((answer, failed) => {
      let free = () => {};
      let got = false;
      const held = new Promise<void>(done => { free = () => { got = false; done(); }; });
      locks.request(`live-seat:${app.logId}:${topic}`, take ? { steal: true } : { ifAvailable: true }, lock => {
        got = lock !== null;
        answer(lock ? free : null);
        return lock ? held : undefined;
      }).catch(error => { if (got) lost(); else failed(error); });
    });
  }

  const stateOf = (live: LiveTopic<LivePicture>): RunState => ({
    tick: live.tick, closed: live.closed, sealed: live.sealed, seats: live.seats, seat: live.seat, counts: { ...live.counts },
  });

  return {
    state: async ({ place }: { place: GamePlace }): Promise<GameState> => (await at(place)).state(),

    /** Bring what a game is made of, and write what starts it. `run`: whom to tell how much has come (`loaded`). */
    async start({ run: id, place, refs, updates }: { run: string; place: GamePlace; refs: readonly string[]; updates: readonly Update[] }): Promise<void> {
      const run: Run = { live: null, loaded: 0, fault: null, stop: new AbortController(), free: () => {} };
      close(id);
      runs.set(id, run);
      try {
        const [{ submit }] = await Promise.all([at(place), bring(refs, run)]);
        // The game's window tells a refusal, and that another page started it is none
        await submit(updates, `background.start-game.${crypto.randomUUID()}`);
      } finally { if (runs.get(id) === run) close(id); }
    },

    async seat({ run: id, place, slot, leave = false }: { run?: string; place: GamePlace; slot?: number; leave?: boolean }): Promise<void> {
      const { submit } = await at(place);
      await submit([{ topic: place.topic, command: 'seat', input: { command: 'seat', arguments: { ...(leave ? { leave } : {}), ...(slot === undefined ? {} : { slot }) } } }]);
      const run = id === undefined ? undefined : runs.get(id);
      if (!run) return;
      run.free();
      // Whoever sat down here plays here, whatever other tab of this device had the seat
      run.free = (leave ? null : await holdSeat(place.topic, true, () => { if (runs.get(id!) === run) close(id!); })) ?? (() => {});
      if (runs.get(id!) !== run) run.free();
    },

    /** How many bytes came for run `run` so far. */
    loaded: ({ run }: { run: string }): number => runs.get(run)?.loaded ?? 0,

    /**
     * Open run `run` of the game at `place` in a worker of its own (`workerUrl`: live-game-worker.ts).
     * Null: this device's seat is played in another tab; `take` takes it over from there.
     */
    async open({ run: id, place, pace, workerUrl, take = false }: { run: string; place: GamePlace; pace: LivePace; workerUrl: string; take?: boolean }): Promise<RunState | null> {
      close(id);
      const run: Run = { live: null, loaded: 0, fault: null, stop: new AbortController(), free: () => {} };
      runs.set(id, run);
      const gone = () => { if (run.stop.signal.aborted) throw new Error('LIVE_CLOSED'); };
      try {
        const { session, state, partition } = await at(place);
        const { live, proc } = await state();
        if (!live || !proc) throw new Error('This game has not started.');
        if (live.seats.some(seat => seat?.key === app.id)) {
          const free = await holdSeat(place.topic, take, () => { if (runs.get(id) === run) close(id); });
          if (free === null) { close(id); return null; }
          run.free = free;
        }
        gone();
        // Start spawning the game Worker in parallel with bringing its CAS nodes so Worker script
        // loading and Wasm startup overlap with network/store hydration.
        const worker = new Worker(workerUrl, { type: 'module' });
        let workerOwned = true;
        // A worker that ended answers nothing: whoever waits for the run to open hears of it here
        const ended = new Promise<never>((_, failed) => {
          worker.onerror = event => { run.fault = event.message || 'The game stopped.'; run.live?.close(); failed(new Error(run.fault)); };
          run.stop.signal.addEventListener('abort', () => { worker.terminate(); failed(new Error('LIVE_CLOSED')); }, { once: true });
        });
        ended.catch(() => {});
        try {
          if (!place.isPrivate) await bring([proc.checkpointRoot, ...contentOf(proc)], run);
          else await bring(contentOf(proc), run);
          gone();
          const args: LiveProcessArgs = { self: app.id, partition };
          // As `openLiveSession` of the OS, whose module would bring the whole engine into this file
          run.live = await Promise.race([ended, openLiveTopic<LivePicture>(session, {
            topic: place.topic, ...pace, neutral: '-', named: true, worker, program: { name: 'process', args },
            signal: run.stop.signal, onFault: error => { run.fault = error.message; },
          })]);
          workerOwned = false;
        } finally {
          if (workerOwned) worker.terminate();
        }
        gone();
        return stateOf(run.live);
      } catch (error) {
        const { fault } = run;
        if (runs.get(id) === run) close(id);
        // Closed while it waited for the seat, which it then got: this tab must not go on holding it
        else run.free();
        throw fault === null ? error : new Error(fault);
      }
    },

    /** Go on by the ticks that are due, with this device's input. Null: the run is closed. */
    async step({ run: id, input }: { run: string; input: string }): Promise<RunStep | null> {
      const run = runs.get(id);
      if (!run?.live) return null;
      const out = await run.live.step(input);
      const { fault } = run;
      run.fault = null;
      return { at: stateOf(run.live), out, fault };
    },

    /** Put what was played in the log now. */
    seal: async ({ run }: { run: string }): Promise<void> => runs.get(run)?.live?.seal(),
    close: ({ run }: { run: string }): void => close(run),

    /** The stretches of the game in the log, the earliest first. */
    async stretches({ place }: { place: GamePlace }): Promise<Stretch[]> {
      const { branch, state } = await at(place);
      const { proc } = await state();
      const steps = new Map((proc?.stepHistory ?? []).map(step => [lastTick(step.stdout), step] as const));
      const out: Stretch[] = [];
      let before: string | null = null;
      const add = (id: string, input: unknown, atMs: number, author: string | null) => {
        const { from, runs: rows, digest } = ((input as { arguments?: unknown })?.arguments ?? {}) as { from: number; runs: Runs; digest: string };
        const to = from + ticksOf(rows);
        out.push({ from, to, runs: rows, digest, atMs, author, id, before, root: steps.get(from)?.checkpointRoot ?? null, frame: (steps.get(to)?.frame as ProcFrame | null | undefined) ?? null });
      };
      if (branch !== null) {
        for (const { factId, submission, outcomes } of branch.pending) {
          (submission.updates ?? []).forEach((update, i) => {
            if (update.topic === place.topic && update.command === 'live' && outcomes[i]?.outcome === 'accepted') add(factId, update.input, submission.authorTimeMs ?? 0, app.id);
          });
        }
        // A workspace keeps no earlier state than the process remembers
        return out.filter(stretch => stretch.root !== null);
      }
      for (let cursor: string | undefined, more = true; more;) {
        const page = await app.history({ topics: [place.topic], limit: 200, ...(cursor === undefined ? {} : { cursor }) });
        for (const { factId, authorTimeMs, authorHex, parts } of page.commands) {
          for (const part of parts) {
            if (part.topic === place.topic && part.command === 'live' && part.outcome === 'accepted') add(factId, part.input, authorTimeMs ?? 0, authorHex);
          }
          before = factId;
        }
        ({ next: cursor, more } = page);
      }
      return out;
    },

    /** The process as it was before `stretch`, to run the stretch again. */
    async before({ place, stretch }: { place: GamePlace; stretch: Pick<Stretch, 'root' | 'before' | 'from'> }): Promise<{ proc: ProcRecord; partition: 'public' | 'private' }> {
      const { state, partition } = await at(place);
      const { proc } = await state();
      if (stretch.root !== null && proc) return { proc: { ...proc, checkpointRoot: stretch.root }, partition };
      if (stretch.before === null) throw new Error('This moment is no longer kept.');
      const view = await app.readViewAt({ factId: stretch.before });
      try {
        const then = await view.query(place.topic, { query: 'get', arguments: { pid: pidOf(place) } }) as ProcRecord | null;
        if (!then?.checkpointRoot) throw new Error('This moment is no longer kept.');
        return { proc: then, partition };
      } finally { view.release(); }
    },

    /** What a replay reads. */
    content: async ({ place, asked }: { place: GamePlace; asked: readonly { hash: string; partition: 'public' | 'private' }[] }) =>
      nodes((await at(place)).branch, asked),

    /** A file of the game's package. */
    file: ({ package: ref, path }: { package: string; path: string }) => readFile(ref, path),
    /** The sounds in the game's archive `path`. */
    sounds: async ({ package: ref, path }: { package: string; path: string }) => soundLumps(await readFile(ref, path)),

    /** What a stretch says it came to: the game's digest with the holders of the seats then. */
    digest: ({ game, seats }: { game: string; seats: readonly (string | null)[] }): string => liveDigest(game, seats),

    closeAll(): void { for (const id of [...runs.keys()]) close(id); },
  };

  async function readFile(ref: string, path: string): Promise<Uint8Array> {
    const root = hashOf(ref);
    const read = async (hash: string): Promise<Uint8Array> => {
      await app.session.fetchContent([hash], undefined, { links: false });
      const got = await app.cas.get(hash);
      if (!got) throw new Error('This file is not here.');
      return got.bytes;
    };
    if (root === null) throw new Error('This game has no files.');
    const file = hashOf(decodeTreeNode(await read(root)).entries[path]);
    if (file === null) throw new Error(`This game has no ${path}.`);
    await app.session.fetchContent([file]);
    const bytes = await readBlobDag(app.cas, file);
    if (bytes === null) throw new Error('This file is not here.');
    return bytes;
  }
}

export type LiveRuns = ReturnType<typeof liveRuns>;
export type { LivePicture, LiveSeat, LiveTree, ProcRecord };
