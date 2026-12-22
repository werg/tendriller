import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fake } from './helpers/fake.mjs';

// The kit names the core package as a page resolves it.
registerHooks({ resolve: (specifier, context, next) => specifier === '@tendriller/core/upstream'
  ? { url: new URL('../../session/upstream.mjs', import.meta.url).href, shortCircuit: true } : next(specifier, context) });
const { mountUpgradePreviewBar } = await import('../../docs/tutorial/shared/helpers/upstream-upgrade.mjs');

// Enough of the DOM for `el`: a node keeps what it is handed, as given.
class FakeNode {
  /** @type {unknown[]} */ children = [];
  dataset = {}; style = {}; className = '';
  append(/** @type {unknown[]} */ ...items) { this.children.push(...items); }
  prepend(/** @type {unknown[]} */ ...items) { this.children.unshift(...items); }
  replaceChildren(/** @type {unknown[]} */ ...items) { this.children = items; }
  setAttribute() {}
  addEventListener() {}
  remove() {}
}
const node = () => new FakeNode();

test('a preview with no commits and no changed files shows no "null"', async t => {
  const globals = { Node: FakeNode, document: { createElement: node, createElementNS: node, createTextNode: node } };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => { for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name); });

  const container = node();
  const bar = mountUpgradePreviewBar(/** @type {HTMLElement} the stand-in node above */ (/** @type {object} */ (container)), {
    session: fake({}), branch: 'upgrade-upstream', pageBaseUrl: 'https://page.test/',
  });
  await bar.refresh?.();
  const [region] = /** @type {FakeNode[]} */ (container.children);
  assert.equal(region.children.length, 3);
  assert.equal(region.children.includes(null), false);
});
