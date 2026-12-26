import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const compiled = await build({
  entryPoints: [new URL('../src/wake-lock.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'WakeLock', platform: 'browser', write: false,
});

interface FakeSentinel extends EventTarget {
  released: boolean;
  releaseCalls: number;
  release(): Promise<void>;
}

function harness({ supported = true, deferRequest = false } = {}) {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const registrations: Array<{ kind: string; state: string; unregistered: boolean; stopCalls: number }> = [];
  const stoppedListeners = new Set<() => void>();
  const sentinels: FakeSentinel[] = [];
  let pendingResolve: (() => void) | null = null;

  const makeSentinel = (): FakeSentinel => {
    const s = Object.assign(new EventTarget(), {
      released: false,
      releaseCalls: 0,
      async release() {
        this.releaseCalls++;
        if (this.released) return;
        this.released = true;
        s.dispatchEvent(new Event('release'));
      },
    });
    sentinels.push(s);
    return s;
  };

  const navigator = supported ? {
    wakeLock: {
      request(type: string) {
        assert.equal(type, 'screen');
        if (deferRequest) {
          return new Promise<FakeSentinel>(resolve => { pendingResolve = () => resolve(makeSentinel()); });
        }
        return Promise.resolve(makeSentinel());
      },
    },
  } : {};

  const ctx: Record<string, unknown> = { navigator, document: doc, EventTarget, Event, Promise, AbortController };
  runInNewContext(compiled.outputFiles[0].text, ctx);
  const loaded = ctx as typeof ctx & { WakeLock: typeof import('../src/wake-lock.ts') };

  const register = (opts: { kind: string; state?: string; stop(): unknown }) => {
    const ac = new AbortController();
    const rec = { ...opts, state: opts.state ?? 'pending', unregistered: false, stopCalls: 0 };
    registrations.push(rec);
    return {
      signal: ac.signal,
      setState(state: string) { if (!ac.signal.aborted) rec.state = state; },
      unregister() {
        if (rec.unregistered) return;
        rec.unregistered = true;
        ac.abort();
        rec.stopCalls++;
        void opts.stop();
      },
    };
  };
  const onStopped = (fn: () => void) => { stoppedListeners.add(fn); return () => stoppedListeners.delete(fn); };
  const emitStopped = () => { for (const fn of [...stoppedListeners]) fn(); };
  return {
    createWakeLockLease: (opts?: Record<string, unknown>) =>
      loaded.WakeLock.createWakeLockLease(register as unknown as Parameters<typeof loaded.WakeLock.createWakeLockLease>[0], onStopped, opts),
    doc, registrations, sentinels, emitStopped, resolvePending: () => pendingResolve?.(),
  };
}

test('createWakeLockLease registers wake_lock sensor, releases on stop, and re-acquires when autoReacquire is true', async () => {
  const h = harness({ supported: true });
  const lease = await h.createWakeLockLease({ label: 'Dashboard awake', autoReacquire: true });
  assert.equal(lease.supported, true);
  assert.equal(lease.active, true);
  assert.equal(h.registrations.length, 1);
  assert.equal(h.registrations[0].kind, 'wake_lock');
  assert.equal(h.registrations[0].state, 'active');

  h.doc.visibilityState = 'hidden';
  h.doc.dispatchEvent(new Event('visibilitychange'));
  await Promise.resolve();
  assert.equal(lease.active, false);
  assert.equal(h.sentinels[0].released, true);

  h.doc.visibilityState = 'visible';
  h.doc.dispatchEvent(new Event('visibilitychange'));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h.sentinels.length, 2);
  assert.equal(lease.active, true);

  h.emitStopped();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(lease.active, false);
  assert.equal(h.sentinels[1].released, true);
});

test('createWakeLockLease releases a deferred sentinel if cancelled before grant resolves', async () => {
  const h = harness({ supported: true, deferRequest: true });
  const pendingLease = h.createWakeLockLease({ label: 'Hands-free' });
  h.emitStopped();
  h.resolvePending();
  const lease = await pendingLease;
  await new Promise(r => setTimeout(r, 10));
  assert.equal(lease.active, false);
  assert.equal(h.sentinels[0].released, true);
});
