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

test('a refused wake is tried again on the next tick, and a closed scheduler tries nothing', async () => {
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
  let refuse = true;
  const lane = processScheduler({
    dispatch: (args) => {
      calls.push(args.pid);
      if (refuse) throw new Error('deadline_not_due');
    },
    onError: (error) => errors.push(error.message),
    set: ((cb, ms) => {
      const timer = { cb, ms, cleared: false };
      timers.push(timer);
      return timer;
    }),
    clear: (/** @type {any} one of `set`'s fake timers */ timer) => {
      if (timer) timer.cleared = true;
    },
    retryMs: 250,
  });
  lane.update({ p: proc });
  await settle();
  assert.deepEqual(calls, ['p']);
  assert.deepEqual(errors, ['deadline_not_due']);
  // The process's state is unchanged, so only the retry offers the same wake again
  lane.update({ p: proc });
  await settle();
  assert.deepEqual(calls, ['p', 'p'], 'a failed key is forgotten');
  const retry = timers.find((timer) => timer.ms === 250 && !timer.cleared);
  assert.ok(retry, 'a retry is scheduled');
  refuse = false;
  retry.cb();
  await settle();
  assert.deepEqual(calls, ['p', 'p', 'p']);
  lane.update({ p: proc });
  await settle();
  assert.equal(calls.length, 3, 'an accepted wake is not repeated');

  refuse = true;
  const next = { ...proc, pendingContinuation: { ...proc.pendingContinuation, stepId: 'step-2' } };
  lane.update({ p: next });
  await settle();
  assert.equal(calls.length, 4);
  const pending = timers.filter((timer) => timer.ms === 250 && !timer.cleared).at(-1);
  lane.close();
  assert.equal(pending.cleared, true, 'closing cancels the retry');
});
