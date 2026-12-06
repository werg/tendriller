// session/sync-scheduler.mjs with an injected clock: coalescing, lanes, backoff, fallbacks, idle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { awaitingFallbackDelay, backoffDelay, createSyncScheduler, isPermanentSyncFailure, permanentBackoffDelay } from '../../session/sync-scheduler.mjs';

/** A manual clock: timers fire only on `advance`. */
function clock() {
  let t = 0, seq = 0;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + ms, fn }); return id; },
    clearTimer: id => { timers.delete(id); },
    get pending() { return timers.size; },
    flush,
    async advance(ms) {
      const end = t + ms;
      await flush();
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]); t = next[1].at; next[1].fn(); await flush();
      }
      t = end; await flush();
    },
  };
}
const make = (c, options = {}) => createSyncScheduler({ now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, visible: true, ...options });

test('policies: backoff 1 s doubling to 5 min with Retry-After first; awaiting fallback 1 -> 5 s, then 60 s', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(n => backoffDelay(n)),
    [1000, 2000, 4000, 8000, 16000, 32000, 64000, 128000, 256000, 300000, 300000]);
  assert.equal(backoffDelay(1, 7000), 7000);
  assert.equal(backoffDelay(7, 7000), 64000);
  assert.deepEqual([1, 2, 3, 6, 9].map(permanentBackoffDelay), [900_000, 1_800_000, 3_600_000, 21_600_000, 21_600_000]);
  assert.deepEqual([0, 1, 2, 3, 4].map(n => awaitingFallbackDelay(n, 0)), [1000, 2000, 4000, 5000, 5000]);
  assert.equal(awaitingFallbackDelay(9, 120_000), 60_000);
  assert.equal(awaitingFallbackDelay(30, 900_000), 300_000, 'a forgotten waiting tab slows to one round per 5 min');
});

test('urgent marks run at once without a timer; normal ones coalesce for 250 ms into one round', async () => {
  const c = clock(), s = make(c);
  const runs = [];
  s.own(['control', 'admissions'], async (scopes, reasons) => { runs.push([[...scopes].sort().join(), [...reasons.get([...scopes][0])].join()]); });
  s.dirty('control', { reason: 'admitted', urgency: 'urgent' });
  await c.flush();
  assert.deepEqual(runs, [['control', 'admitted']]);
  assert.equal(c.pending, 0, 'no timer after an urgent round');
  s.dirty('control', { reason: 'changed' });
  s.dirty('admissions', { reason: 'changed' });
  await c.advance(249);
  assert.equal(runs.length, 1);
  await c.advance(1);
  assert.deepEqual(runs[1], ['admissions,control', 'changed']);
  assert.ok(s.idle, 'idle afterwards: nothing dirty, no timer');
  assert.deepEqual(s.stats().rounds, { control: { admitted: 1, changed: 1 }, admissions: { changed: 1 } });
});

test('one round at a time: marks arriving mid-round join one follow-up round', async () => {
  const c = clock(), s = make(c);
  let release, rounds = 0;
  s.own(['control'], () => { rounds++; return rounds === 1 ? new Promise(resolve => { release = resolve; }) : undefined; });
  s.dirty('control', { urgency: 'urgent' });
  await c.flush();
  for (let i = 0; i < 5; i++) s.dirty('control', { urgency: 'urgent', reason: `push ${i}` });
  await c.flush();
  assert.equal(rounds, 1, 'the running round is not joined by a second one');
  release();
  await c.flush();
  assert.equal(rounds, 2, 'one follow-up for every mark that arrived meanwhile');
});

test('control never waits behind a long mailbox tail', async () => {
  const c = clock(), s = make(c);
  let releaseMailbox;
  const order = [];
  s.own(['control'], async () => { order.push('control'); });
  s.own(['mailbox'], () => { order.push('mailbox'); return new Promise(resolve => { releaseMailbox = resolve; }); });
  s.dirty('mailbox', { urgency: 'urgent' });
  s.dirty('control', { urgency: 'urgent' });
  await c.flush();
  assert.deepEqual(order, ['control', 'mailbox'], 'critical part first, then the tail');
  s.dirty('control', { urgency: 'urgent', reason: 'admission' });
  s.dirty('mailbox', { urgency: 'urgent', reason: 'again' });
  await c.flush();
  assert.deepEqual(order, ['control', 'mailbox', 'control'], 'the next control round runs while the mailbox tail still runs');
  releaseMailbox();
  await c.flush();
  assert.deepEqual(order, ['control', 'mailbox', 'control', 'mailbox'], 'the tail mark joins the next tail');
  releaseMailbox();
  await c.flush();
});

test('a failing scope backs off (1 s doubling, Retry-After first) and success resets it', async () => {
  const c = clock(), s = make(c);
  let fail = 3, runs = 0;
  s.own(['directory'], async () => { runs++; if (fail-- > 0) throw Object.assign(Error('down'), { retryAfterMs: runs === 2 ? 5000 : 0 }); });
  s.dirty('directory', { urgency: 'urgent' });
  await c.flush();
  assert.equal(runs, 1);
  await c.advance(999); assert.equal(runs, 1);
  await c.advance(1); assert.equal(runs, 2, 'retried after 1 s');
  await c.advance(4999); assert.equal(runs, 2, 'Retry-After 5 s beats the 2 s backoff');
  await c.advance(1); assert.equal(runs, 3);
  await c.advance(4000); assert.equal(runs, 4, 'then 4 s');
  assert.equal(s.backoffOf('directory'), null, 'success reset it');
  assert.ok(s.idle);
  assert.equal(s.stats().failures.directory, 3);
});

test('work diagnostics include a delayed network retry and exclude a separate local audit', async () => {
  const c = clock(), s = make(c);
  const network = ['control', 'admissions', 'mailbox', 'directory'];
  let runs = 0, finish;
  s.own(['directory'], async () => {
    if (++runs === 1) throw Object.assign(Error('down'), { retryAfterMs: 45_000 });
    await new Promise(resolve => { finish = resolve; });
  });
  s.dirty('checkpoint', { at: 60_000, reason: 'local-audit', task() {} });
  s.dirty('directory', { urgency: 'urgent' });
  await c.flush();
  assert.equal(s.pending('directory'), false, 'the ordinary due-soon predicate excludes the retry');
  const before = s.stats(), timers = c.pending;
  assert.deepEqual(s.work(network), { scheduled: true, running: false });
  assert.deepEqual(s.work(network), { scheduled: true, running: false });
  assert.deepEqual(s.stats(), before, 'diagnostic reads do not run a round or task');
  assert.equal(c.pending, timers, 'diagnostic reads do not change the timer');
  await c.advance(45_000);
  assert.deepEqual(s.work(network), { scheduled: false, running: true });
  finish();
  await c.flush();
  assert.deepEqual(s.work(network), { scheduled: false, running: false });
  assert.deepEqual(s.work(['checkpoint']), { scheduled: true, running: false });
  assert.equal(runs, 2);
  s.close();
});

test('work diagnostics retain an asynchronous task until its actual completion', async () => {
  const c = clock(), s = make(c);
  let finish;
  const task = s.dirty('admissions', { at: 1000, task: () => new Promise(resolve => { finish = resolve; }) });
  assert.deepEqual(s.work(['admissions']), { scheduled: true, running: false });
  await c.advance(1000);
  assert.deepEqual(s.work(['admissions']), { scheduled: false, running: true });
  finish();
  await task.done;
  assert.deepEqual(s.work(['admissions']), { scheduled: false, running: false });
  s.close();
});

test('an urgent push does not wait out the exponential backoff, only Retry-After', async () => {
  const c = clock(), s = make(c);
  let runs = 0, fail = true;
  s.own(['mailbox'], async () => { runs++; if (fail) { fail = false; throw Error('down'); } });
  s.dirty('mailbox', { urgency: 'urgent' });
  await c.flush();
  s.dirty('mailbox', { urgency: 'urgent', reason: 'became-reader' });
  await c.flush();
  assert.equal(runs, 2, 'ran at once despite the 1 s backoff');
});

test('the awaiting fallback: rounds at 1, 2, 4, 5 s, onFire each time, paused while hidden, stops when inactive', async () => {
  const c = clock(), s = make(c);
  let awaiting = true, probes = 0;
  const fired = [];
  s.own(['control', 'admissions'], async scopes => { fired.push([c.now(), [...scopes].sort().join()]); });
  const fb = s.fallback('awaiting', { scopes: ['control', 'admissions'], active: () => awaiting, onFire: () => { probes++; } });
  fb.arm();
  await c.advance(12_000);
  assert.deepEqual(fired.map(([t]) => t), [1000, 3000, 7000, 12000]);
  assert.equal(fired[0][1], 'admissions,control');
  assert.equal(probes, 4);
  s.setVisible(false);
  await c.advance(30_000);
  assert.equal(fired.length, 4, 'hidden: paused');
  assert.equal(c.pending, 0, 'no timer while hidden');
  s.setVisible(true);
  await c.flush();
  assert.equal(fired.length, 5, 'visible: one round at once');
  awaiting = false;
  await c.advance(60_000);
  assert.equal(fired.length, 5);
  assert.ok(s.idle, 'an inactive fallback disarms itself');
  assert.equal(s.stats().fallbacks.awaiting, 5);
});

test('a fallback waits the full delay after any round that ran its scopes; a shared name is one fallback', async () => {
  const c = clock(), s = make(c);
  const fired = [];
  s.own(['control'], async () => { fired.push(c.now()); });
  const a = s.fallback('awaiting', { scopes: ['control'] });
  const b = s.fallback('awaiting', { scopes: ['control'] });
  a.arm(); b.arm();
  await c.advance(500);
  s.dirty('control', { urgency: 'urgent', reason: 'push' });
  await c.advance(999);
  assert.deepEqual(fired, [500], 'the round at 500 ms moved the first fallback round to 1500 ms');
  await c.advance(1);
  assert.deepEqual(fired, [500, 1500]);
  a.disarm();
  await c.advance(2000);
  assert.deepEqual(fired, [500, 1500, 3500], 'still armed by the other registration');
  b.disarm();
  await c.advance(60_000);
  assert.equal(fired.length, 3);
  assert.ok(s.idle);
});

test('a skipped fallback pauses until re-armed', async () => {
  const c = clock(), s = make(c);
  let replaying = true, runs = 0;
  s.own(['control'], async () => { runs++; });
  const fb = s.fallback('awaiting', { scopes: ['control'], skip: () => replaying });
  fb.arm();
  await c.advance(10_000);
  assert.equal(runs, 0);
  assert.ok(s.idle, 'no timer while paused');
  replaying = false;
  fb.arm();
  await c.advance(1000);
  assert.equal(runs, 1);
});

test('tasks run at their time without a round; a cancelled task leaves no timer', async () => {
  const c = clock(), s = make(c);
  let rounds = 0, ran = 0;
  s.own(['checkpoint'], async () => { rounds++; });
  s.dirty('checkpoint', { at: 3000, reason: 'checkpoint-delay', task: () => { ran++; } });
  const cancelled = s.dirty('checkpoint', { at: 5000, task: () => { ran += 10; } });
  cancelled.cancel();
  await c.advance(3000);
  assert.equal(ran, 1);
  assert.equal(rounds, 0, 'a task is not a round');
  await c.advance(10_000);
  assert.equal(ran, 1);
  assert.ok(s.idle);
  assert.deepEqual(s.stats().tasks, { checkpoint: { 'checkpoint-delay': 1 } });
});

test('a mark resolves `done` after the round that ran it; owners of one round share `ctx.once`', async () => {
  const c = clock(), s = make(c);
  let syncs = 0;
  const seen = [];
  const sync = ctx => ctx.once('host-round', async () => { syncs++; return 'result'; });
  s.own(['control', 'admissions'], async (scopes, reasons, ctx) => { seen.push(await sync(ctx)); });
  s.own(['control'], async (scopes, reasons, ctx) => { seen.push(await sync(ctx)); });
  s.own(['mailbox'], async (scopes, reasons, ctx) => { seen.push(await sync(ctx)); });
  const marks = [s.dirty('control', { urgency: 'urgent' }), s.dirty('admissions', { urgency: 'urgent' }), s.dirty('mailbox', { urgency: 'urgent' })];
  let done = false;
  void Promise.all(marks.map(mark => mark.done)).then(() => { done = true; });
  await c.flush();
  assert.equal(done, true);
  assert.equal(syncs, 1, 'one host sync for the critical owners and the same round\'s tail');
  assert.deepEqual(seen, ['result', 'result', 'result']);
  s.dirty('mailbox', { urgency: 'urgent' });
  await c.flush();
  assert.equal(syncs, 2, 'a later round syncs again');
});

test('close resolves pending marks and leaves no timer', async () => {
  const c = clock(), s = make(c);
  const mark = s.dirty('directory', { at: 10_000 });
  let done = false;
  void mark.done.then(() => { done = true; });
  await c.flush();
  assert.equal(c.pending, 1);
  s.close();
  await c.flush();
  assert.equal(done, true);
  assert.equal(c.pending, 0);
});

test('a failure no retry can cure parks its scopes: pushes, fallbacks and reconnects do not wake them', async () => {
  const c = clock(), s = make(c);
  const unsupported = Object.assign(new Error('UNSUPPORTED_REDUCER_RUNTIME: runtime newer than this build'), { code: 'UNSUPPORTED_REDUCER_RUNTIME' });
  assert.ok(isPermanentSyncFailure(unsupported));
  assert.ok(isPermanentSyncFailure(Object.assign(new Error('wrapped'), { cause: unsupported })));
  assert.ok(isPermanentSyncFailure({ code: 'unsupported_reducer_runtime' }));
  assert.ok(!isPermanentSyncFailure(Object.assign(new Error('HTTP_SYNC_FAILED:503'), { code: 'HTTP_SYNC_FAILED' })));
  let rounds = 0;
  s.own(['control'], () => { rounds++; throw unsupported; });
  s.dirty('control', { reason: 'boot', urgency: 'urgent' });
  await c.flush();
  assert.equal(rounds, 1);
  assert.equal(s.backoffOf('control').permanent, 1);
  // A push and a reconnect within the parked window run nothing.
  s.dirty('control', { reason: 'push', urgency: 'urgent' });
  s.resetBackoff();
  await c.advance(14 * 60_000);
  assert.equal(rounds, 1, 'parked for 15 minutes');
  await c.advance(60_000);
  assert.equal(rounds, 2, 'one retry when the park ends');
  await c.advance(29 * 60_000);
  assert.equal(rounds, 2, 'then 30 minutes');
  await c.advance(60_000);
  assert.equal(rounds, 3);
  // An explicit upgrade signal releases the park at once.
  s.resetBackoff({ permanent: true });
  s.dirty('control', { reason: 'upgraded', urgency: 'urgent' });
  await c.flush();
  assert.equal(rounds, 4);
  s.close();
});

test('a reconnect retries at once but keeps the failure count and the host Retry-After', async () => {
  const c = clock(), s = make(c);
  let rounds = 0, retryAfterMs = 0;
  s.own(['control'], () => { rounds++; throw Object.assign(new Error('HTTP_SYNC_FAILED:503'), { retryAfterMs }); });
  s.dirty('control', { reason: 'boot', urgency: 'urgent' });
  await c.flush();
  for (let i = 0; i < 4; i++) { s.resetBackoff(); await c.flush(); }
  assert.equal(rounds, 5);
  assert.equal(s.backoffOf('control').failures, 5, 'reconnects do not reset the count');
  assert.equal(s.backoffOf('control').until, 16_000, 'so the next wait keeps growing');
  retryAfterMs = 120_000;
  s.resetBackoff(); await c.flush();
  assert.equal(rounds, 6);
  s.resetBackoff(); await c.advance(119_000);
  assert.equal(rounds, 6, 'a reconnect never cuts the host Retry-After short');
  s.close();
});
