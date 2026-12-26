// The Desktop's browser preflight (docs/tutorial/templates/desktop/engine-support.ts): its feature
// probes are valid Wasm, and a browser that lacks a feature gets a card instead of a crash.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENGINE_FEATURES, missingFeatures, showUnsupported, type EngineFeature,
} from '../../docs/tutorial/templates/desktop/engine-support.ts';
import { fake } from './helpers/fake.ts';

interface FakeNode {
  children: unknown[];
  style: Record<string, string>;
  append(...c: unknown[]): void;
  setAttribute(): void;
}

test('every feature module is valid Wasm in an engine that has the feature', async () => {
  for (const feature of ENGINE_FEATURES.filter((f): f is EngineFeature & { wasm: Uint8Array<ArrayBuffer> } => Boolean(f.wasm))) {
    await WebAssembly.compile(feature.wasm); // throws with the reason if a module is malformed
    assert.equal(WebAssembly.validate(feature.wasm), true, feature.id);
  }
  assert.deepEqual(missingFeatures(), [], 'Node 24 has everything the Desktop needs');
});

test('a browser that lacks a feature is told so instead of booting', () => {
  const missing = missingFeatures({ validate: () => { throw new Error('x'); } });
  assert.ok(missing.some(m => m.id === 'exnref'));
  const node = (): FakeNode => ({ children: [], style: {}, append(...c) { this.children.push(...c); }, setAttribute() {} });
  const doc = { createElement: node, body: node() };
  showUnsupported(missing, fake(doc));
  assert.equal(doc.body.children.length, 1);
});
