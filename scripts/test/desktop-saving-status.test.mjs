import assert from 'node:assert/strict';
import test from 'node:test';
import { SLOW_CONFIRM_MS, deliveryProblem, slowConfirmation } from '../../docs/tutorial/templates/desktop/saving-status.mjs';
import { fake } from './helpers/fake.mjs';

function fakeTimers() {
  let now = 0, next = 1;
  const timers = new Map();
  return {
    setTimer: (fn, ms) => { const id = next++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: id => timers.delete(id),
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); }
    },
    get pending() { return timers.size; },
  };
}

test('a window shows nothing while the shared log confirms quickly, and "Saving…" only once it is slow', () => {
  const clock = fakeTimers();
  const changes = [];
  const saving = slowConfirmation(shown => changes.push(shown), (fake(clock)));

  // Confirmed within the delay: nothing ever shows
  saving.update(true);
  clock.advance(SLOW_CONFIRM_MS - 1);
  saving.update(true);
  saving.update(false);
  clock.advance(SLOW_CONFIRM_MS);
  assert.deepEqual(changes, []);
  assert.equal(clock.pending, 0);

  // Still confirming after the delay: "Saving…" shows once, and goes when confirmed
  saving.update(true);
  clock.advance(SLOW_CONFIRM_MS - 1);
  saving.update(true);
  assert.deepEqual(changes, [], 'a repeated status does not restart or shorten the delay');
  clock.advance(1);
  assert.deepEqual(changes, [true]);
  assert.equal(saving.shown, true);
  saving.update(true);
  saving.update(false);
  assert.deepEqual(changes, [true, false]);

  // A closed window's pending timer never fires
  saving.update(true);
  saving.dispose();
  clock.advance(SLOW_CONFIRM_MS * 2);
  assert.deepEqual(changes, [true, false]);
});

test('an input whose delivery is unknown reads as plain words with a retry, other statuses keep their own text', () => {
  const problem = deliveryProblem({ phase: 'conflict', receiptUnknown: true, text: 'Receipt unknown · retry delivery' });
  assert.equal(problem.text, 'Not saved yet · Retry');
  assert.doesNotMatch(problem.text + problem.title, /receipt|confirm|ledger|log/iu);
  assert.equal(deliveryProblem({ phase: 'conflict', refused: true, text: 'Terminal input refused · check the prompt' }), null);
  assert.equal(deliveryProblem({ phase: 'idle', awaitingConfirmation: true }), null);
  assert.equal(deliveryProblem(null), null);
});
