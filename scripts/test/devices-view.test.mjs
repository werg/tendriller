import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The kit names the core package as a page resolves it.
registerHooks({ resolve: (specifier, context, next) => specifier === '@tendriller/core/home-link'
  ? { url: new URL('../../session/home-link.mjs', import.meta.url).href, shortCircuit: true } : next(specifier, context) });
const { mountDevices } = await import('../../docs/tutorial/shared/helpers/devices-view.mjs');

// Enough of the DOM to mount the view and read back what it shows.
class FakeNode {
  /** @type {any[]} */ children = [];
  dataset = /** @type {Record<string, string>} */ ({});
  style = { setProperty() {} }; className = ''; textContent = ''; value = ''; id = '';
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  /** @type {any[]} */ options = [];
  append(/** @type {any[]} */ ...items) { this.children.push(...items); }
  prepend(/** @type {any[]} */ ...items) { this.children.unshift(...items); }
  replaceChildren(/** @type {any[]} */ ...items) { this.children = items; }
  replaceWith() {}
  setAttribute() {}
  addEventListener() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  contains() { return false; }
  remove() {}
  /** @returns {string} */
  text() { return [this.textContent, ...this.children.map(child => typeof child === 'string' ? child : child.text())].join(' '); }
}
const node = () => new FakeNode();

const member = (/** @type {object} */ fields) => ({ publicKey: 'a'.repeat(64), self: false, subject: 'device', label: 'Ada', accountId: 'acct-ada',
  administrator: false, writer: true, via: 'account', scopes: [], ...fields });

test('an administrator can remove every device of another account, and sees an administrator invite as one', async t => {
  const head = node();
  const globals = {
    Node: FakeNode, location: { href: 'https://page.test/', hash: '', hostname: 'page.test' },
    document: { createElement: node, createElementNS: node, createTextNode: node, getElementById: () => null,
      querySelector: () => null, head, documentElement: node(), body: node(), activeElement: null },
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => { for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name); });

  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [member({ publicKey: 'b'.repeat(64), self: true, label: 'Me', accountId: 'acct-me', administrator: true }), member({})],
    invites: [{ inviteId: 'i1', role: 'administrator', maxUses: 1, redemptions: 0, expiresAtMs: Date.now() + 60_000, revoked: false,
      expired: false, binding: { kind: 'open', max: 1 }, carriesKeys: false }],
    pending: [], notices: [], keyrings: [], stuck: null, access: 'private', ownerGrant: { administrator: true } };
  const root = node();
  const view = mountDevices({ root: /** @type {any} */ (root), session: /** @type {any} */ ({ extensions: { call: async () => state } }) });
  await new Promise(resolve => setImmediate(resolve));
  t.after(() => view.close());

  assert.match(root.text(), /Remove all their devices/);
  assert.match(root.text(), /Administrator · used 0 of 1/);
});
