import { setTimeout as delay } from 'node:timers/promises';

// Poll asynchronous browser/RPC reads in Node. Playwright's waitForFunction
// treats a returned Promise as truthy before its boolean result is available.
export async function waitFor(predicate, label, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('A positive wait deadline is required');
  const deadline = performance.now() + timeoutMs;
  const expired = () => Error(`Timed out after ${timeoutMs} ms: ${label}`);
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw expired();
    let timer;
    let value;
    try {
      // Bound the in-flight RPC too; a predicate that never answers must not
      // turn this polling deadline into an unbounded await.
      value = await Promise.race([
        Promise.resolve().then(predicate),
        new Promise((_, reject) => { timer = setTimeout(() => reject(expired()), remaining); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    // A slow true can resolve before an overdue timer gets its event-loop turn.
    if (performance.now() >= deadline) throw expired();
    if (value) return value;
    await delay(Math.min(20, deadline - performance.now()));
  }
}
