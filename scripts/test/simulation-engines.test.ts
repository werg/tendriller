// The real Desktop engines on the rollback runtime: a replica that predicted wrongly and rolled back
// must hold exactly the state of a straight replay of the same inputs, and a replica that starts
// from another seat's final save must continue identically. Needs the built engines
// (life-engine.ts from Chronolog OS `life-engine-build.mjs`, doom-engine.mjs with save/restore).
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import {
  createRollback,
  encodeRuns,
  simulationProfile,
  type SimEngine,
  type SimSegment,
  type SimulationProfile,
  type SimulationSpec,
} from '../../docs/tutorial/shared/helpers/simulation-runtime.ts';
import { simulations } from '../../docs/tutorial/templates/desktop/simulation-catalog.ts';
import { present } from './helpers/present.ts';

const desktop = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
const desktopAssets = new URL('../../docs/tutorial/templates/desktop-assets/', import.meta.url);
const json = async (name: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(new URL(name + '.json', desktopAssets), 'utf8').catch(() => readFile(new URL(name + '.json', desktop), 'utf8'))) as Record<string, unknown>;

type EngineSpec = SimulationSpec & { id: string; engine: string; dataKey: string };

async function appData(spec: EngineSpec): Promise<Uint8Array> {
  const pack = await json(spec.id);
  const parts = pack.parts
    ? await Promise.all(Array.from({ length: Number(pack.parts) }, (_, i) => json(spec.id + '-' + i)))
    : [pack.data];
  return new Uint8Array(gunzipSync(Buffer.from(parts.join(''), 'base64')));
}

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

interface RollbackOptions {
  ticks: number;
  late: number;
  inputs: (tick: number, seat: number) => number[];
  seats?: number;
}

// A remote seat's real inputs arrive `late` ticks after the local replica first simulated them
async function rollbackMatches(spec: EngineSpec, { ticks, late, inputs, seats = spec.seats }: RollbackOptions) {
  const profile = simulationProfile(spec);
  const tsEngineUrl = new URL(spec.engine + '.ts', desktop);
  const engineUrl = existsSync(fileURLToPath(tsEngineUrl)) ? tsEngineUrl : new URL(spec.engine + '.mjs', desktop);
  const { createEngine } = await import(engineUrl.href) as {
    createEngine(options: Record<string, unknown>): Promise<SimEngine>;
  };
  const data = await appData(spec);
  const make = () => createEngine({ [spec.dataKey]: data, seat: 0, seats });
  const [engine, straight, joiner] = await Promise.all([make(), make(), make()]);
  const rb = createRollback({ profile, engine });
  const plan = Array.from({ length: ticks }, (_, t) => Array.from({ length: seats }, (_, s) => inputs(t, s)));
  let rolled = 0;
  for (let t = 0; t < ticks; t++) {
    rb.receive(0, t, plan[t][0]);
    if (t >= late) for (let s = 1; s < seats; s++) rb.receive(s, t - late, plan[t - late][s]);
    rolled += rb.advance(t + 1, { render: t % 5 === 0 }).rolledBack;
  }
  for (let t = ticks - late; t < ticks; t++) for (let s = 1; s < seats; s++) rb.receive(s, t, plan[t][s]);
  const boundary = Math.floor((ticks - late) / profile.segment) * profile.segment;
  // The log seals what every seat committed: the same inputs, as segment runs
  const segments: SimSegment[] = Array.from({ length: boundary / profile.segment }, (_, k) => [
    k,
    Array.from({ length: seats }, (_, s) => encodeRuns(plan.slice(k * profile.segment, (k + 1) * profile.segment).map(v => v[s]))),
  ]);
  rb.durable({ sealed: boundary, segments });
  rb.advance(ticks);
  for (const vectors of plan) straight.tick({ inputs: vectors.map(v => named(profile, v)), render: false });
  assert.ok(rolled > 0, 'the late inputs caused rollbacks');
  assert.equal(rb.digest(), straight.stateDigest(), spec.id + ': rollback equals straight replay');
  // Join from the final save at a sealed boundary and replay the rest
  const saved = rb.finalState(boundary);
  assert.ok(saved, 'the sealed boundary state is retained');
  const rejoin = createRollback({ profile, engine: joiner, tick: boundary, state: saved.bytes });
  assert.equal(joiner.stateDigest(), saved.digest);
  for (let t = boundary; t < ticks; t++) for (let s = 0; s < seats; s++) rejoin.receive(s, t, plan[t][s]);
  rejoin.advance(ticks);
  assert.equal(rejoin.digest(), straight.stateDigest(), spec.id + ': join from a save equals the full replay');
  return { rolled, saveBytes: saved.bytes.length };
}

function named(profile: SimulationProfile, vector: readonly number[]): Record<string, number | boolean> {
  return Object.fromEntries(profile.fields.map(([name, , , type], i) => [name, type === 'boolean' ? vector[i] === 1 : vector[i]]));
}

test('Life: late paint corrects by rollback and a joiner resumes from a sealed save', async () => {
  const spec = present(simulations.find(s => s.id === 'life')) as EngineSpec;
  const rand = rng(5);
  await rollbackMatches(spec, {
    ticks: 160,
    late: 9,
    inputs: () => (rand() < 0.2
      ? [1 + Math.floor(rand() * 4), Math.floor(rand() * 96), Math.floor(rand() * 64), Math.floor(rand() * 96), Math.floor(rand() * 64)]
      : [0, 0, 0, 0, 0]),
  });
});

test('Freedoom: four marines with late inputs converge, and a joiner resumes from a sealed save', async () => {
  const spec = present(simulations.find(s => s.id === 'freedoom')) as EngineSpec;
  const rand = rng(9);
  const held = Array.from({ length: spec.seats }, () => [0, 0, 0, 0, 0]);
  await rollbackMatches(spec, {
    ticks: 140,
    late: 6,
    inputs: (_t, s) => {
      if (rand() < 0.15) held[s] = [Math.round(rand() * 2 - 1) * 25, 0, Math.round(rand() * 2 - 1) * 820, 0, Number(rand() < 0.3)];
      return held[s];
    },
  });
});

test('Freedoom lobby shows the initialized camera while the first real input still owns tick zero', async t => {
  const spec = present(simulations.find(s => s.id === 'freedoom')) as EngineSpec;
  const bytes = await appData(spec);
  const { createEngine } = await import(new URL(spec.engine + '.mjs', desktop).href) as {
    createEngine(options: Record<string, unknown>): Promise<SimEngine & { players(): unknown; sounds(): unknown[]; frame(): { rgba: Uint8ClampedArray } }>;
  };
  const baseline = await createEngine({ wad: bytes, seats: spec.seats, seat: 0 });
  const fresh = baseline.save();
  const players = baseline.players();
  const digest = baseline.stateDigest();
  baseline.tick({ inputs: Array.from({ length: spec.seats }, () => ({})), render: true });
  const expected = baseline.frame();
  baseline.restore(fresh);

  // Resolve the kit import to the same source runtime used by the reference above.
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({
    resolve(name, ctx, next) {
      if (name === '@tendriller/kit/helpers/simulation-runtime') {
        return next(new URL('../../shared/helpers/simulation-runtime.ts', desktop).href, ctx);
      }
      return next(name, ctx);
    },
  });
  t.after(() => hooks.deregister());
  let reply: { error?: string; result: Record<string, unknown> } | null = null;
  const previous = globalThis.self;
  Object.assign(globalThis, {
    self: { postMessage: (msg: { error?: string; result: Record<string, unknown> }, transfer?: Transferable[]) => { reply = structuredClone(msg, { transfer }); } },
  });
  t.after(() => {
    if (previous === undefined) delete (globalThis as { self?: unknown }).self;
    else globalThis.self = previous;
  });
  await import(new URL('sim/simulation-worker.ts', desktop).href);
  async function send(op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    reply = null;
    await (self as unknown as { onmessage(event: { data: unknown }): Promise<void> }).onmessage({ data: { id: 1, op, ...args } });
    assert.equal(reply!.error, undefined);
    return reply!.result;
  }
  const boot = await send('boot', { spec, seat: -1, bytes, tick: 0 });
  assert.equal(boot.tick, 0);
  assert.equal(boot.digest, digest);
  assert.deepEqual((boot.frame as { players: unknown }).players, players);
  assert.ok(Buffer.from((boot.frame as { rgba: Uint8ClampedArray }).rgba).equals(Buffer.from(expected.rgba)), 'initialized lobby frame');
  const idle = await send('step', { target: 0 });
  assert.deepEqual(idle.finals, []);
  assert.equal(idle.sounds, undefined);
  const state = await send('final', { tick: 0 });
  assert.ok(Buffer.from(state.bytes as Uint8Array).equals(fresh), 'unaltered tick-zero checkpoint');
  baseline.tick({ inputs: [{ forward: 25 }, {}, {}, {}], render: true });
  const first = await send('step', { target: 1, live: [[0, 0, [25, 0, 0, 0, 0]]] });
  assert.equal(first.tick, 1);
  assert.equal(first.digest, baseline.stateDigest());
  assert.deepEqual(first.sounds ?? [], baseline.sounds());
  assert.ok(Buffer.from((first.frame as { rgba: Uint8ClampedArray }).rgba).equals(Buffer.from(baseline.frame().rgba)), 'first actual frame');
});
