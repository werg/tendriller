import test from 'node:test';
import assert from 'node:assert/strict';
import { stepFence } from '@chronolog/wasm-os/step-refusals';
import { processScheduler, processWake, wakeableHere } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import type { ScheduledProc } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import { fake } from './helpers/fake.ts';

interface FakeTimer {
  cb: () => void;
  ms: number;
  cleared?: boolean;
}

test('a device wakes only the shared processes it shows or owns', async () => {
  const due = (pid: string, owner: string, ownerKey: string): ScheduledProc => fake<ScheduledProc>({
    pid,
    owner,
    ownerKey,
    status: 'yielded',
    incarnation: 1,
    checkpointRoot: 'c',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'c', stepId: 's-' + pid },
  });
  const procs: Record<string, ScheduledProc> = {
    mine: due('mine', 'acct:me', 'k-me'),
    shown: due('shown', 'acct:ada', 'k-ada'),
    background: due('background', 'acct:ada', 'k-ada'),
    account: due('account', 'acct:me', 'k-other-device'),
    job: due('job', 'acct:ada', 'k-ada'),
  };
  procs.shown.children = ['job'];
  const here = wakeableHere(procs, { shown: new Set(['shown']), publicKeyHex: 'k-me', principal: 'acct:me' });
  assert.deepEqual(Object.keys(here).sort(), ['account', 'job', 'mine', 'shown'], 'another person\'s background process is not run here');
  assert.deepEqual(Object.keys(wakeableHere(procs, { publicKeyHex: 'k-guest' })), [], 'a visitor with no window open runs nothing');
  const woken: string[] = [];
  const lane = processScheduler({ dispatch: args => { if (args.pid) woken.push(args.pid); }, onError: assert.fail, set: () => 0, clear: () => {} });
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
  const proc = fake<ScheduledProc>({
    pid: 'p',
    status: 'waiting',
    nextDeadlineMs: 50,
    incarnation: 2,
    checkpointRoot: 'cas:sha256-head',
    pendingContinuation: { incarnation: 2, checkpointRoot: 'cas:sha256-head', stepId: 'step' },
  });
  const calls: unknown[] = [];
  let now = 40;
  let timer: FakeTimer | null = null;
  const lane = processScheduler({
    dispatch: args => calls.push(args),
    now: () => now,
    onError: assert.fail,
    set: (cb, ms) => { timer = { cb, ms }; return timer; },
    clear: () => { timer = null; },
  });
  lane.update({ p: proc });
  assert.equal((timer as FakeTimer | null)?.ms, 10);
  assert.equal(processWake({ ...proc, nextDeadlineMs: null }, 50), null, 'waiting without deadline or inbox stays idle');
  assert.equal(processWake({ ...proc, incarnation: 3 }, 50), null, 'incarnation must match');
  assert.equal(processWake({ ...proc, checkpointRoot: 'other' }, 50), null, 'checkpoint must match');
  assert.equal(processWake({ ...proc, inbox: [fake({})] }, 50)?.args?.deadlineMs, undefined, 'inbox wins');
  now = 50;
  (timer as FakeTimer | null)?.cb();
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
      fence: { incarnation: 2, checkpoint: 'head', consumedStepId: 'step' },
    },
  ]);
  lane.update({ p: { ...proc, status: 'killed' } });
  lane.close();
  assert.equal(timer, null);
});

test('a wake names its continuation as the process tree checks it', () => {
  const at = { incarnation: 3, checkpointRoot: 'cas:sha256-' + 'ab'.repeat(32), stepId: 'step', reason: 'quantum', wakeAtMs: null };
  const wake = processWake(fake<ScheduledProc>({ pid: 'p', status: 'yielded', incarnation: 3, checkpointRoot: at.checkpointRoot, pendingContinuation: at }), 0);
  assert.ok(wake?.args);
  assert.deepEqual(wake.args.fence, stepFence(at as unknown as Parameters<typeof stepFence>[0]));
});

test('a failed wake is tried again after its wait, and a closed scheduler tries nothing', async () => {
  const proc = fake<ScheduledProc>({
    pid: 'p',
    status: 'yielded',
    incarnation: 1,
    checkpointRoot: 'cas:sha256-head',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'cas:sha256-head', stepId: 'step' },
  });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const timers: FakeTimer[] = [];
  const calls: string[] = [];
  const errors: string[] = [];
  let refuse = true;
  let clock = 1000;
  const lane = processScheduler({
    now: () => clock,
    dispatch: args => {
      if (args.pid) calls.push(args.pid);
      if (refuse) throw new Error('deadline_not_due');
    },
    onError: error => errors.push(error.message),
    // As a browser's timers, which throw "Illegal invocation" when called as an object's method
    set: function (this: unknown, cb: () => void, ms: number) {
      assert.equal(this, undefined);
      const timer: FakeTimer = { cb, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clear: function (this: unknown, timer: unknown) {
      assert.equal(this, undefined);
      if (timer && typeof timer === 'object') (timer as FakeTimer).cleared = true;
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
  const retry = timers.find(timer => timer.ms === 250 && !timer.cleared);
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
  const next = { ...proc, pendingContinuation: { incarnation: 1, checkpointRoot: 'cas:sha256-head', stepId: 'step-2', reason: 'quantum', wakeAtMs: 0 } };
  lane.update({ p: next });
  await settle();
  assert.equal(calls.length, 3);
  const pending = timers.filter(timer => timer.ms === 250 && !timer.cleared).at(-1);
  assert.ok(pending);
  lane.close();
  assert.equal(pending.cleared, true, 'closing cancels the retry');
});

test('a refused step waits longer each time, and one its program always fails is submitted once', async () => {
  const step = (stepId: string): ScheduledProc => fake<ScheduledProc>({
    pid: 'p',
    status: 'yielded',
    incarnation: 1,
    checkpointRoot: 'cas:sha256-head',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'cas:sha256-head', stepId },
  });
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const timers: { cb: () => void; ms: number }[] = [];
  let calls = 0;
  let clock = 1000;
  let code = 'proc:compute_denied';
  const lane = processScheduler({
    now: () => clock,
    dispatch: () => { calls++; throw Object.assign(new Error(code), { code, outcome: 'rejected' }); },
    onError: () => {},
    retryMs: 1000,
    clear: () => {},
    set: (cb, ms) => { timers.push({ cb: () => { clock += ms; cb(); }, ms }); return timers.length; },
  });
  lane.update({ p: step('a') });
  await settle();
  for (let i = 0; i < 11; i++) {
    const last = timers.at(-1);
    assert.ok(last);
    last.cb();
    await settle();
  }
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
