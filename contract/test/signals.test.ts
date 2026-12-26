import test from 'node:test';
import assert from 'node:assert/strict';
import { fake } from '../../scripts/test/helpers/fake.ts';
import { createSignalBinding } from '../signals.ts';

test('a signal with no implementation is refused and never replayed; a failed send reaches the caller once, with its cancellation', async () => {
  const binding = createSignalBinding();
  const signal = new AbortController().signal;
  const sent: (AbortSignal | undefined)[] = [];
  await assert.rejects(binding.send('typing', true), { code: 'signal_unavailable' });
  binding.install(fake({
    async send(_topic: string, _payload: unknown, options: { signal?: AbortSignal } = {}) {
      sent.push(options.signal);
      throw Error('route closed');
    },
    async *subscribe() {},
  }));
  assert.deepEqual(sent, []);
  await assert.rejects(binding.send('typing', true, { signal }), /route closed/);
  assert.deepEqual(sent, [signal]);
});
