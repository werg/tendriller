import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createSimulationRuntime } from '../../docs/tutorial/shared/helpers/simulation-runtime.mjs';

const profile = {
  hz: 60, seats: 2, maxSeconds: 30,
  fields: [['move', 10, ['left'], ['right']], ['fire', 1, [], ['fire'], 'boolean']],
};
const empty = { runs: [], tick: 0, digest: '0' };
const recording = { runs: [[2, [[3, 0], [-4, 1]]], [1, [[0, 0], [1, 0]]]], tick: 3, digest: '33' };

function executor() {
  let tick = 0;
  let state = 0;
  return async runs => {
    for (const { count, inputs } of runs) {
      assert.equal(typeof inputs[0].fire, 'boolean');
      assert.equal(typeof inputs[1].fire, 'boolean');
      for (let i = 0; i < count; i++) {
        tick++;
        state += inputs[0].move - inputs[1].move + Number(inputs[1].fire) * 10;
      }
    }
    return { tick, digest: String(state) };
  };
}

async function until(predicate) {
  const deadline = Date.now() + 2000;
  do {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  assert.fail('Simulated peers did not reach the expected tick');
}

test('v1 recording replays named inputs and checks tick and digest before returning a frame', async () => {
  const runtime = createSimulationRuntime(profile);
  const bytes = runtime.encodeRecording('build-a', recording);
  assert.deepEqual(runtime.decodeRecording('build-a', bytes), recording);
  const restored = await runtime.replay(recording, executor());
  assert.deepEqual(restored, { tick: 3, digest: '33' });
  assert.throws(() => runtime.decodeRecording('build-b', bytes), /Incompatible recording/);
  let booted = false;
  await assert.rejects(runtime.replay({ ...recording, tick: 2 }, async () => { booted = true; }), /Incomplete recording/);
  assert.equal(booted, false);
  await assert.rejects(runtime.replay({ ...recording, runs: [[3, [[0, 2], [0, 0]]]] }, async () => { booted = true; }), /Invalid input run/);
  assert.equal(booted, false);
  await assert.rejects(runtime.replay(recording, async () => ({ tick: 2, digest: '33' })), /Invalid simulation result at tick 3/);
  await assert.rejects(runtime.replay({ ...recording, digest: '34' }, executor()), /Replay mismatch at tick 3/);
});

test('two live peers record the same paired inputs, ignore a prior seat epoch, and independently replay', async t => {
  const runtime = createSimulationRuntime(profile);
  const errors = [];
  const peers = [0, 1].map(seat => runtime.session({
    seat, epoch: 5, initial: empty, advance: executor(),
    send: packet => queueMicrotask(() => peers[1 - seat].receive(seat, packet)),
    onError: error => errors.push(error.message),
  }));
  const [owner, follower] = peers;
  t.after(() => peers.forEach(peer => peer.close()));
  assert.equal(owner.start(), false);
  for (const peer of peers) peer.hello();
  await setImmediate();
  assert.equal(follower.start(), false);
  assert.equal(owner.start(), true);
  await until(() => follower.snapshot().tick >= 1);
  owner.input([3, 0]);
  follower.input([-4, 1]);
  owner.receive(1, { type: 'input', epoch: 4, tick: 1, sequence: 999, value: [10, 0] });
  await until(() => owner.snapshot().runs.some(([, values]) => values[0][0] === 3 && values[1][0] === -4));
  await owner.pause();
  const cut = owner.snapshot();
  await until(() => follower.snapshot().tick === cut.tick);
  assert.deepEqual(follower.snapshot(), cut);
  assert.deepEqual(errors, []);
  assert.deepEqual(await runtime.replay(cut, executor()), { tick: cut.tick, digest: cut.digest });
});

test('an interrupted engine result is not recorded or displayed after closing a session', async () => {
  const runtime = createSimulationRuntime({ ...profile, seats: 1 });
  const { promise, resolve } = Promise.withResolvers();
  const shown = [];
  const runner = runtime.session({ seat: 0, epoch: 0, initial: empty, advance: () => promise,
    send() {}, onFrame: frame => shown.push(frame), onError: assert.fail });
  assert.equal(runner.start(), true);
  runner.close();
  resolve({ tick: 1, digest: 'stale' });
  await setImmediate();
  assert.deepEqual(shown, []);
  assert.deepEqual(runner.snapshot(), empty);
});

test('the actual Desktop worker executes both recorded and live plans', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tendriller-simulation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'simulation-worker.mjs');
  await copyFile(new URL('../../docs/tutorial/templates/desktop/simulation-worker.mjs', import.meta.url), path);
  await writeFile(join(directory, 'fixture-engine.mjs'), `export function createEngine({ seed }) {
    let state = new Uint8Array(seed)[0];
    let frames = 0;
    return {
      tick({ inputs, render }) {
        state += inputs[0].move - inputs[1].move + Number(inputs[1].fire) * 10;
        if (render) frames++;
        inputs[0].move = 999; // Repeated samples must still have their original value.
      },
      frame: () => ({ width: 1, height: 1, rgba: Uint8ClampedArray.of(state, frames, 0, 255) }),
      stateDigest: () => String(state),
      players: () => [{ state }, { state }],
    };
  }`);
  const previousSelf = globalThis.self;
  let result;
  globalThis.self = { postMessage(frame) { result = frame; } };
  t.after(() => {
    if (previousSelf === undefined) delete globalThis.self;
    else globalThis.self = previousSelf;
  });
  await import(pathToFileURL(path));
  const receive = async data => {
    await self.onmessage({ data });
    assert.ok(!result.error, result.error);
    return result;
  };
  const runtime = createSimulationRuntime(profile);
  const frame = await runtime.replay(recording, runs => receive({ runs, boot: {
    profile: { engine: 'fixture-engine', dataKey: 'seed' }, seed: 'ignored', seat: 0, bytes: Uint8Array.of(0).buffer,
  } }));
  assert.deepEqual([...frame.rgba], [33, 1, 0, 255]);
  const verified = Promise.withResolvers();
  const runner = runtime.session({ seat: 1, epoch: 1, initial: recording, advance: runs => receive({ runs }),
    send() {}, onFrame: verified.resolve, onError: verified.reject });
  t.after(() => runner.close());
  runner.receive(0, { epoch: 1, type: 'play', tick: 3 });
  runner.receive(0, { epoch: 1, type: 'tick', tick: 3, values: [[2, 0], [0, 1]] });
  const next = await verified.promise;
  assert.equal(next.tick, 4);
  assert.equal(next.digest, '45');
  assert.deepEqual([...next.rgba], [45, 2, 0, 255]);
  assert.equal(runner.snapshot().digest, '45');
});

test('paused input runs compare in independent engines and reject a changed tape digest',async()=>{
  const runtime=createSimulationRuntime(profile);
  let closed=0;
  const create=()=>({advance:executor(),close(){closed++}});
  const report=await runtime.compareRuns('build',recording,create);
  assert.equal(report.outcome,'matched');
  assert.equal(report.cost,6);
  assert.equal(closed,2);
  await assert.rejects(runtime.compareRuns('build',{...recording,digest:'wrong'},create),/observation changed/);
  assert.equal(closed,3);
  assert.equal((await runtime.replay(recording,executor())).digest,'33');
});
