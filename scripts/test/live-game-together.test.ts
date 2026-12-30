// Several devices at one live game (docs/tutorial/templates/desktop/live-runs.ts, game-lobby.ts): each has a
// session of its own on one log and a run of the real program in a worker; the inputs go over a link that is
// here a list of listeners. Nothing is synced but where a test says so, so what a device shows before came
// over the link.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createLog, createLogIdentity, LogApplicationSession, LogService } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { serveLiveProcesses } from '@chronolog/wasm-os/live-process';
import type { LiveTree } from '@chronolog/wasm-os/live-session';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { boardRests, boardSeating } from '../../docs/tutorial/templates/desktop/game-lobby.ts';
import { LIFE_OPS } from '../../docs/tutorial/templates/desktop/life-board.ts';
import { gameFailure, liveGame, startCommands } from '../../docs/tutorial/templates/desktop/live-games.ts';
import { liveRuns, type RunStep } from '../../docs/tutorial/templates/desktop/live-runs.ts';
import { setGrant } from '../../session/log-grants.ts';
import { bindPageTopics, pageLogSettings } from '../../session/log-page.ts';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import './helpers/core-from-source.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

const { ensureProcTreeTopic } = await import('../../docs/tutorial/shared/helpers/wasm-os-setup.ts');
import { backgroundWrite } from '../../contract/refused-writes.ts';
const TOPIC = 'proc-tree/life-1', PLACE = { topic: TOPIC };
const game = present(liveGame('life'));
const NONE = '-', op = (name: keyof typeof LIFE_OPS, n: number) => [LIFE_OPS[name], 0, 0, 0, 0, n].join(',');
const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } });

/** A worker of the browser: here the same program at the other end of a channel. */
class ChannelWorker {
  constructor() {
    const { port1, port2 } = new MessageChannel();
    serveLiveProcesses(port2);
    return Object.assign(port1, { terminate: () => { port1.close(); port2.close(); } }) as unknown as ChannelWorker;
  }
}

interface Signal { readonly via: 'peer'; readonly authorId: string; readonly payload: unknown }
/** The links between the devices, and who has the game open. */
function links(latency: number) {
  const open = new Map<string, Set<(signal: Signal) => void>>();
  return {
    of(app: LogApplicationSession): LogApplicationSession {
      const signals = {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          const waiting: Signal[] = [];
          let wake = () => {};
          const hear = (heard: Signal) => { waiting.push(heard); wake(); };
          const mine = open.get(app.id) ?? new Set();
          open.set(app.id, mine.add(hear));
          signal.addEventListener('abort', () => { mine.delete(hear); if (mine.size === 0) open.delete(app.id); wake(); }, { once: true });
          while (!signal.aborted) {
            const next = waiting.shift();
            if (next) yield next; else await new Promise<void>(done => { wake = done; });
          }
        },
        send: async (_topic: string, payload: unknown, { to }: { to?: string }) => {
          for (const [id, hear] of open) if (id !== app.id && (to === undefined || to === id)) for (const one of hear) setTimeout(one, latency, { via: 'peer', authorId: app.id, payload: structuredClone(payload) });
          return 1;
        },
      };
      const presence = { list: () => [...open.keys()].map(device => ({ device, online: true, topics: [TOPIC] })) };
      return new Proxy(app, {
        get(target, name) {
          if (name === 'signals') return signals;
          if (name === 'presence') return presence;
          const value = Reflect.get(target, name, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}

/** `app`, whose writes take `ms` more until the log has them. */
function slowToTake(app: LogApplicationSession, ms: number): LogApplicationSession {
  if (ms === 0) return app;
  return new Proxy(app, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (name !== 'write') return value;
      return async (...args: Parameters<LogApplicationSession['write']>) => {
        const write = await target.write(...args);
        const materialized: typeof write.materialized = async options => { await pause(ms); return write.materialized(options); };
        return Object.create(write, { materialized: { value: materialized } }) as typeof write;
      };
    },
  });
}

async function desktop(t: TestContext, latency = 1) {
  const before = globalThis.Worker;
  Object.assign(globalThis, { Worker: ChannelWorker });
  t.after(() => { Object.assign(globalThis, { Worker: before }); });
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const creator = createLogIdentity(), between = links(latency);
  const genesis = await createLog(host, { creator, settings: pageLogSettings(fake({ topics: { ...topics, 'proc-tree/*': {} }, privateLog: false })) });
  const session = async (identity = createLogIdentity()) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const owner = await session(creator);
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  await setGrant(owner, '@anyone', 'writer', 'topic:/');
  const [life] = await ensureProcTreeTopic(owner, { topic: 'proc-tree/*', apps: [{ name: 'life', kind: 'game', maxFuel: 1_000_000_000_000 }], artifactsDir: join(resolveWasmArtifact('life.continuation.wasm'), '..') });
  const { descriptorRef } = present(life);
  await owner.sync();
  await owner.submit({ updates: [update('wm', 'openWindow', { id: 'game', kind: 'canvas', appName: 'life' })] }).then(done => done.materialized());

  /** A page that shows the game, as live-view.ts drives it. `logTakes`: how long the log takes for what it writes. */
  async function page({ logTakes = 0 } = {}) {
    const app = await session(), runs = liveRuns({ app: slowToTake(between.of(app), logTakes), privateBranch: () => Promise.reject(new Error('No private workspace here')) });
    t.after(() => runs.closeAll());
    let at: RunStep['at'] | null = null, shown: Record<string, unknown> = {}, steps = 0, acted = 0;
    const events: unknown[] = [];
    const seating = boardSeating(app.id);
    const live = async () => present(await app.query(TOPIC, { query: 'live', arguments: {} }) as LiveTree | null);
    return {
      app, runs, live, seating,
      get at() { return present(at); },
      get shown() { return shown; },
      get steps() { return steps; },
      /** Who did what, as the runs told it: what the page's feed is made of. */
      events,
      seats: async () => { await app.sync(); return (await live()).seats.map(seat => seat?.key ?? null); },
      start: () => runs.start({ run: 'run', place: PLACE, refs: [descriptorRef], updates: [
        ...startCommands(game, { pid: 'life-1', descriptorRef, permissions: { compute: 'anyone', deliver: 'anyone' } }).map(({ command, arguments: args }) => update(TOPIC, command, args)),
        update(TOPIC, 'seat', {}),
        update('wm', 'openWindow', { id: 'game', kind: 'canvas', appName: 'life', pid: 'life-1' }),
      ] }),
      /** What the page does whenever the log has changed: whether it sat down. */
      async look() {
        const { live: tree, proc } = await runs.state({ place: PLACE });
        const sits = tree !== null && seating.sits({ seats: tree.seats, owner: proc?.ownerKey, seat: at?.seat ?? null });
        if (sits) await runs.seat({ ...(at === null ? {} : { run: 'run' }), place: PLACE });
        return sits;
      },
      open: async () => { at = await runs.open({ run: 'run', place: PLACE, pace: game.pace, workerUrl: 'worker', take: true }); },
      /** One frame of the screen, in which `viewers` have the window open too. False: the board rests. */
      async frame(input = NONE, viewers: readonly string[] = []) {
        const here = present(at);
        if (boardRests({ paused: shown.paused === true || shown.paused === 1, idle: input === NONE, tick: here.tick, acted, me: app.id, seat: here.seat, viewers })) return false;
        const step = present(await runs.step({ run: 'run', input }));
        assert.equal(step.fault, null);
        steps += 1;
        if (step.at.tick > here.tick && input !== NONE) acted = step.at.tick + game.pace.delay;
        ({ at } = step);
        if (step.out?.picture) ({ shown } = step.out.picture);
        if (step.out) events.push(...step.out.events);
        return true;
      },
      close: () => runs.close({ run: 'run' }),
    };
  }
  return { page, owner };
}
type GamePage = Awaited<ReturnType<Awaited<ReturnType<typeof desktop>>['page']>>;

const pause = (ms = 5) => new Promise<void>(done => { setTimeout(done, ms); });
/** Let the pages draw until `done`, or fail after ten seconds. */
async function until(what: string, done: () => boolean, ...frames: (() => Promise<unknown>)[]) {
  for (const end = Date.now() + 10_000; !done(); await pause()) {
    if (Date.now() > end) assert.fail(what);
    for (const frame of frames) await frame();
  }
}
const isPaused = (page: GamePage) => Boolean(page.shown.paused);
/** Click: as in live-view.ts and live-controls.ts what was clicked waits for the seat, and stays until a tick took it. */
async function press(page: GamePage, input: string, viewers: readonly string[] = [], beside: () => Promise<unknown> = async () => {}) {
  let taken = false;
  await until('a tick takes ' + input, () => taken, async () => {
    const { seat, tick } = page.at;
    await page.frame(seat >= 0 ? input : NONE, viewers);
    taken = seat >= 0 && page.at.tick > tick;
  }, async () => { if (!taken) await beside(); });
}
/** Ada starts the board, plays a little and pauses it. */
async function playAndPause(ada: GamePage, viewers: readonly string[] = [], beside: () => Promise<unknown> = async () => {}) {
  await until('the board goes on', () => ada.at.tick > 3, () => ada.frame(NONE, viewers), beside);
  await press(ada, op('pause', 1), viewers, beside);
}

test('whoever opens a paused board that another one plays has the pause over the link, with nothing in the log; alone it rests', { timeout: 90_000 }, async t => {
  const { page } = await desktop(t), ada = await page(), bob = await page();
  await ada.start();
  await ada.open();
  await bob.app.sync();
  // Bob's window is there while its game still loads
  await playAndPause(ada, [bob.app.id]);
  await until('Ada sees the pause', () => isPaused(ada), () => ada.frame(NONE, [bob.app.id]));
  await bob.open();
  await until('Bob has the pause', () => isPaused(bob), () => ada.frame(NONE, [bob.app.id]), () => bob.frame(NONE, [ada.app.id]));
  assert.deepEqual([bob.at.seat, bob.shown.generation, bob.shown.alive], [-1, ada.shown.generation, ada.shown.alive]);
  assert.deepEqual([bob.at.sealed, (await ada.live()).tick], [0, 0], 'the log knows nothing of it');
  // Nobody else has it open any more
  bob.close();
  const { steps } = ada;
  for (let i = 0; i < 40; i++) assert.equal(await ada.frame(), false);
  assert.deepEqual([ada.steps, (await ada.live()).tick], [steps, 0]);
});

test("the player's tab is gone right after the pause: whoever watched has it, and plays on from there", { timeout: 90_000 }, async t => {
  const { page } = await desktop(t), ada = await page(), bob = await page();
  await ada.start();
  await ada.open();
  await bob.app.sync();
  await bob.open();
  const drawn = () => bob.frame(NONE, [ada.app.id]);
  await playAndPause(ada, [bob.app.id], drawn);
  // No seal, no word: the tab was killed as the tick took the click
  ada.close();
  await until('Bob has the pause', () => isPaused(bob), () => bob.frame());
  assert.equal((await bob.live()).tick, 0);
  const { generation } = bob.shown;
  await bob.runs.seat({ run: 'run', place: PLACE });
  await press(bob, op('clear', 1));
  assert.equal(bob.at.seat, 1);
  await until('Bob clears the board', () => bob.shown.alive === 0, () => bob.frame());
  assert.deepEqual([isPaused(bob), bob.shown.generation], [true, generation]);
  await bob.runs.seal({ run: 'run' });
  // Somebody who was never there gets both from the log
  const cy = await page();
  await cy.open();
  await cy.frame();
  assert.deepEqual([isPaused(cy), cy.shown.alive], [true, 0]);
});

test('a seal ends though the game goes on and the log takes longer than a tick for it', { timeout: 90_000 }, async t => {
  const { page } = await desktop(t), ada = await page({ logTakes: 250 });
  await ada.start();
  await ada.open();
  await until('the board goes on', () => ada.at.tick > 3, () => ada.frame());
  const asked = ada.at.tick;
  let sealed = false;
  const sealing = ada.runs.seal({ run: 'run' }).then(() => { sealed = true; });
  await until('the seal ends', () => sealed, () => ada.frame());
  await sealing;
  assert.ok((await ada.live()).tick >= asked, 'what was played is in the log');
  const after = ada.at.tick;
  await until('the board goes on again', () => ada.at.tick > after, () => ada.frame());
});

test('two start the board at the same moment: the log takes one start, and whoever asked for the board plays on a seat beside the other', { timeout: 90_000 }, async t => {
  const { page } = await desktop(t), ada = await page(), bob = await page(), cy = await page();
  await bob.start();
  await bob.app.sync();
  // Ada's device knows nothing of Bob's start yet: hers counts there, with its seat, until the log has Bob's before it
  await ada.start();
  ada.seating.start({ taken: true, wanted: true });
  await ada.open();
  // Cy presses the board in the moment in which Ada hears of it
  await cy.app.sync();
  await ada.app.sync();
  let sat = false;
  await Promise.all([
    until('Ada sits again', () => sat, () => ada.frame(), async () => { sat ||= await ada.look(); }),
    cy.runs.seat({ place: PLACE }),
  ]);
  await ada.app.sync();
  const [first, ...others] = await cy.seats();
  assert.deepEqual([first, others.filter(Boolean).sort()], [bob.app.id, [ada.app.id, cy.app.id].sort()]);
  assert.deepEqual([await ada.seats(), await bob.seats()], [[first, ...others], [first, ...others]]);
  assert.equal(await ada.look(), false, 'once is enough');
  // What she does counts, in the run she had open all along
  await press(ada, op('clear', 1));
  await until('Ada clears the board', () => ada.shown.alive === 0, () => ada.frame());
  assert.equal(others[ada.at.seat - 1], ada.app.id);
});

test('two players who put the same ticks in the log at once: the second follows, and nobody is told a change was refused', { timeout: 90_000 }, async t => {
  const { page } = await desktop(t), ada = await page(), bob = await page();
  await ada.start();
  await ada.open();
  await bob.app.sync();
  await bob.open();
  await bob.runs.seat({ place: PLACE });
  await bob.app.sync();
  await ada.app.sync();
  const adas = () => ada.frame(NONE, [bob.app.id]), bobs = () => bob.frame(NONE, [ada.app.id]);
  await until('Bob sits and the two play on', () => bob.at.seat === 1 && ada.at.tick > 24 && bob.at.tick > 24, adas, bobs);
  // Both press Verify at once: each writes what it has played, and the log takes one of the two
  await Promise.all([ada.runs.seal({ run: 'run' }), bob.runs.seal({ run: 'run' })]);
  await ada.app.sync();
  await bob.app.sync();
  const refused = [...await ada.app.refusals(), ...await bob.app.refusals()];
  assert.equal(refused.length, 1, 'one of the two came second');
  assert.deepEqual(refused.filter(write => !backgroundWrite(write)), [], 'a game writes its ticks by itself: that is nobody\'s change');
  // `frame` asserts that a step reports no fault
  for (let i = 0; i < 5; i++) { await adas(); await bobs(); await pause(); }
});

test("the feed names what the other player did though their words take 100 ms to arrive", { timeout: 90_000 }, async t => {
  const { page } = await desktop(t, 100), ada = await page(), bob = await page();
  await ada.start();
  await ada.open();
  await bob.app.sync();
  await bob.open();
  // Without `run`: in one process the two would take each other's seat lock, as two tabs of one device do
  await bob.runs.seat({ place: PLACE });
  await bob.app.sync();
  await ada.app.sync();
  assert.deepEqual(await ada.seats(), [ada.app.id, bob.app.id, null, null]);
  const adas = () => ada.frame(NONE, [bob.app.id]), bobs = () => bob.frame(NONE, [ada.app.id]);
  await until('Bob sits and the two play on', () => bob.at.seat === 1 && ada.at.tick > 24 && bob.at.tick > 24, adas, bobs);
  await press(bob, op('clear', 1), [ada.app.id], adas);
  await until('Ada has the cleared board', () => ada.shown.alive === 0, adas, bobs);
  assert.deepEqual(ada.events, [{ seat: 1, op: LIFE_OPS.clear, x: 0 }]);
});

test('a device without memory for the game says so instead of loading for good, and starts it once there is some', { timeout: 90_000 }, async t => {
  const { page } = await desktop(t), ada = await page(), { Instance } = WebAssembly;
  const full = () => { WebAssembly.Instance = class { constructor() { throw new RangeError('WebAssembly.Instance(): Out of memory: Cannot allocate Wasm memory for new instance'); } } as unknown as typeof Instance; };
  t.after(() => { WebAssembly.Instance = Instance; });
  const failure = "The game couldn't start: not enough memory";
  full();
  await assert.rejects(ada.start(), error => gameFailure(error) === failure);
  assert.equal(gameFailure((await ada.runs.state({ place: PLACE })).fault), failure);
  WebAssembly.Instance = Instance;
  // Try again: the first start counts now
  await assert.rejects(ada.start(), /proc:pid_exists/u);
  assert.deepEqual([(await ada.live()).seats[0]?.key, (await ada.runs.state({ place: PLACE })).fault], [ada.app.id, null]);
  full();
  await assert.rejects(ada.open(), error => gameFailure(error) === failure);
  WebAssembly.Instance = Instance;
  // The worker itself ends before it answers
  const { Worker } = globalThis;
  Object.assign(globalThis, { Worker: class {
    onerror: ((event: { message: string }) => void) | null = null;
    constructor() { setTimeout(() => this.onerror?.({ message: 'Out of memory' }), 5); }
    postMessage() {}
    addEventListener() {}
    removeEventListener() {}
    terminate() {}
  } });
  await assert.rejects(ada.open(), error => gameFailure(error) === failure);
  Object.assign(globalThis, { Worker });
  await ada.open();
  await until('the board goes on', () => ada.at.tick > 3, () => ada.frame());
});
