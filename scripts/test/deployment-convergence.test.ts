import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deploymentConvergence, servedBytes } from '../deployment-convergence.ts';

test('a rolling old Worker is not accepted, but propagation can finish within a bounded deploy check', async () => {
  let calls = 0;
  const waits: number[] = [];
  const value = await deploymentConvergence(
    async () => { if (++calls < 4) throw Error('old source'); return { source: 'qualified' }; },
    { wait: async ms => { waits.push(ms); } },
  );
  assert.deepEqual(value, { source: 'qualified' });
  assert.equal(calls, 4);
  assert.deepEqual(waits, [2000, 2000, 2000]);
});

test('persistent identity mismatch fails closed after its exact attempt budget', async () => {
  let calls = 0, waits = 0;
  await assert.rejects(
    deploymentConvergence(
      async () => { calls++; throw Error('wrong composition'); },
      { attempts: 3, wait: async () => { waits++; } },
    ),
    /wrong composition/,
  );
  assert.equal(calls, 3);
  assert.equal(waits, 2);
});

test('a platform manifest the edge still holds from the release before is waited out, and no other bytes pass', async () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const read = (served: string[]) => async () => new TextEncoder().encode(served.length > 1 ? served.shift()! : served[0]!);
  // max-age=60 at the edge: thirty reads of the old copy are a full minute of it
  const bytes = await servedBytes(read([...Array<string>(30).fill('old'), 'new']), sha('new'), { wait: async () => {} });
  assert.equal(new TextDecoder().decode(bytes), 'new');
  let reads = 0;
  await assert.rejects(servedBytes(async () => { reads++; return new TextEncoder().encode('old'); }, sha('new'), { wait: async () => {} }),
    new RegExp(`SHA-256 mismatch: expected ${sha('new')}, got ${sha('old')}`));
  assert.equal(reads, 48);
});
