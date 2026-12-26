import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryProblem } from '../../docs/tutorial/templates/desktop/saving-status.ts';

test('an input whose delivery is unknown reads as plain words with a retry, other statuses keep their own text', () => {
  const problem = deliveryProblem({ phase: 'conflict', receiptUnknown: true, text: 'Receipt unknown · retry delivery' });
  assert.ok(problem);
  assert.equal(problem.text, 'Not saved yet · Retry');
  assert.doesNotMatch(problem.text + problem.title, /receipt|confirm|ledger|log/iu);
  assert.equal(deliveryProblem({ phase: 'conflict', refused: true, text: 'Terminal input refused · check the prompt' }), null);
  assert.equal(deliveryProblem({ phase: 'idle', awaitingConfirmation: true }), null);
  assert.equal(deliveryProblem(null), null);
});
