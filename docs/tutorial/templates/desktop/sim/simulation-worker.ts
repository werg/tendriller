// The engine and its rollback core live here, so a correction re-simulates without a round trip.
// Only the trusted page catalog chooses a module: no executable URL or code comes from the room,
// an input frame or a saved match. A live worker plays one match; a replay worker rebuilds any
// sealed range (verification, the timeline, joining) from a snapshot and the tape.
import { createRollback, simulationProfile } from '@tendriller/kit/helpers/simulation-runtime';
import type { SimFact, SimulationSpec } from '@tendriller/kit/helpers/simulation-runtime';
import type { BoundaryDigest, SimEngine, SimFrame, SimProfile } from '../sim-recording.ts';
import type { Segment } from '../sim-tape.ts';
import type { createSoundPlayer } from '../doom-sound.ts';

// By name, so that an encrypted page can hand the worker each of them.
const ENGINES = {
  'doom-engine': () => import('../doom-engine.mjs'),
  'life-engine': () => import('../life-engine.ts'),
};

export type { SimEngine, BoundaryDigest, Segment };
/** A simulation's catalog entry, as far as the worker reads it. */
export type EngineSpec = SimulationSpec & { engine: string; dataKey: string };
export type WorkerFrame = SimFrame & { players?: Record<string, unknown>[] };
export type StartArgs = {
  spec: EngineSpec;
  bytes?: Uint8Array;
  state?: Uint8Array | null;
  digest?: string | null;
  tick: number;
};
export type InputFact = SimFact;
/** What the page asks this worker, and what each call answers. */
export type WorkerCalls = {
  boot: { args: StartArgs & { seat: number }; result: { tick: number; digest: string; frame: WorkerFrame; sound: boolean } };
  step: {
    args: { live?: InputFact[]; durable?: { sealed: number; segments: readonly Segment[] } | null; vacant?: number[] | null; target: number };
    result: {
      tick: number;
      rolledBack: number;
      resimulated: number;
      rendered: boolean;
      lost: boolean;
      sealed: number;
      finals: BoundaryDigest[];
      digest?: string;
      frame?: WorkerFrame;
      sounds?: Parameters<ReturnType<typeof createSoundPlayer>['play']>[0];
    };
  };
  final: { args: { tick: number }; result: { tick: number; bytes: Uint8Array; digest: string } | null };
  replay: { args: StartArgs & { segments: readonly Segment[]; until: number }; result: { tick: number; digest: string; finals: BoundaryDigest[]; frame: WorkerFrame } };
};
export type WorkerCall = <K extends keyof WorkerCalls>(op: K, args: WorkerCalls[K]['args'], transfer?: Transferable[]) => Promise<WorkerCalls[K]['result']>;

/** set by `load`; a call before it fails and is answered with the error */
let engine: SimEngine;
let profile: SimProfile;
let fresh: Uint8Array;
let rb: ReturnType<typeof createRollback>;
let reported = 0;
// Sounds (an engine with `sounds()`, Freedoom): what each tick reached for the first time started.
// A re-simulated tick after a rollback is not heard again. Output for the page only, never state.
let heard = -1;
let sounds: unknown[] = [];

function listening(e: SimEngine): SimEngine {
  if (typeof e.sounds !== 'function') return e;
  return Object.assign(Object.create(e), {
    tick(args: Parameters<SimEngine['tick']>[0]) {
      const t = e.tick(args) as number; // an engine with sounds answers its tic
      if (t > heard) {
        heard = t;
        if (sounds.length < 24) sounds.push(...(e.sounds as () => unknown[])()); // checked above
      }
      return t;
    },
  });
}

async function load(spec: EngineSpec, seat: number, bytes: Uint8Array | undefined): Promise<void> {
  if (!Object.hasOwn(ENGINES, spec.engine) || !/^[a-z]{1,16}$/.test(spec.dataKey)) throw Error('Unknown engine');
  profile = simulationProfile(spec);
  const { createEngine } = await ENGINES[spec.engine as keyof typeof ENGINES]();
  const create = createEngine as (options: Record<string, unknown>) => Promise<SimEngine>;
  engine = await create({ [spec.dataKey]: bytes, seat: Math.max(seat, 0), seats: profile.seats });
  fresh = engine.save();
}

function start(state: Uint8Array | null | undefined, digest: string | null | undefined, tick: number, finalsLimit: number | undefined = undefined): void {
  engine.restore(state ?? fresh);
  if (digest && engine.stateDigest() !== digest) throw Error('The snapshot does not match its recorded state');
  heard = engine.tic ?? -1;
  sounds = [];
  rb = createRollback({ profile, engine: listening(engine), tick, finalsLimit });
  reported = tick;
}

function view(transfer: Transferable[], frame = engine.frame()): WorkerFrame {
  transfer.push(frame.rgba.buffer);
  return { width: frame.width, height: frame.height, rgba: frame.rgba, players: engine.players?.() };
}

function finals(): BoundaryDigest[] {
  const out = (rb.finals() as BoundaryDigest[]).filter(([t]) => t > reported);
  const last = out.at(-1);
  if (last) reported = last[0];
  return out;
}

const handlers = {
  async boot({ spec, seat, bytes, state, digest, tick }: WorkerCalls['boot']['args'], transfer: Transferable[]) {
    await load(spec, seat, bytes);
    // Freedoom initializes the camera height on its first tick. Capture only
    // the pixels, before start() restores the exact original save and attaches
    // rollback and sound tracking. Never advance an existing match for display.
    let lobby: SimFrame | undefined;
    if (spec.engine === 'doom-engine' && tick === 0 && !state) {
      engine.tick({ inputs: Array.from({ length: profile.seats }, () => ({})) });
      lobby = engine.frame();
    }
    start(state, digest, tick);
    return { tick, digest: rb.digest(), frame: view(transfer, lobby), sound: typeof engine.sounds === 'function' };
  },
  step({ live = [], durable, vacant, target }: WorkerCalls['step']['args'], transfer: Transferable[]) {
    if (vacant) rb.setVacant(vacant);
    for (const [s, t, v] of live) rb.receive(s, t, v);
    if (durable) rb.durable(durable);
    const result = rb.advance(target);
    const heardNow = sounds.splice(0);
    return {
      ...result,
      sealed: rb.sealed,
      finals: finals(),
      digest: result.rendered ? rb.digest() : undefined,
      frame: result.rendered ? view(transfer) : undefined,
      ...(heardNow.length ? { sounds: heardNow as WorkerCalls['step']['result']['sounds'] } : {}),
    };
  },
  final({ tick }: WorkerCalls['final']['args'], transfer: Transferable[]) {
    const state = rb.finalState(tick);
    if (state) transfer.push(state.bytes.buffer);
    return state;
  },
  // Rebuild [tick, until) from a state and sealed segments; report every boundary's final digest
  async replay({ spec, bytes, state, digest, tick, segments, until }: WorkerCalls['replay']['args'], transfer: Transferable[]) {
    if (!engine) await load(spec, -1, bytes);
    start(state, digest, tick, Infinity);
    rb.durable({ sealed: until, segments });
    const result = rb.advance(until, { render: true });
    if (result.lost) throw Error('The tape does not cover the range');
    return { tick: result.tick, digest: rb.digest(), finals: rb.finals(), frame: view(transfer) };
  },
};

self.onmessage = async ({ data: { id, op, ...args } }) => {
  const transfer: Transferable[] = [];
  try {
    const handler = handlers[op as keyof typeof handlers] as (args: object, transfer: Transferable[]) => unknown;
    const result = await handler(args, transfer);
    self.postMessage({ id, result }, transfer);
  } catch (e) {
    self.postMessage({ id, error: (e as Error).message || String(e) });
  }
};
