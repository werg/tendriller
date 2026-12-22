// The engine and its rollback core live here, so a correction re-simulates without a round trip.
// Only the trusted page catalog chooses a module: no executable URL or code comes from the room,
// an input frame or a saved match. A live worker plays one match; a replay worker rebuilds any
// sealed range (verification, the timeline, joining) from a snapshot and the tape.
import { createRollback, simulationProfile } from '@tendriller/kit/helpers/simulation-runtime';

// By name, so that an encrypted page can hand the worker each of them.
const ENGINES = {
  'doom-engine': () => import('../doom-engine.mjs'),
  'life-engine': () => import('../life-engine.mjs'),
};

/** @typedef {import('../sim-recording.mjs').SimEngine} SimEngine */
/** @typedef {import('../sim-recording.mjs').BoundaryDigest} BoundaryDigest */
/** @typedef {import('../sim-tape.mjs').Segment} Segment */
/** A simulation's catalog entry, as far as the worker reads it. @typedef {import('@tendriller/kit/helpers/simulation-runtime').SimulationSpec & { engine: string, dataKey: string }} EngineSpec */
/** @typedef {import('../sim-recording.mjs').SimFrame & { players?: Record<string, unknown>[] }} WorkerFrame */
/** @typedef {{ spec: EngineSpec, bytes?: Uint8Array, state?: Uint8Array | null, digest?: string | null, tick: number }} StartArgs */
/** @typedef {[seat: number, tick: number, vector: readonly number[]]} InputFact */
/**
 * What the page asks this worker, and what each call answers.
 * @typedef {{
 *   boot: { args: StartArgs & { seat: number }, result: { tick: number, digest: string, frame: WorkerFrame, sound: boolean } },
 *   step: { args: { live?: InputFact[], durable?: { sealed: number, segments: readonly Segment[] } | null, vacant?: number[] | null, target: number }, result: { tick: number, rolledBack: number, resimulated: number, rendered: boolean, lost: boolean, sealed: number, finals: BoundaryDigest[], digest?: string, frame?: WorkerFrame, sounds?: Parameters<ReturnType<typeof import('../doom-sound.mjs').createSoundPlayer>['play']>[0] } },
 *   final: { args: { tick: number }, result: { tick: number, bytes: Uint8Array, digest: string } | null },
 *   replay: { args: StartArgs & { segments: readonly Segment[], until: number }, result: { tick: number, digest: string, finals: BoundaryDigest[], frame: WorkerFrame } },
 * }} WorkerCalls
 */
/** @typedef {<K extends keyof WorkerCalls>(op: K, args: WorkerCalls[K]['args'], transfer?: Transferable[]) => Promise<WorkerCalls[K]['result']>} WorkerCall */

/** @type {SimEngine} set by `load`; a call before it fails and is answered with the error */
let engine;
/** @type {import('../sim-recording.mjs').SimProfile} */
let profile;
/** @type {Uint8Array} */
let fresh;
/** @type {ReturnType<typeof createRollback>} */
let rb;
let reported = 0;
// Sounds (an engine with `sounds()`, Freedoom): what each tick reached for the first time started.
// A re-simulated tick after a rollback is not heard again. Output for the page only, never state.
let heard = -1, sounds = /** @type {unknown[]} */ ([]);
function listening(/** @type {SimEngine} */ e) {
  if (typeof e.sounds !== 'function') return e;
  return Object.assign(Object.create(e), {
    tick(/** @type {Parameters<SimEngine['tick']>[0]} */ args) {
      const t = /** @type {number} */ (e.tick(args)); // an engine with sounds answers its tic
      if (t > heard) {
        heard = t;
        if (sounds.length < 24) sounds.push(.../** @type {() => unknown[]} */ (e.sounds)()); // checked above
      }
      return t;
    },
  });
}

async function load(/** @type {EngineSpec} */ spec, /** @type {number} */ seat, /** @type {Uint8Array | undefined} */ bytes) {
  if (!Object.hasOwn(ENGINES, spec.engine) || !/^[a-z]{1,16}$/.test(spec.dataKey)) throw Error('Unknown engine');
  profile = simulationProfile(spec);
  const { createEngine } = await ENGINES[/** @type {keyof typeof ENGINES} */ (spec.engine)]();
  const create = /** @type {(options: Record<string, unknown>) => Promise<SimEngine>} */ (createEngine);
  engine = await create({ [spec.dataKey]: bytes, seat: Math.max(seat, 0), seats: profile.seats });
  fresh = engine.save();
}

function start(/** @type {Uint8Array | null | undefined} */ state, /** @type {string | null | undefined} */ digest, /** @type {number} */ tick, /** @type {number | undefined} */ finalsLimit = undefined) {
  engine.restore(state ?? fresh);
  if (digest && engine.stateDigest() !== digest) throw Error('The snapshot does not match its recorded state');
  heard = engine.tic ?? -1;
  sounds = [];
  rb = createRollback({ profile, engine: listening(engine), tick, finalsLimit });
  reported = tick;
}

/** @returns {WorkerFrame} */
function view(/** @type {Transferable[]} */ transfer, frame = engine.frame()) {
  transfer.push(frame.rgba.buffer);
  return { width: frame.width, height: frame.height, rgba: frame.rgba, players: engine.players?.() };
}

function finals() {
  const out = /** @type {BoundaryDigest[]} */ (rb.finals()).filter(([t]) => t > reported);
  const last = out.at(-1);
  if (last) reported = last[0];
  return out;
}

const handlers = {
  async boot(/** @type {WorkerCalls['boot']['args']} */ { spec, seat, bytes, state, digest, tick }, /** @type {Transferable[]} */ transfer) {
    await load(spec, seat, bytes);
    // Freedoom initializes the camera height on its first tick. Capture only
    // the pixels, before start() restores the exact original save and attaches
    // rollback and sound tracking. Never advance an existing match for display.
    let lobby;
    if (spec.engine === 'doom-engine' && tick === 0 && !state) {
      engine.tick({ inputs: Array.from({ length: profile.seats }, () => ({})) });
      lobby = engine.frame();
    }
    start(state, digest, tick);
    return { tick, digest: rb.digest(), frame: view(transfer, lobby), sound: typeof engine.sounds === 'function' };
  },
  step(/** @type {WorkerCalls['step']['args']} */ { live = [], durable, vacant, target }, /** @type {Transferable[]} */ transfer) {
    if (vacant) rb.setVacant(vacant);
    for (const [s, t, v] of live) rb.receive(s, t, v);
    if (durable) rb.durable(durable);
    const result = rb.advance(target);
    const heardNow = sounds.splice(0);
    return { ...result, sealed: rb.sealed, finals: finals(), digest: result.rendered ? rb.digest() : undefined,
      frame: result.rendered ? view(transfer) : undefined, ...(heardNow.length && { sounds: heardNow }) };
  },
  final(/** @type {WorkerCalls['final']['args']} */ { tick }, /** @type {Transferable[]} */ transfer) {
    const state = rb.finalState(tick);
    if (state) transfer.push(state.bytes.buffer);
    return state;
  },
  // Rebuild [tick, until) from a state and sealed segments; report every boundary's final digest
  async replay(/** @type {WorkerCalls['replay']['args']} */ { spec, bytes, state, digest, tick, segments, until }, /** @type {Transferable[]} */ transfer) {
    if (!engine) await load(spec, -1, bytes);
    start(state, digest, tick, Infinity);
    rb.durable({ sealed: until, segments });
    const result = rb.advance(until, { render: true });
    if (result.lost) throw Error('The tape does not cover the range');
    return { tick: result.tick, digest: rb.digest(), finals: rb.finals(), frame: view(transfer) };
  },
};

self.onmessage = async ({ data: { id, op, ...args } }) => {
  /** @type {Transferable[]} */
  const transfer = [];
  try {
    const handler = /** @type {(args: object, transfer: Transferable[]) => unknown} */ (handlers[/** @type {keyof typeof handlers} */ (op)]);
    const result = await handler(args, transfer);
    self.postMessage({ id, result }, transfer);
  } catch (e) {
    self.postMessage({ id, error: /** @type {Error} */ (e).message || String(e) });
  }
};
