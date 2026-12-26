import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

// Keep the real kernel and capability observer. Substitute only the connection,
// push setup and sensor source so permission replies and browser signals can race.
const compiled = await build({
  entryPoints: [new URL('../src/kernel.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Kernel', platform: 'browser', write: false,
  plugins: [{
    name: 'kernel-fixtures',
    setup(buildCtx) {
      buildCtx.onLoad({ filter: /\/runtime\/src\/(core|sensors)\.ts$/ }, ({ path }) => ({
        loader: 'js',
        contents: path.endsWith('/core.ts')
          ? 'export const createCore = () => globalThis.fixture.core;'
          : 'export const installSensorWrappers = () => globalThis.fixture.tracker;',
      }));
    },
  }],
});
const settle = async (): Promise<void> => { for (let i = 0; i < 200; i++) await Promise.resolve(); };

interface KernelRuntime {
  sensors: { status(): { active: string[]; pending: string[] } };
  capabilities(filter: string[]): Promise<{ capabilities: Record<string, unknown> }>;
  on(event: string, fn: (payload: { count: number }) => void): void;
}

async function environment() {
  const listeners = new Map<string, Set<(value: unknown) => void>>();
  const sensorListeners = new Set<() => void>();
  const reports: boolean[] = [];
  const sensorReports: Array<{ active: string[]; pending: string[] }> = [];
  const sensorUsage: unknown[] = [];
  const timers = new Map<number, () => void>();
  let active: string[] = [];
  let pending: string[] = [];
  let timerId = 0;
  let pendingCamera: Promise<unknown> | undefined;
  const bus = {
    on(type: string, fn: (value: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
      return () => { listeners.get(type)?.delete(fn); };
    },
    emit(type: string, value: unknown) { for (const fn of listeners.get(type) || []) fn(value); },
  };
  bus.on('capabilities', report => reports.push((report as { capabilities: { camera: { active: boolean } } }).capabilities.camera.active));
  bus.on('sensors', status => {
    const s = status as { active: string[]; pending: string[] };
    sensorReports.push({ active: [...s.active], pending: [...s.pending] });
  });
  const win = Object.assign(new EventTarget(), { isSecureContext: true });
  const mediaDevices = Object.assign(new EventTarget(), { getUserMedia() { throw Error('must not request media'); } });
  const makeStatus = () => Object.assign(new EventTarget(), { state: 'granted' });
  const context: Record<string, unknown> = {
    URL, AbortController, AbortSignal, window: win, document: {}, screen: {}, location: new URL('https://fixture.test/page/'),
    navigator: {
      userAgent: 'Fixture', mediaDevices,
      permissions: {
        query({ name }: { name: string }) {
          if (name === 'camera' && pendingCamera) { const reply = pendingCamera; pendingCamera = undefined; return reply; }
          return Promise.resolve(makeStatus());
        },
      },
    },
    setTimeout(fn: () => void) { const id = ++timerId; timers.set(id, fn); return id; },
    clearTimeout(id: number) { timers.delete(id); },
    fixture: {
      core: { bus, raw(frame: unknown) { sensorUsage.push(frame); } },
      tracker: {
        status: () => ({ active: [...active], pending: [...pending] }),
        onChange(fn: () => void) { sensorListeners.add(fn); return () => sensorListeners.delete(fn); },
        stopAll() { const count = active.length + pending.length; active = []; pending = []; return count; },
      },
    },
  };
  runInNewContext(compiled.outputFiles[0].text, context);
  const Kernel = context.Kernel as { startRuntime(config: Record<string, unknown>): KernelRuntime };
  const runtime = Kernel.startRuntime({
    id: 'page', base: '/page/', version: 0, documentPath: null,
    application: { id: '12'.repeat(32) },
  });
  await settle();
  const flushTimers = () => { for (const [id, fn] of timers) { timers.delete(id); fn(); } };
  return {
    reports, sensorReports, sensorUsage, runtime,
    deferCamera() { let resolve!: (value: unknown) => void; pendingCamera = new Promise(done => { resolve = done; }); return () => resolve(makeStatus()); },
    sensors(value: string[]) { active = value; for (const fn of sensorListeners) fn(); },
    pending(value: string[]) { pending = value; for (const fn of sensorListeners) fn(); },
    flushTimers,
    hide() { win.dispatchEvent(new Event('pagehide')); },
  };
}

test('a slow sensor capability reply cannot overwrite a newer sensor report', async () => {
  const env = await environment(), release = env.deferCamera();
  env.sensors(['camera']);
  assert.deepEqual(env.sensorReports, [{ active: ['camera'], pending: [] }], 'sensor indicators must update before permission queries settle');
  env.flushTimers();
  env.sensors([]); env.flushTimers(); await settle();
  assert.deepEqual(env.reports, [false]);
  release(); await settle();
  assert.deepEqual(env.reports, [false]);
});

test('pending sensor snapshots reach subscribers without claiming active capture to the service', async () => {
  const env = await environment();
  env.pending(['camera']);
  assert.deepEqual(env.runtime.sensors.status(), { active: [], pending: ['camera'] });
  assert.deepEqual(env.sensorReports, [{ active: [], pending: ['camera'] }]);
  assert.deepEqual(env.sensorUsage, []);
  env.flushTimers(); await settle();
  assert.deepEqual(env.reports, [false]);
});

test('runtime forwards capability filters and pagehide synchronously stops active resources', async () => {
  const env = await environment();
  const report = await env.runtime.capabilities(['camera']);
  assert.deepEqual(Object.keys(report.capabilities), ['camera']);
  const stopped: number[] = [];
  env.runtime.on('sensors_stopped', event => stopped.push(event.count));
  env.sensors(['camera']); env.pending(['location']);
  env.hide();
  assert.deepEqual(env.runtime.sensors.status(), { active: [], pending: [] });
  assert.deepEqual(stopped, [2]);
});
