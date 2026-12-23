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
  /** What was put behind this node (the question a button asks). @type {FakeNode | null} */
  asked = null;
  after(/** @type {FakeNode} */ box) { this.asked = box; }
  focus() {}
  replaceWith() {}
  clicks = /** @type {(() => void)[]} */ ([]);
  setAttribute() {}
  addEventListener(/** @type {string} */ type, /** @type {() => void} */ run) { if (type === 'click') this.clicks.push(run); }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  contains() { return false; }
  remove() {}
  /** Clicks the button with `data-action`. @param {string} action @returns {FakeNode | null} */
  click(action) {
    if (this.dataset.action === action) { for (const run of this.clicks) run(); return this; }
    for (const child of this.children) { const hit = child instanceof FakeNode ? child.click(action) : null; if (hit) return hit; }
    return null;
  }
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

test('people removed from the page are listed for an administrator, who can let them back in', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [], invites: [], pending: [], notices: [], keyrings: [], access: 'private', ownerGrant: { administrator: true } };
  assert.match(await mounted(t, { ...state, removed: [{ accountId: 'acct-ada', label: 'Ada' }] }).then(root => root.text()), /Ada.*Let back in/s);
});

test('an owner removed them: only an owner lets them back in', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [], invites: [], pending: [], notices: [], keyrings: [], access: 'private', ownerGrant: { administrator: true } };
  const root = await mounted(t, { ...state, removed: [{ accountId: 'acct-ada', label: 'Ada', needsOwner: true }] });
  assert.match(root.text(), /Ada.*ask an owner/s);
  assert.doesNotMatch(root.text(), /Let back in/);
});

test('the question before removing somebody says what the page still leaves everyone', async t => {
  const asked = async (/** @type {string} */ access, /** @type {object[]} */ invites = []) => {
    const root = await mounted(t, { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
      members: [member({})], invites, pending: [], notices: [], keyrings: [], access, ownerGrant: { administrator: true } });
    const question = root.click('remove-account')?.asked?.text() ?? '';
    assert.match(question, /They stay out/);
    return question;
  };
  assert.doesNotMatch(await asked('private'), /without signing in|invite link/);
  assert.match(await asked('read'), /can read this page.*Who can open this page/s);
  assert.doesNotMatch(await asked('read'), /write/);
  assert.match(await asked('write-anonymous'), /write on it, or join it, without signing in.*Who can open this page/s);
  const invite = { inviteId: 'i1', role: 'writer', maxUses: 5, redemptions: 1, expiresAtMs: Date.now() + 60_000, revoked: false, expired: false, binding: { kind: 'public', max: 5 }, carriesKeys: false };
  assert.match(await asked('private', [invite]), /invite link that still works/);
  assert.doesNotMatch(await asked('private', [{ ...invite, revoked: true }]), /invite link/);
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

test('an administrator is told who left an organization and what they can still do', async t => {
  const since = Date.UTC(2026, 11, 20);
  const departure = (/** @type {object} */ fields) => ({ accountId: 'acct-ada', group: 'github-org:acme', groupName: 'acme', groups: ['github-org:acme'],
    reason: 'left', since, held: 2, holds: 0, label: 'Ada', can: null, named: false, ...fields });
  const shown = async (/** @type {object[]} */ departures) => (await mounted(t, { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [], invites: [], pending: [], notices: [], keyrings: [], access: 'private', ownerGrant: { administrator: true }, departures })).text();

  assert.match(await shown([departure({})]), /Ada left acme on .*no longer lets them read or write.*Remove access/s);
  assert.match(await shown([departure({ reason: 'ran-out', holds: 1, can: 'reader', named: true })]), /Ada has not confirmed being in acme since .*role of their own here \(able to read\)/s);
  assert.match(await shown([departure({ holds: 2, can: 'writer' })]), /invited here themselves.*able to edit/s);
  assert.doesNotMatch(await shown([]), /Remove access/);
});
