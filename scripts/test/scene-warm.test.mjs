// The primary scene's warm (docs/tutorial/templates/desktop/scene-warm.mjs): once per page, when
// idle or on intent, only while the scene can run, and the click waits for one in flight.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSceneWarm } from '../../docs/tutorial/templates/desktop/scene-warm.mjs';

const manualIdle = () => {
  const queued = [];
  return { idle: run => queued.push(run), flush: () => { for (const run of queued.splice(0)) run(); } };
};

test('the scene warms once when the desktop is idle, and intent after that changes nothing', async () => {
  const { idle, flush } = manualIdle();
  let runs = 0;
  const warm = createSceneWarm({ warm: async () => { runs++; }, idle });
  warm.whenIdle();
  warm.whenIdle();
  assert.equal(warm.state, 'scheduled');
  assert.equal(runs, 0, 'nothing runs before the desktop is idle');
  flush();
  assert.equal(warm.state, 'warming');
  await warm.settled();
  assert.equal(warm.state, 'done');
  warm.now();
  warm.whenIdle();
  flush();
  await warm.settled();
  assert.equal(runs, 1);
});

test('intent warms at once; a page that saves data, is hidden or cannot run the scene yet does not warm', async () => {
  let runs = 0, saving = true, hidden = false, ready = false;
  const { idle, flush } = manualIdle();
  const warm = createSceneWarm({ warm: async () => { runs++; }, idle,
    savesData: () => saving, isHidden: () => hidden, ready: () => ready });
  warm.now();
  saving = false; hidden = true;
  warm.now();
  hidden = false;
  warm.whenIdle();
  flush();
  assert.equal(runs, 0);
  assert.equal(warm.state, 'cold', 'an idle warm that could not run may be scheduled again');
  ready = true;
  warm.now();
  await warm.settled();
  assert.equal(runs, 1);
});

test('the click waits for a warm in flight, at most waitMs, and a failed warm is not retried', async () => {
  const gate = Promise.withResolvers();
  const errors = [];
  const warm = createSceneWarm({ warm: () => gate.promise, waitMs: 20, onError: error => errors.push(/** @type {Error} */ (error).message) });
  warm.now();
  const started = Date.now();
  await warm.settled();
  assert.ok(Date.now() - started >= 15, 'a hung warm holds the click for waitMs only');
  assert.equal(warm.state, 'warming');
  let waited = false;
  const click = warm.settled().then(() => { waited = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(waited, false, 'the click waits while the warm runs');
  gate.reject(new Error('host unreachable'));
  await click;
  assert.deepEqual(errors, ['host unreachable']);
  assert.equal(warm.state, 'done');
  warm.now();
  assert.equal(warm.state, 'done', 'not retried');
  await warm.settled();
});

test('a warm yields to anything else the person opens: aborted at once, quiet for quietMs, then warmed again when idle', async () => {
  const { idle, flush } = manualIdle();
  let clock = 0;
  const timers = [];
  const signals = [];
  let finish = null;
  const warm = createSceneWarm({
    warm: signal => {
      signals.push(signal);
      const run = Promise.withResolvers();
      finish = run.resolve;
      signal.addEventListener('abort', () => run.reject(signal.reason), { once: true });
      return run.promise;
    },
    idle, quietMs: 10_000, clock: () => clock, later: (run, ms) => timers.push({ run, at: clock + ms }),
    onError: error => { throw error; },
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  warm.whenIdle();
  flush();
  await tick();
  assert.equal(warm.state, 'warming');
  assert.equal(signals.length, 1);
  // The person opens an app: the warm in flight is aborted, not reported as a failure
  warm.yieldTo();
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[0].reason.name, 'AbortError');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warm.state, 'scheduled', 'a yielded warm is not done: it waits for the desktop to be quiet');
  assert.equal(signals.length, 1, 'and does not start again while the person\'s app is starting');
  flush();
  assert.equal(signals.length, 1);
  // Past the quiet period, the next idle moment warms again
  clock = timers.at(-1).at;
  timers.at(-1).run();
  flush();
  await tick();
  assert.equal(warm.state, 'warming');
  assert.equal(signals.length, 2);
  // Intent on the scene's own button warms at once even while quiet; the click waits for it
  warm.yieldTo();
  await new Promise(resolve => setImmediate(resolve));
  warm.now();
  await tick();
  assert.equal(signals.length, 3, 'intent warms during the quiet period');
  let clicked = false;
  const click = warm.settled().then(() => { clicked = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clicked, false, 'the click waits for the warm it asked for');
  finish();
  await click;
  assert.equal(warm.state, 'done');
});

test('after the click no warm starts: a warm the click stopped waiting for and then yielded is not run again', async () => {
  const { idle, flush } = manualIdle();
  const timers = [];
  let runs = 0;
  const warm = createSceneWarm({
    warm: signal => { runs++; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); },
    idle, waitMs: 5, clock: () => 0, later: (run, ms) => timers.push({ run, ms }),
  });
  warm.now();
  await warm.settled(); // the click, after waitMs
  warm.yieldTo(); // the click's own terminal opens
  await new Promise(resolve => setImmediate(resolve));
  for (const { run } of timers.splice(0)) run();
  flush();
  warm.whenIdle();
  flush();
  assert.equal(runs, 1);
  assert.equal(warm.state, 'done');
});

test('the fork scene\'s warm is the click\'s operation: the program\'s copy and the terminal job that runs it', async () => {
  const { REPORT_COMMAND, REPORT_PATH, REPORT_SCRIPT, forkSceneUpdates } = await import('../../docs/tutorial/templates/desktop/desktop-scenes.mjs');
  const { terminalJobUpdates } = await import('../../docs/tutorial/shared/helpers/proc-operation.mjs');
  const { foregroundArgv, processTreeTopic } = await import('@chronolog/wasm-os/jobs');
  const pid = 'scene-warm-1';
  const tty = { cols: 80, rows: 24 };
  const updates = forkSceneUpdates({ pid, procTopic: processTreeTopic(pid), osTopic: 'os/desktop', tty, jobUpdates: terminalJobUpdates, argvOf: foregroundArgv });
  assert.deepEqual(updates[0], { topic: 'vfs', command: 'writeFile',
    input: { command: 'writeFile', arguments: { path: REPORT_PATH, text: REPORT_SCRIPT, mediaType: 'text/x-python' } } });
  // What a private terminal submits for REPORT_COMMAND typed at its first prompt (shell-window.mjs startJob)
  const click = terminalJobUpdates(({ topic: 'os/desktop', procTopic: processTreeTopic(pid), pid, argv: foregroundArgv(REPORT_COMMAND), cwd: '/mnt/shared', tty }));
  assert.deepEqual(updates.slice(1), click);
  assert.deepEqual(foregroundArgv(REPORT_COMMAND), ['python', '/mnt/shared/demo/session.py']);
});
