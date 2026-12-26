import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const compiled = await build({
  entryPoints: [new URL('../src/capabilities.ts', import.meta.url).pathname],
  bundle: true, format: 'iife', globalName: 'Capabilities', platform: 'browser', write: false,
});

interface CapabilityReport {
  capabilities: Record<string, { available?: boolean; active?: boolean | null } | undefined>;
}

function inspectEnvironment() {
  const requested: string[] = [];
  const replies = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  let mediaProbes = 0;
  const context: Record<string, unknown> = {
    window: { isSecureContext: true }, document: {}, screen: {},
    navigator: {
      userAgent: 'fixture', geolocation: {}, bluetooth: {},
      get mediaDevices() { mediaProbes++; return { getUserMedia() { throw Error('no acquisition allowed'); } }; },
      permissions: {
        query({ name }: { name: string }) {
          requested.push(name);
          return new Promise((resolve, reject) => replies.set(name, { resolve, reject }));
        },
      },
    },
  };
  runInNewContext(compiled.outputFiles[0].text, context);
  const Capabilities = context.Capabilities as {
    describeCapabilities(active: string[], filter?: unknown): Promise<CapabilityReport>;
  };
  return { inspect: Capabilities.describeCapabilities, requested, replies, context, get mediaProbes() { return mediaProbes; } };
}

test('empty and unknown filters never probe unrelated APIs or permissions', async () => {
  const env = inspectEnvironment();
  for (const filter of [[], ['unknown', '__proto__', 'constructor']]) {
    const report = await env.inspect([], filter);
    assert.deepEqual(Object.keys(report.capabilities), []);
  }
  const report = await env.inspect([], ['keyboard', 'serial']);
  assert.equal(report.capabilities.keyboard?.available, true);
  assert.equal(report.capabilities.serial?.available, false);
  assert.equal(env.mediaProbes, 0);
  assert.deepEqual(env.requested, []);
  await assert.rejects(env.inspect([], 'camera'), { name: 'TypeError' });
  await assert.rejects(env.inspect([], [1]), { name: 'TypeError' });
});

test('registered kinds activate known capabilities without inventing unknown capability keys', async () => {
  const env = inspectEnvironment();
  const pending = env.inspect(['bluetooth', 'serial', 'custom-loop', 'screen', 'motion'], ['bluetooth', 'serial', 'screen_capture', 'orientation', 'custom-loop']);
  env.replies.get('bluetooth')?.resolve({ state: 'prompt' });
  const report = await pending;
  assert.equal(report.capabilities.bluetooth?.active, true);
  assert.equal(report.capabilities.serial?.active, true);
  assert.equal(report.capabilities.screen_capture?.active, true);
  assert.equal(report.capabilities.orientation?.active, true);
  assert.equal(report.capabilities['custom-loop'], undefined);
  const idle = await env.inspect([], ['serial', 'screen_capture']);
  assert.equal(idle.capabilities.serial?.active, null);
  assert.equal(idle.capabilities.screen_capture?.active, false);
});
