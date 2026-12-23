import test from 'node:test';
import assert from 'node:assert/strict';
import { processScheduler, processWake, wakeableHere } from '../../docs/tutorial/shared/helpers/process-scheduler.mjs';
import { nativeJets } from '../../docs/tutorial/shared/helpers/native-jets.mjs';
import { bundleReceipt } from '../../tools/cli/lib/page-config.mjs';
import { fake } from './helpers/fake.mjs';
/** A process as the scheduler reads it. @typedef {import('../../docs/tutorial/shared/helpers/process-scheduler.mjs').ScheduledProc} ScheduledProc */

test('a device wakes only the shared processes it shows or owns', async () => {
  const due = (/** @type {string} */ pid, /** @type {string} */ owner, /** @type {string} */ ownerKey) => /** @type {ScheduledProc} */ (fake({ pid, owner, ownerKey, status: 'yielded', incarnation: 1, checkpointRoot: 'c',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'c', stepId: 's-' + pid } }));
  const procs = { mine: due('mine', 'acct:me', 'k-me'), shown: due('shown', 'acct:ada', 'k-ada'), background: due('background', 'acct:ada', 'k-ada'),
    account: due('account', 'acct:me', 'k-other-device'), job: due('job', 'acct:ada', 'k-ada') };
  procs.shown.children = ['job'];
  const here = wakeableHere(procs, { shown: new Set(['shown']), publicKeyHex: 'k-me', principal: 'acct:me' });
  assert.deepEqual(Object.keys(here).sort(), ['account', 'job', 'mine', 'shown'], 'another person\'s background process is not run here');
  assert.deepEqual(Object.keys(wakeableHere(procs, { publicKeyHex: 'k-guest' })), [], 'a visitor with no window open runs nothing');
  const woken = [];
  const lane = processScheduler({ dispatch: args => woken.push(args.pid), onError: assert.fail, set: () => 0, clear: () => {} });
  lane.update(wakeableHere(procs, { shown: new Set(), publicKeyHex: 'k-guest' }));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(woken, []);
  lane.update(wakeableHere(procs, { shown: new Set(['background']), publicKeyHex: 'k-guest' }));
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(woken, ['background'], 'opening a window lets this device run its process');
  lane.close();
});

test('autonomous continuations sleep, fence replacements and resume exactly once on readiness', async () => {
  /** @type {ScheduledProc} */
  const proc = fake({
    pid: 'p',
    status: 'waiting',
    nextDeadlineMs: 50,
    incarnation: 2,
    checkpointRoot: 'head',
    pendingContinuation: { incarnation: 2, checkpointRoot: 'head', stepId: 'step' },
  });
  const calls = [];
  let now = 40,
    timer;
  const lane = processScheduler({
    dispatch: (args) => calls.push(args),
    now: () => now,
    onError: assert.fail,
    set: ((cb, ms) => {
      timer = { cb, ms };
    }),
    clear: () => {
      timer = null;
    },
  });
  lane.update({ p: proc });
  assert.equal(timer.ms, 10);
  assert.equal(processWake({ ...proc, httpRequest: fake({}) }, 50), null, 'HTTP is externally owned');
  assert.equal(processWake({ ...proc, incarnation: 3 }, 50), null, 'incarnation must match');
  assert.equal(processWake({ ...proc, checkpointRoot: 'other' }, 50), null, 'checkpoint must match');
  assert.equal(processWake({ ...proc, inbox: [fake({})] }, 50).args.deadlineMs, undefined, 'inbox wins');
  now = 50;
  timer.cb();
  lane.update({});
  await Promise.resolve();
  assert.equal(calls.length, 0);
  lane.update({ p: proc });
  lane.update({ p: proc });
  await Promise.resolve();
  assert.deepEqual(calls, [
    {
      pid: 'p',
      deadlineMs: 50,
      fence: { incarnation: 2, expectedCheckpointRoot: 'head', consumedStepId: 'step' },
    },
  ]);
  lane.update({ p: { ...proc, status: 'killed' } });
  lane.close();
  assert.equal(timer, null);
});

test('native jet selection requires host configuration and pinned programs', async () => {
  assert.equal(await nativeJets({ CHRONOLOG_JETS: '0' }), undefined);
  assert.equal(await nativeJets({ CHRONOLOG_WASI_JET: '0' }), undefined);
  await assert.rejects(
    nativeJets({ CHRONOLOG_WASI_JET: 'app.mjs', CHRONOLOG_WASI_PROGRAMS: 'a'.repeat(64) }),
    /absolute/
  );
  await assert.rejects(
    nativeJets({
      CHRONOLOG_WASI_JET: '/local',
      CHRONOLOG_WASI_PROGRAMS: 'a'.repeat(64),
      CHRONOLOG_JET_AUDIT_RATE: '2',
    }),
    /audit rate/
  );
});

test('publisher bundle receipts bind bytes, omit timestamps and reserve their own path', async () => {
  const options = { engine: 'native-esbuild', version: '1', source: 'commit' };
  const a = { path: 'a', bytes: new TextEncoder().encode('abc') },
    b = { path: 'b', bytes: new Uint8Array() };
  const receipt = await bundleReceipt([a, b], options);
  assert.equal(receipt.authority, 'release-publisher');
  assert.equal(receipt.outputs[0].sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.deepEqual(await bundleReceipt([b, a], options), receipt);
  await assert.rejects(bundleReceipt([{ ...a, path: 'tendriller-build.json' }], options), /reserved/);
});

test('a failed wake is tried again after its wait, and a closed scheduler tries nothing', async () => {
  /** @type {ScheduledProc} */
  const proc = fake({
    pid: 'p',
    status: 'yielded',
    incarnation: 1,
    checkpointRoot: 'head',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'head', stepId: 'step' },
  });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const timers = [];
  const calls = [];
  const errors = [];
  let refuse = true, clock = 1000;
  const lane = processScheduler({
    now: () => clock,
    dispatch: (args) => {
      calls.push(args.pid);
      if (refuse) throw new Error('deadline_not_due');
    },
    onError: (error) => errors.push(error.message),
    // As a browser's timers, which throw "Illegal invocation" when called as an object's method
    set: function (/** @type {() => void} */ cb, /** @type {number} */ ms) {
      assert.equal(this, undefined);
      const timer = { cb, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clear: function (/** @type {any} one of `set`'s fake timers */ timer) {
      assert.equal(this, undefined);
      if (timer) timer.cleared = true;
    },
    retryMs: 250,
  });
  lane.update({ p: proc });
  await settle();
  assert.deepEqual(calls, ['p']);
  assert.deepEqual(errors, ['deadline_not_due']);
  lane.update({ p: proc });
  await settle();
  assert.deepEqual(calls, ['p'], 'an update of the page does not run it before its wait is over');
  const retry = timers.find((timer) => timer.ms === 250 && !timer.cleared);
  assert.ok(retry, 'a retry is scheduled');
  refuse = false;
  clock += 250;
  retry.cb();
  await settle();
  assert.deepEqual(calls, ['p', 'p']);
  lane.update({ p: proc });
  await settle();
  assert.equal(calls.length, 2, 'an accepted wake is not repeated');

  refuse = true;
  const next = { ...proc, pendingContinuation: { ...proc.pendingContinuation, stepId: 'step-2' } };
  lane.update({ p: next });
  await settle();
  assert.equal(calls.length, 3);
  const pending = timers.filter((timer) => timer.ms === 250 && !timer.cleared).at(-1);
  lane.close();
  assert.equal(pending.cleared, true, 'closing cancels the retry');
});

test('a refused step waits longer each time, and one its program always fails is submitted once', async () => {
  const step = (/** @type {string} */ stepId) => /** @type {ScheduledProc} */ (fake({ pid: 'p', status: 'yielded', incarnation: 1, checkpointRoot: 'head',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'head', stepId } }));
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  /** @type {{ cb: () => void, ms: number }[]} */
  const timers = [];
  let calls = 0, clock = 1000, code = 'proc:compute_denied';
  const lane = processScheduler({
    now: () => clock,
    dispatch: () => { calls++; throw Object.assign(new Error(code), { code, outcome: 'rejected' }); },
    onError: () => {}, retryMs: 1000, clear: () => {},
    set: (cb, ms) => { timers.push({ cb: () => { clock += ms; cb(); }, ms }); return timers.length; },
  });
  lane.update({ p: step('a') });
  await settle();
  for (let i = 0; i < 11; i++) { /** @type {{ cb: () => void }} */ (timers.at(-1)).cb(); await settle(); }
  assert.deepEqual(timers.map(timer => timer.ms).slice(0, 4), [1000, 2000, 4000, 8000]);
  assert.equal(timers.at(-1)?.ms, 300_000, 'no longer than five minutes');

  code = 'proc:wasi:output_too_large';
  const before = { calls, timers: timers.length };
  lane.update({ p: step('b') });
  await settle();
  for (let i = 0; i < 3; i++) { lane.update({ p: step('b') }); await settle(); }
  assert.deepEqual({ calls, timers: timers.length }, { calls: before.calls + 1, timers: before.timers });
  lane.update({ p: step('c') });
  await settle();
  assert.equal(calls, before.calls + 2, 'the next step of the process runs');
  lane.close();
});
