import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fake } from './helpers/fake.ts';

// The kit names the core package as a page resolves it.
registerHooks({
  resolve: (specifier, context, next) => specifier === '@tendriller/core/home-link'
    ? { url: new URL('../../session/home-link.ts', import.meta.url).href, shortCircuit: true }
    : next(specifier, context),
});
const { mountDevices } = await import('../../docs/tutorial/shared/helpers/devices-view.ts');

type MountDevicesOptions = Parameters<typeof mountDevices>[0];
type FakeChild = FakeNode | string;

// Enough of the DOM to mount the view and read back what it shows.
class FakeNode {
  children: FakeChild[] = [];
  dataset: Record<string, string> = {};
  style = { setProperty(): void {} };
  className = '';
  textContent = '';
  value = '';
  id = '';
  classList = { add(): void {}, remove(): void {}, toggle: (): boolean => false, contains: (): boolean => false };
  options: unknown[] = [];
  parent: FakeNode | null = null;
  /** What was put behind this node (the question a button asks). */
  asked: FakeNode | null = null;
  clicks: Array<(event?: unknown) => void> = [];
  checked = false;
  hidden = false;
  readOnly = false;
  listeners = new Map<string, (event?: unknown) => void>();

  append(...items: FakeChild[]): void {
    for (const item of items) if (item instanceof FakeNode) item.parent = this;
    this.children.push(...items);
  }
  prepend(...items: FakeChild[]): void { this.children.unshift(...items); }
  replaceChildren(...items: FakeChild[]): void { this.children = items; }
  after(box: FakeNode): void { this.asked = box; }
  focus(): void {}
  replaceWith(next: FakeNode): void {
    const { parent } = this;
    if (parent) {
      parent.children = parent.children.map(child => child === this ? next : child);
      next.parent = parent;
    }
  }
  setAttribute(): void {}
  addEventListener(type: string, run: () => void): void {
    if (type === 'click') this.clicks.push(run);
    else this.listeners.set(type, run);
  }
  fire(type: string): void { this.listeners.get(type)?.(); }
  find(wanted: (node: FakeNode) => boolean): FakeNode | null {
    if (wanted(this)) return this;
    for (const child of this.children) {
      const hit = child instanceof FakeNode ? child.find(wanted) : null;
      if (hit) return hit;
    }
    return null;
  }
  querySelector(): null { return null; }
  querySelectorAll(): never[] { return []; }
  closest(): null { return null; }
  contains(): boolean { return false; }
  remove(): void {}
  /** Clicks the button with `data-action`. */
  click(action: string): FakeNode | null {
    if (this.dataset.action === action) {
      for (const run of this.clicks) run();
      return this;
    }
    for (const child of this.children) {
      const hit = child instanceof FakeNode ? child.click(action) : null;
      if (hit) return hit;
    }
    return null;
  }
  text(): string {
    return [this.textContent, ...this.children.map(child => typeof child === 'string' ? child : child.text())].join(' ');
  }
}
const node = (): FakeNode => new FakeNode();

const member = (fields: Record<string, unknown>) => ({
  publicKey: 'a'.repeat(64),
  self: false,
  subject: 'device',
  label: 'Ada',
  accountId: 'acct-ada',
  administrator: false,
  writer: true,
  via: 'account',
  scopes: [],
  ...fields,
});

/** Mounts the view over a fixed admission state. */
async function mounted(
  t: TestContext,
  state: Record<string, unknown>,
  called: (name: string, args: unknown[]) => void = () => {},
  options: Partial<MountDevicesOptions> = {},
): Promise<FakeNode> {
  const head = node();
  const globals: Record<string, unknown> = {
    Node: FakeNode,
    location: { href: 'https://page.test/', hash: '', hostname: 'page.test' },
    document: {
      createElement: node,
      createElementNS: node,
      createTextNode: node,
      getElementById: () => null,
      querySelector: () => null,
      head,
      documentElement: node(),
      body: node(),
      activeElement: null,
    },
  };
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => { for (const name of Object.keys(globals)) Reflect.deleteProperty(globalThis, name); });
  const root = node();
  const view = mountDevices({
    root: root as unknown as MountDevicesOptions['root'],
    session: fake({
      extensions: {
        call: async (name: string, args: readonly unknown[] = []) => {
          called(name, [...args]);
          return state;
        },
      },
    }),
    ...options,
  });
  await new Promise(resolve => setImmediate(resolve));
  t.after(() => view.close());
  return root;
}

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
  const asked = async (access: string, invites: Record<string, unknown>[] = []): Promise<string> => {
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
  const shows = async (phase: string, access: string): Promise<boolean> => {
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
  const departure = (fields: Record<string, unknown>) => ({ accountId: 'acct-ada', group: 'github-org:acme', groupName: 'acme', groups: ['github-org:acme'],
    reason: 'left', since, held: 2, holds: 0, label: 'Ada', can: null, named: false, ...fields });
  const shown = async (departures: Record<string, unknown>[]): Promise<string> => (await mounted(t, { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [], invites: [], pending: [], notices: [], keyrings: [], access: 'private', ownerGrant: { administrator: true }, departures })).text();

  assert.match(await shown([departure({})]), /Ada left acme on .*no longer lets them read or write.*Remove access/s);
  assert.match(await shown([departure({ reason: 'ran-out', holds: 1, can: 'reader', named: true })]), /Ada has not confirmed being in acme since .*role of their own here \(able to read\)/s);
  assert.match(await shown([departure({ holds: 2, can: 'writer' })]), /invited here themselves.*able to edit/s);
  assert.doesNotMatch(await shown([]), /Remove access/);
});

test('a device of the person’s own account that joined while they were away is named with how it came, to confirm or remove', async t => {
  const key = 'c'.repeat(64), atMs = Date.UTC(2026, 11, 20, 12);
  const state = (notices: Record<string, unknown>[]) => ({ phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [], invites: [], pending: [], notices, keyrings: [], access: 'private', ownerGrant: { administrator: true } });
  const own = (fields: Record<string, unknown>) => ({ publicKey: key, label: 'Ada', way: 'account', atMs, ...fields });
  const news = (fields: Record<string, unknown>) => [{ id: `own-device:${key}`, kind: 'own-device', subject: 'device', devices: [own(fields)] }];

  assert.match((await mounted(t, state(news({})))).text(), /New since you were last here: Ada \(cccc.*signed in with your account on .*2026.*Was that you\?.*That was me.*Remove/s);
  assert.match((await mounted(t, state(news({ way: 'recovery' })))).text(), /came in with your recovery code/);
  assert.match((await mounted(t, state(news({ way: 'device', by: 'd'.repeat(64), byLabel: 'Laptop' })))).text(), /was let in by Laptop/);
  assert.match((await mounted(t, state(news({ way: null, atMs: null })))).text(), /joined earlier\. Was that you/);
  // The first opening on a device lists them plainly, without asking
  const first = (await mounted(t, state([{ id: 'own-devices', kind: 'own-devices', subject: 'device', devices: [own({})] }]))).text();
  assert.match(first, /Your devices with access to this page\. If they are all yours, each can do here what you can:.*Ada .*signed in with your account.*These are mine/s);
  assert.doesNotMatch(first, /Was that you|New since/);
  // Brought forward only where it joined before this page was opened, not where the two open it side by side
  let forward = 0;
  const beside = await mounted(t, state(news({ atMs: performance.timeOrigin + 1_000 })), undefined, { onAttention: () => { forward += 1; } });
  assert.equal(forward, 0);
  assert.match(beside.text(), /New device: Ada \(cccc.*signed in with your account on .*Was that you\?.*That was me.*Remove/s, 'and they were here, so it isn’t called new since last time');
  assert.doesNotMatch(beside.text(), /New since/);
  await mounted(t, state(news({ atMs: performance.timeOrigin - 1_000 })), undefined, { onAttention: () => { forward += 1; } });
  assert.equal(forward, 1);
});

test('switching approval on hands over the recovery code first; without one the page says that nobody comes back', async t => {
  const calls: unknown[][] = [];
  const state = (fields: Record<string, unknown>) => ({ phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, members: [], invites: [], pending: [], notices: [], keyrings: [],
    access: 'private', ownerGrant: { administrator: true }, paranoid: false, recoveryCode: null, severalApprove: false, owner: true, recovery: null, ...fields });
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  const root = await mounted(t, state({}), (name, args) => { calls.push([name, args]); });
  const box = root.find(n => n.className === 'recovery-code');
  const mode = root.find(n => n.id.endsWith('-paranoid'));
  assert.ok(box && mode);
  assert.equal(box.hidden, true);

  // The switch alone changes nothing: the code comes first, and cancelling leaves approval off
  mode.checked = true;
  mode.fire('change');
  assert.match(box.text(), /Keep this recovery code first.*nobody gets back in without the recovery code, not even we\./s);
  assert.deepEqual(calls.filter(([name]) => name === 'admission.paranoid'), []);
  root.click('code-cancel');
  assert.equal(mode.checked, false);

  mode.checked = true;
  mode.fire('change');
  const code = String(box.find(n => n.readOnly === true)?.value);
  assert.match(code, /^(?:[0-9a-f]{8}-){7}[0-9a-f]{8}$/u);
  root.click('code-kept');
  await settle();
  assert.deepEqual(calls.filter(([name]) => name === 'admission.paranoid'), [['admission.paranoid', [true, { recoveryCode: code.replaceAll('-', '') }]]]);

  const says = async (fields: Record<string, unknown>): Promise<string> => {
    const found = (await mounted(t, state({ paranoid: true, ...fields }))).find(n => n.className === 'recovery-code');
    assert.ok(found);
    return found.text();
  };
  const contacts = { threshold: 2, contacts: 3, delayMs: 1, requests: [] };
  assert.match(await says({ recoveryCode: 'none' }), /nobody gets back into this page, not even we: it has no recovery code and no trusted contacts\..*Make a recovery code/s);
  assert.match(await says({ recoveryCode: 'none', recovery: contacts }), /without your trusted contacts, not even we\..*Make a recovery code/s);
  assert.match(await says({ recoveryCode: 'set', recovery: contacts }), /without the recovery code or your trusted contacts, not even we\./);
  assert.match(await says({ recoveryCode: 'used' }), /has been used\. Make a new one/);
  // Where several people approve, the code is its person's confirmation: the others confirm too
  assert.match(await says({ recoveryCode: 'set', severalApprove: true }), /without the recovery code, not even we\. Several people approve a change here, so the others confirm a new device too\..*Make a new recovery code/s);
  // An administrator who is no owner cannot make one
  const administrator = await says({ recoveryCode: 'none', owner: false });
  assert.match(administrator, /An owner of the page makes its recovery code/);
  assert.doesNotMatch(administrator, /Make a/);
});

test('a person whose recovery code was taken back is told so and offered a new one', async t => {
  const asked: unknown[] = [];
  const store = new Map<string, string>();
  const options: Partial<MountDevicesOptions> = {
    onHomeRecovery: (how: unknown) => { asked.push(how); },
    storage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    },
  };
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: false, canAdmit: false,
    members: [], invites: [], pending: [], notices: [], keyrings: [], access: 'private' };
  const code = { publicKey: 'c'.repeat(64), scope: 'recovery', admits: false, made: { accountId: 'acct-me', mine: true, publicKey: 'b'.repeat(64), device: 'Mac', deviceGone: false, atMs: Date.UTC(2026, 11, 3) } };
  assert.doesNotMatch((await mounted(t, state, undefined, options)).text(), /no longer works/, 'who never had one is told nothing');
  assert.doesNotMatch((await mounted(t, { ...state, keyrings: [code] }, undefined, options)).text(), /no longer works/);
  const root = await mounted(t, state, undefined, options);
  assert.match(root.text(), /recovery code no longer works.*on Mac.*Make a new recovery code/s);
  root.click('new-recovery-code');
  assert.deepEqual(asked, [{ newCode: true }]);
  root.click('dismiss');
  assert.doesNotMatch((await mounted(t, state, undefined, options)).text(), /no longer works/, 'dismissed once, it stays away');
});

const need = { proposalId: 'p1', missing: 2, threshold: 2, own: 'device', code: false, confirmed: false, ownerFirst: false };

test('where several approve, a waiting device says who confirms it next', async t => {
  const says = async (approval: Record<string, unknown> | null): Promise<string> => (await mounted(t, { phase: 'waiting-approval', access: 'private', publicKey: 'b'.repeat(64), subject: 'device', administrator: false, canAdmit: false,
    members: [], invites: [], pending: [], notices: [], keyrings: [], fingerprint: 'a1b2 c3d4', approval })).text();
  assert.match(await says(need), /Confirm this on your other device.*One more approver.*a1b2 c3d4/s);
  assert.doesNotMatch(await says({ ...need, missing: 1, threshold: 1 }), /more approver/);
  assert.match(await says({ ...need, code: true }), /use your recovery code/);
  assert.match(await says({ ...need, own: null, code: true }), /Confirm this with your recovery code/);
  assert.match(await says({ ...need, own: 'confirmed', missing: 1 }), /You confirmed this device.*One more approver/s);
  assert.match(await says(null), /An administrator approves this one/);
});

test('an approver confirms their own new device by its fingerprint, once', async t => {
  const calls: unknown[][] = [];
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: false, canAdmit: false, members: [], invites: [], notices: [], keyrings: [], access: 'private' };
  const request = { publicKey: 'c'.repeat(64), accountId: 'acct-me', own: true, displayName: null, accountRole: 'administrator', fingerprint: 'cccc cccc', approval: need };
  const root = await mounted(t, { ...state, pending: [request] }, (name, args) => { calls.push([name, ...args]); });
  assert.match(root.text(), /A new device of yours wants in.*cccc cccc.*0 of 2 approvers confirmed.*Confirm this device/s);
  assert.ok(root.click('approve'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.filter(([name]) => name === 'admission.approve'), [['admission.approve', request.publicKey]]);
  const after = await mounted(t, { ...state, pending: [{ ...request, approval: { ...need, missing: 1, own: 'confirmed', confirmed: true } }] });
  assert.match(after.text(), /You confirmed\. One more approver/);
  assert.equal(after.click('approve'), null);
});

test('a confirmation that fails says why on the request, which can be confirmed again', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, members: [], invites: [], notices: [], keyrings: [], access: 'private' };
  const request = { publicKey: 'c'.repeat(64), accountId: 'dc6370b6-e858', own: false, displayName: null, accountRole: 'administrator', fingerprint: 'cccc cccc', approval: { ...need, missing: 1 } };
  let refuses = true;
  const root = await mounted(t, { ...state, pending: [request] }, name => {
    if (name === 'admission.approve' && refuses) throw Object.assign(Error('offline'), { code: 'LOG_SERVICE_UNREACHABLE' });
  });
  assert.match(root.text(), /Somebody without a name wants to add a new device/);
  assert.doesNotMatch(root.text(), /dc6370b6|did not go through/);
  assert.ok(root.click('approve'));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(root.text(), /Your confirmation did not go through\. We could not finish connecting.*Confirm this device/s);
  refuses = false;
  assert.ok(root.click('approve'));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.doesNotMatch(root.text(), /did not go through/);
});

test('an administrator is offered an owner\'s new device to confirm once an owner confirmed it', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, members: [], invites: [], notices: [], keyrings: [], access: 'private' };
  const request = { publicKey: 'c'.repeat(64), accountId: 'acct-ada', own: false, displayName: 'Ada', accountRole: 'administrator', fingerprint: 'cccc cccc' };
  const before = await mounted(t, { ...state, pending: [{ ...request, approval: { ...need, proposalId: null, ownerFirst: true } }] });
  assert.match(before.text(), /Ada wants to add a new device.*An owner confirms this device first/s);
  assert.equal(before.click('approve'), null);
  const after = await mounted(t, { ...state, pending: [{ ...request, approval: { ...need, missing: 1, own: 'confirmed' } }] });
  assert.match(after.text(), /1 of 2 approvers confirmed\. Yours lets it in/);
  assert.ok(after.click('approve'));
});

test('a recovery code made on a device that is gone is named, with a new one offered to its person and taking it back to an owner', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, canModerate: true, members: [], invites: [], pending: [], notices: [], access: 'private' };
  const code = (made: Record<string, unknown>) => ({ publicKey: 'd'.repeat(64), scope: 'recovery', admits: true, made: { accountId: 'acct-me', mine: true, publicKey: 'e'.repeat(64), device: null, deviceGone: true, atMs: Date.UTC(2026, 11, 1), ...made } });
  const asked: unknown[] = [];
  const mine = await mounted(t, { ...state, keyrings: [code({})] }, undefined, { onHomeRecovery: how => { asked.push(how); } });
  assert.match(mine.text(), /Your recovery code was made on .*2026.* on a device that was removed/s);
  mine.click('new-recovery-code');
  assert.deepEqual(asked, [{ newCode: true }]);
  assert.doesNotMatch((await mounted(t, { ...state, keyrings: [code({ device: 'Laptop', deviceGone: false })] })).text(), /Make a new recovery code/);
  const calls: unknown[][] = [];
  const theirs = await mounted(t, { ...state, keyrings: [code({ accountId: 'acct-ada', mine: false })] }, (name, args) => { calls.push([name, ...args]); });
  theirs.click('take-code-back');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(-2), [['admission.throughKeyring', 'd'.repeat(64)], ['admission.remove', 'd'.repeat(64)]]);
  const administrator = async (admits: boolean): Promise<string> => (await mounted(t, { ...state, canModerate: false, keyrings: [{ ...code({ accountId: 'acct-ada', mine: false }), admits }] })).text();
  assert.doesNotMatch(await administrator(true), /Take this code back/, 'one that lets devices in is its person\'s and an owner\'s to take back');
  assert.match(await administrator(false), /Take this code back/);
});

test('a recovery code taken back: what it gave to others is listed, to take back one by one or all together', async t => {
  const calls: unknown[][] = [];
  const grants = [{ accountId: 'acct-eve', role: 'admin', atMs: 1 }, { accountId: 'acct-sam', role: 'writer', atMs: 2 }];
  // The view's calls all answer this state, so it carries what the code gave too
  const root = await mounted(t, { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, canModerate: true, members: [], invites: [], pending: [], notices: [], access: 'private', grants,
    keyrings: [{ publicKey: 'd'.repeat(64), scope: 'recovery', admits: true, made: { accountId: 'acct-ada', mine: false, publicKey: 'e'.repeat(64), device: null, deviceGone: true, atMs: 1 } }] }, (name, args) => { calls.push([name, ...args]); });
  root.click('take-code-back');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.match(root.text(), /still stands.*acct-eve was made admin.*acct-sam was made writer/s);
  root.click('take-back');
  assert.deepEqual(calls.at(-1), ['admission.takeBack', { grants: [grants[0]] }]);
  root.click('take-back-all');
  assert.deepEqual(calls.at(-1), ['admission.takeBack', { invites: [], grants }]);
});

test('a device this one cannot remove says where to remove it, in place of the button', async t => {
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, invites: [], pending: [], notices: [], keyrings: [], access: 'private',
    members: [member({ publicKey: 'b'.repeat(64), self: true, accountId: 'acct-me', administrator: true }), member({ label: 'Phone', accountId: 'acct-me' })] };
  const refuse = (name: string): void => { if (name === 'admission.remove') throw Object.assign(new Error('refused'), { code: 'AUTHORITY_DEVICE_RETURNED' }); };
  const after = async (extra: Record<string, unknown>, configuration: Record<string, unknown>): Promise<string> => {
    const root = await mounted(t, { ...state, ...extra }, refuse, { configuration: configuration as MountDevicesOptions['configuration'] });
    const question = root.click('remove')?.asked;
    assert.ok(question?.click('confirm-remove'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(root.click('remove'), null, 'the button is gone');
    return root.text();
  };
  assert.match(await after({ homeSharing: true }, { homeUrl: 'https://home.test/' }), /Your Home let this device in after this one\. Remove it there\..*Open your Home/s);
  const own = await after({}, {});
  assert.match(own, /came in with your recovery code.*Remove it from that device/s);
  assert.doesNotMatch(own, /Open your Home|refused/);
});

test('Home on a page for a moment, to remove a device, is named as that and offers no button', async t => {
  const root = await mounted(t, { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, canModerate: true, invites: [], pending: [], notices: [], keyrings: [], access: 'private',
    members: [member({ publicKey: 'b'.repeat(64), self: true, accountId: 'acct-me' }), member({ label: 'Home, removing a device', visiting: true })] });
  assert.match(root.text(), /Home, removing a device.*leaves by itself/s);
  assert.equal(root.click('remove'), null);
  assert.equal(root.click('remove-account'), null);
});

test('the view is there before the recovery code is used: the lost device comes up once the code opened Home', async t => {
  const me = member({ publicKey: 'b'.repeat(64), self: true, accountId: 'acct-me' }), lost = member({ label: 'Old laptop', accountId: 'acct-me' });
  const state = { phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true, canModerate: true, invites: [], pending: [], notices: [], keyrings: [],
    access: 'private', ownerGrant: { administrator: true }, members: [me, lost] };
  const listeners = new Set<(message: unknown) => void>();
  let cameBack = false;
  const root = await mounted(t, state, () => {}, {
    configuration: { homeSetup: { kind: 'personal' } } as MountDevicesOptions['configuration'],
    session: fake({
      extensions: {
        call: async (name: string) => (name === 'homeRemoval.state' ? { removals: [], cameBack } : state),
        subscribe: (listener: (message: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      },
    }),
  });
  const settled = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 100));
  await settled();
  assert.doesNotMatch(root.text(), /Remove the lost device/);
  cameBack = true;
  for (const tell of listeners) tell({ topic: 'homeCameBack' });
  await settled();
  assert.match(root.text(), /Remove the lost device.*Old laptop/s);
});

test('a device takeover shows Take page back and Confirm device in the devices view', async t => {
  const intruder = 'e'.repeat(64);
  const calls: unknown[][] = [];
  const state = {
    phase: 'admitted', publicKey: 'b'.repeat(64), subject: 'device', administrator: true, canAdmit: true,
    members: [member({ publicKey: 'b'.repeat(64), self: true }), member({ publicKey: intruder, label: 'Unknown phone' })],
    invites: [], pending: [], notices: [], keyrings: [], access: 'private',
    takenOver: [{ device: intruder, atMs: Date.UTC(2026, 11, 20), out: ['b'.repeat(64)], canTakeBack: true }],
  };
  const root = await mounted(t, state, (name, args) => { calls.push([name, ...args]); });
  assert.match(root.text(), /Unknown phone took this page over by signing in alone/);
  assert.ok(root.click('take-over-back'));
  assert.deepEqual(calls.at(-1), ['admission.takeOverBack']);
  assert.ok(root.click('confirm-takeover'));
  assert.deepEqual(calls.at(-1), ['admission.confirmDevice', intruder]);
});

test('noticeReleaseEvents and noticeTakeover surface release notices and takeover recovery as page notices', async t => {
  const { noticeReleaseEvents, noticeTakeover } = await import('../../session/refused-writes.ts');
  const { pageNotices, removePageNotice } = await import('../../session/page-notices.ts');
  const listeners = new Set<(msg: unknown) => void>();
  const pendingReleases = [
    { topics: ['notes'], domain: 'app', line: { logId: 'a'.repeat(64), name: 'notes', seq: 3 }, withdrawn: 'security issue', refused: null, waits: null },
    { topics: ['tasks'], domain: 'app', line: { logId: 'a'.repeat(64), name: 'tasks', seq: 4 }, withdrawn: null, refused: null, waits: { seq: 5, needs: ['net'] } },
  ];
  let takenBack = 0;
  const session: Parameters<typeof noticeReleaseEvents>[0] = fake({
    extensions: {
      call: async (name: string) => {
        if (name === 'releases.notices') return pendingReleases.splice(0);
        if (name === 'admission.state') return { takenOver: [{ device: 'c'.repeat(64), atMs: 1_700_000_000_000, out: [], canTakeBack: true }] };
        if (name === 'admission.takeOverBack') { takenBack += 1; return { takenOver: [] }; }
        return null;
      },
      subscribe: (fn: (msg: unknown) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    },
  });
  const stopRel = noticeReleaseEvents(session);
  const stopTake = noticeTakeover(session);
  t.after(() => { stopRel(); stopTake(); for (const n of pageNotices()) removePageNotice(n.id); });
  await new Promise(resolve => setTimeout(resolve, 10));
  const ids = pageNotices().map(n => n.id);
  assert.ok(ids.includes('release:notes:3:withdrawn'));
  assert.ok(ids.includes('release:tasks:5:waits'));
  const takeover = pageNotices().find(n => n.id === 'taken-over');
  assert.ok(takeover);
  assert.equal(takeover.actions?.[0]?.label, 'Take page back');
  await takeover.actions?.[0]?.run();
  assert.equal(takenBack, 1);
  for (const fn of listeners) fn({ topic: 'admission', state: { takenOver: [] } });
  assert.equal(pageNotices().some(n => n.id === 'taken-over'), false);
});
