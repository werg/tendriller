// The primary scene's warm (docs/tutorial/templates/desktop/scene-warm.ts): once per page, when
// idle or on intent, only while the scene can run, and the click waits for one in flight.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSceneWarm } from '../../docs/tutorial/templates/desktop/scene-warm.ts';

const manualIdle = () => {
  const queued: (() => void)[] = [];
  return { idle: (run: () => void) => { queued.push(run); }, flush: () => { for (const run of queued.splice(0)) run(); } };
};

test('intent warms at once; a page that saves data, is hidden or cannot run the scene yet does not warm', async () => {
  let runs = 0;
  let saving = true;
  let hidden = false;
  let ready = false;
  const { idle, flush } = manualIdle();
  const warm = createSceneWarm({
    warm: async () => { runs++; },
    idle,
    savesData: () => saving,
    isHidden: () => hidden,
    ready: () => ready,
  });
  warm.now();
  saving = false;
  hidden = true;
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
  const gate = Promise.withResolvers<void>();
  const errors: string[] = [];
  const warm = createSceneWarm({
    warm: () => gate.promise,
    waitMs: 20,
    onError: error => errors.push((error as Error).message),
  });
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
