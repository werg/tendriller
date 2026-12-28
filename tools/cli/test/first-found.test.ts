import assert from 'node:assert/strict';
import test from 'node:test';
import { firstFound } from '../lib/session.ts';

/** A session whose notices reach only who is subscribed when they are sent, as a page owner's do. */
function session() {
  const listeners = new Set<() => void>();
  return {
    tell: () => { for (const listener of listeners) listener(); },
    status: {},
    signal: new AbortController().signal,
    changes({ signal }: { signal: AbortSignal }) {
      return {
        async *[Symbol.asyncIterator]() {
          let pending = 0, wake = () => {};
          const listener = () => { pending++; wake(); };
          const end = () => wake();
          listeners.add(listener);
          signal.addEventListener('abort', end, { once: true });
          try {
            while (!signal.aborted) {
              if (!pending) await new Promise<void>(resolve => { wake = resolve; });
              if (pending) { pending--; yield { kind: 'materialized' }; }
            }
          } finally { listeners.delete(listener); }
        },
      };
    },
  };
}
type Attached = Parameters<typeof firstFound>[0];

test('a change that arrives while the page is being read is read again, not waited for', async () => {
  const owner = session();
  let written = false;
  const found = await firstFound(owner as unknown as Attached, async () => {
    if (written) return 'the message';
    written = true;
    owner.tell(); // lands after this read took its snapshot
    return null;
  }, AbortSignal.timeout(1_000));
  assert.equal(found, 'the message');
});

test('with nothing to find the waiting ends at its deadline', async () => {
  // The deadline's own timer does not hold the process open
  const alive = setTimeout(() => {}, 5_000);
  try {
    assert.equal(await firstFound(session() as unknown as Attached, async () => null, AbortSignal.timeout(50)), null);
  } finally { clearTimeout(alive); }
});
