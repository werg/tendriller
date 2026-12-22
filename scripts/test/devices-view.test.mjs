import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fake } from './helpers/fake.mjs';

// The kit names the core package as a page resolves it.
registerHooks({ resolve: (specifier, context, next) => specifier === '@tendriller/core/home-link'
  ? { url: new URL('../../session/home-link.mjs', import.meta.url).href, shortCircuit: true } : next(specifier, context) });
const { mountDevices } = await import('../../docs/tutorial/shared/helpers/devices-view.mjs');

// Enough of the DOM to mount the view and read back what it shows.
class FakeNode {
  children = [];
  dataset = /** @type {Record<string, string>} */ ({});
  style = { setProperty() {} }; className = ''; textContent = ''; value = ''; id = '';
  classList = { add() {}, remove() {}, toggle: () => false, contains: () => false };
  options = [];
  append(...items) { this.children.push(...items); }
  prepend(...items) { this.children.unshift(...items); }
  replaceChildren(...items) { this.children = items; }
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

/** Mounts the view over a fixed admission state. @param {import('node:test').TestContext} t @param {object} state */
async function mounted(t, state) {
  const head = node();
  const globals = {
    Node: FakeNode, location: { href: 'https://page.test/', hash: '', hostname: 'page.test' },
    document: { createElement: node, createElementNS: node, createTextNode: node, getElementById: () => null,
      querySelector: () => null, head, documentElement: node(), body: node(), activeElement: null },
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => { for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name); });
  const root = node();
  const view = mountDevices({ root: /** @type {any} any: a deliberately partial DOM */ (root), session: fake({ extensions: { call: async () => state } }) });
  await new Promise(resolve => setImmediate(resolve));
  t.after(() => view.close());
  return root;
}

test('an administrator can remove every device of another account, and sees an administrator invite as one', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [member({ publicKey: 'b'.repeat(64), self: true, label: 'Me', accountId: 'acct-me', administrator: true }), member({})],
    invites: [{ inviteId: 'i1', role: 'administrator', maxUses: 1, redemptions: 0, expiresAtMs: Date.now() + 60_000, revoked: false,
      expired: false, binding: { kind: 'open', max: 1 }, carriesKeys: false }],
    pending: [], notices: [], keyrings: [], access: 'private', ownerGrant: { administrator: true } };
  const root = await mounted(t, state);

  assert.match(root.text(), /Remove all their devices/);
  assert.match(root.text(), /Administrator · used 0 of 1/);
});

test('the card that lets a waiting computer in shows on a private page, and on an open one only to a device that asked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const shows = async (/** @type {string} */ phase, /** @type {string} */ access) => {
    const root = await mounted(t, { phase, access, publicKey: 'b'.repeat(64), subject: 'device', administrator: false, canAdmit: false,
      members: [], invites: [], pending: [], notices: [], keyrings: [] });
    t.mock.timers.tick(5000); // Past the grace in which another device may let it in unasked
    return /Let this computer in/.test(root.text());
  };
  assert.equal(await shows('waiting-admission', 'private'), true);
  assert.equal(await shows('waiting-admission', 'read'), false, 'a visitor of a public page waits for nobody');
  assert.equal(await shows('waiting-admission', 'write-anonymous'), false);
  assert.equal(await shows('waiting-approval', 'read'), true, 'an administrator can still let this device in');
});
