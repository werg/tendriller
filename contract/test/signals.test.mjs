import test from 'node:test';
import assert from 'node:assert/strict';
import { fake } from '../../scripts/test/helpers/fake.mjs';
import { createSignalBinding } from '../signals.mjs';

test('a signal with no implementation is refused and never replayed; a failed send reaches the caller once, with its cancellation', async () => {
  const binding = createSignalBinding(), signal = new AbortController().signal, sent = [];
  await assert.rejects(binding.send('typing', true), { code: 'signal_unavailable' });
  binding.install(fake({ async send(_topic, _payload, options) { sent.push(options.signal); throw Error('route closed'); }, async *subscribe() {} }));
  assert.deepEqual(sent, []);
  await assert.rejects(binding.send('typing', true, { signal }), /route closed/);
  assert.deepEqual(sent, [signal]);
});
