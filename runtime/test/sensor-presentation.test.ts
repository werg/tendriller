import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const compiled = await build({
  entryPoints: [new URL('../src/utility.ts', import.meta.url).pathname],
  bundle: true, platform: 'browser', format: 'iife', globalName: 'Utility', write: false,
});
// A browser global the utility's modules use at load (the conversation relay's byte budget)
const context: Record<string, unknown> = { TextEncoder };
runInNewContext(compiled.outputFiles[0].text, context);
const summary = (context.Utility as {
  sensorSummary(input: { active: string[]; pending: string[]; resources?: Array<{ id: string; kind: string; label: string; state: string }> }): {
    message: string; visible: boolean; canStop: boolean;
  };
}).sensorSummary;

test('custom resources do not hide independently active or pending core sensors of the same kind', () => {
  const pendingCustom = summary({
    active: ['camera'],
    pending: ['camera'],
    resources: [{ id: '1', kind: 'camera', label: 'Document scan', state: 'pending' }],
  });
  assert.match(pendingCustom.message, /Camera active/);
  assert.match(pendingCustom.message, /Document scan request pending/);
  assert.equal(pendingCustom.canStop, true);

  const activeCustom = summary({
    active: ['microphone'],
    pending: ['microphone'],
    resources: [{ id: '1', kind: 'microphone', label: 'Clip recorder', state: 'active' }],
  });
  assert.match(activeCustom.message, /Microphone request pending/);
  assert.match(activeCustom.message, /Clip recorder active/);
});

test('asynchronous and failed cleanup stays visible with local labels without pretending shutdown completed', () => {
  for (const [state, phrase] of [['stopping', 'stopping'], ['failed', 'failed']] as const) {
    const current = summary({
      active: [],
      pending: [],
      resources: [{ id: '1', kind: 'usb', label: '<Bench meter>', state }],
    });
    assert.equal(current.message, '<Bench meter> ' + phrase);
    assert.equal(current.visible, true);
    assert.equal(current.canStop, true, 'an authored stopping/failed phase must still allow global cancellation');
  }
  const empty = summary({ active: [], pending: [] });
  assert.equal(empty.visible, false);
  assert.equal(empty.canStop, false);
});
