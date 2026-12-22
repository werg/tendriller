import test from 'node:test';
import assert from 'node:assert/strict';
import { watchSignals } from '../lib/session.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

test('watchSignals streams live telemetry signals and stops cleanly on abort', async () => {
  const controller = new AbortController();
  const emitted = [];
  const session = {
    signals: {
      async *subscribe(/** @type {{ topics?: readonly string[], mode?: string, signal?: AbortSignal }} */ { topics, mode, signal }) {
        assert.deepEqual(topics, ['dev/telemetry', 'dev/error', 'dev/health']);
        assert.equal(mode, 'all');
        yield { topic: 'dev/telemetry', authorId: 'peer-1', session: 's1', sentAtMs: 1234, via: /** @type {const} */ ('relay'), payload: { kind: 'error', message: 'boom' } };
        controller.abort();
        if (signal?.aborted) return;
      },
    },
  };
  await watchSignals(fake({ session }), event => emitted.push(event), { signal: controller.signal });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].topic, 'dev/telemetry');
  assert.equal(emitted[0].authorId, 'peer-1');
  // A log signal carries its send time as `sentAtMs`
  assert.equal(emitted[0].issuedAtMs, 1234);
  assert.deepEqual(emitted[0].payload, { kind: 'error', message: 'boom' });
});
