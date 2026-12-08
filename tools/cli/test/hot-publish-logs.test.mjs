import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runSessionCommand, watchSignals } from '../lib/session.mjs';

test('watchSignals streams live telemetry signals and stops cleanly on abort', async () => {
  const controller = new AbortController();
  const emitted = [];
  const session = {
    signals: {
      async *subscribe({ topics, mode, signal }) {
        assert.deepEqual(topics, ['dev/telemetry', 'dev/error', 'dev/health']);
        assert.equal(mode, 'all');
        yield { topic: 'dev/telemetry', authorId: 'peer-1', issuedAtMs: 1234, payload: { kind: 'error', message: 'boom' } };
        controller.abort();
        if (signal.aborted) return;
      },
    },
  };
  await watchSignals({ session }, event => emitted.push(event), { signal: controller.signal });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].topic, 'dev/telemetry');
  assert.equal(emitted[0].authorId, 'peer-1');
  assert.deepEqual(emitted[0].payload, { kind: 'error', message: 'boom' });
});
