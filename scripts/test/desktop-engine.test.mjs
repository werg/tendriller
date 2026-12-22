// The Desktop's browser preflight (docs/tutorial/templates/desktop/engine-support.mjs): each tiny
// module is valid exactly when the engine has its feature, and a browser that lacks one gets a card
// naming the browsers that work and what it is missing, instead of booting into a crash.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  ENGINE_FEATURES, missingFeatures, NEWER_BROWSERS, showUnsupported, unsupportedText,
} from '../../docs/tutorial/templates/desktop/engine-support.mjs';

// The globals the preflight reads (globalThis's own are not enumerable, so they are listed).
const base = () => ({ WebAssembly, AbortSignal, Promise, crypto: globalThis.crypto });
const MODULE = new URL('../../docs/tutorial/templates/desktop/engine-support.mjs', import.meta.url).href;

test('every feature module is valid Wasm in an engine that has the feature', async () => {
  for (const feature of ENGINE_FEATURES.filter(f => f.wasm)) {
    await WebAssembly.compile(feature.wasm); // throws with the reason if a module is malformed
    assert.equal(WebAssembly.validate(feature.wasm), true, feature.id);
  }
  assert.deepEqual(missingFeatures(), [], 'Node 24 has everything the Desktop needs');
});

test('an engine without exnref is caught by its module alone', () => {
  // V8 with exnref turned off: legacy exceptions remain, as in Safari before 18.4.
  const out = execFileSync(process.execPath, ['--no-experimental-wasm-exnref', '--input-type=module', '-e',
    `const m = await import(${JSON.stringify(MODULE)}); console.log(JSON.stringify(m.missingFeatures().map(f => f.id)))`], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), ['exnref'], 'only exnref is reported missing');
});

test('a stubbed engine reports what it lacks, by name', () => {
  const lacking = new Set([ENGINE_FEATURES.find(f => f.id === 'bulk-memory').wasm]);
  const globals = { ...base(), AbortSignal: {} };
  const missing = missingFeatures(/** @type {any} */ ({ globals, validate: bytes => !lacking.has(bytes) }));
  assert.deepEqual(missing.map(m => m.id), ['bulk-memory', 'abort-signal-any']);
  assert.equal(unsupportedText(missing).title, 'This demo needs a newer browser');
  assert.equal(unsupportedText(missing).lead, `Open it in ${NEWER_BROWSERS}.`);
  // A validate that throws counts as missing, not as a crash.
  assert.ok(missingFeatures({ validate: () => { throw new Error('x'); } }).some(m => m.id === 'exnref'));
});

test('no WebAssembly (Lockdown Mode) and no HTTPS get their own words', () => {
  const noWasm = missingFeatures(/** @type {any} */ ({ globals: { ...base(), WebAssembly: undefined } }));
  assert.deepEqual(noWasm.map(m => m.id), ['webassembly'], 'no WebAssembly is named as such');
  assert.match(unsupportedText(noWasm).lead, /Lockdown Mode/u);
  const http = missingFeatures(/** @type {any} */ ({ globals: { ...base(), crypto: {} } }));
  assert.deepEqual(http.map(m => m.id), ['secure-context']);
  assert.equal(unsupportedText(http).title, 'Open this page over HTTPS');
});

test('the card names the browsers that work and lists what is missing', () => {
  const made = [];
  const el = tag => { const node = { tag, children: [], attrs: {}, style: {}, textContent: '', append(...c) { this.children.push(...c); }, setAttribute(k, v) { this.attrs[k] = v; } }; made.push(node); return node; };
  const doc = { createElement: el, body: el('body') };
  const card = /** @type {any} */ (showUnsupported([{ id: 'exnref', name: 'WebAssembly exception handling (exnref)', why: 'Python uses it' }], /** @type {any} */ (doc)));
  assert.equal(doc.body.children[0], card);
  assert.equal(card.attrs.role, 'alert');
  const text = made.map(n => n.textContent).join('\n');
  assert.match(text, /This demo needs a newer browser/u);
  assert.match(text, /Safari 18\.4 or later, Firefox 131 or later, or Chrome 137 or later/u);
  assert.match(text, /WebAssembly exception handling \(exnref\): Python uses it/u);
});
