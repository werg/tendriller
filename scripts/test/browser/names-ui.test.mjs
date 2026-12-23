import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';

// Names in real Chromium (docs/MEMBERSHIP.md "Names"): the runtime's first-connect notice
// (runtime/src/name-notice.ts), the name line beside one's own entry in the members list and on
// the invite screen (helpers/devices-view.mjs, helpers/name-line.mjs), and Home's Profile row, at
// desktop and phone sizes, light and dark. The page owner's `name.*` and `admission.*` methods are
// fixtures that record calls. NAMES_UI_SHOTS=<dir> saves screenshots of every state.
// Run: node --test scripts/test/browser/names-ui.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const SHOTS = process.env.NAMES_UI_SHOTS || null;
const SELF = 'a1b2'.padEnd(64, 'a'), GRACE = 'b7c9'.padEnd(64, 'b'), ANON = '3f2a'.padEnd(64, 'c'), AGENT = 'd4e5'.padEnd(64, 'd'), ANON2 = '9c41'.padEnd(64, 'e');

async function bundle() {
  const out = await build({
    stdin: {
      contents: `export { mountDevices } from './docs/tutorial/shared/helpers/devices-view.mjs';
export { mountNameLine } from './docs/tutorial/shared/helpers/name-line.mjs';
export { adoptDesign, el } from './docs/tutorial/shared/ui/design.mjs';
export { watchNameNotice } from './runtime/src/name-notice.ts';
import { renderQrSvg } from './runtime/src/qr.ts';
window.tendril = { qrSvg: renderQrSvg };`,
      resolveDir: root, loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [{
      name: 'tendriller-core',
      setup(b) { b.onResolve({ filter: /^@tendriller\/core\/(home-link)$/ }, args => ({ path: root + 'session/' + args.path.split('/').at(-1) + '.mjs' })); },
    }],
  });
  return out.outputFiles[0].text;
}

const member = (publicKey, label, extra = {}) => ({ publicKey, label, reader: true, writer: true, administrator: false, subject: 'device', via: 'attested', ...extra });
const admitted = {
  phase: 'admitted', publicKey: SELF, wrapKey: 'c'.repeat(2368), subject: 'device', mode: 'attested', access: 'private', administrator: true,
  canAdmit: true, canWrite: true, ownerGrant: { reader: true, writer: true, administrator: true }, keyrings: [], pending: [], invites: [], notices: [], error: null,
  members: [
    member(SELF, 'Ada Lovelace', { displayName: 'Ada Lovelace', self: true, administrator: true, via: 'creator', creator: true }),
    member(GRACE, 'Grace Hopper', { displayName: 'Grace Hopper' }),
    member(ANON, 'Anonymous · 3f2a'),
    member(AGENT, '@coach', { subject: 'agent', administrator: true }),
    member(ANON2, 'Anonymous · 9c41', { writer: false }),
  ],
};
const waiting = { ...admitted, phase: 'waiting-admission', administrator: false, canAdmit: false, canWrite: false, members: [] };
const memberName = { mode: 'member', signedIn: true, name: 'Ada Lovelace', suggested: 'Ada Lovelace', confirmed: null, choice: null, acknowledged: false, alias: 'a1b2', guestWrites: false, onLog: 'Ada Lovelace' };
const visitorName = { mode: 'visitor', signedIn: false, name: null, suggested: null, confirmed: null, choice: null, acknowledged: false, alias: 'a1b2', guestWrites: false, onLog: null };

/**
 * A page in `scheme` at `viewport` with the bundle loaded and the fixtures installed: `admission`
 * and `name` are the owner's answers; `window.calls` records every call.
 */
async function open(browser, { viewport, mobile = false, scheme = 'light', hash = '', admission = admitted, name = memberName }) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme: scheme });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', () => { throw Error('names never open a browser dialog'); });
  await page.route('https://notes.pages.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notes</title><body></body>' }));
  await page.goto(`https://notes.pages.example/${hash ? '#' + hash : ''}`);
  await page.evaluate(async ({ code, admission, name }) => {
    window.ui = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    window.ui.adoptDesign(document);
    window.calls = [];
    let state = admission, names = name;
    const listeners = new Set();
    window.setAdmission = next => { state = { ...state, ...next }; for (const fn of listeners) fn({ topic: 'admission', state }); };
    window.extensions = {
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async call(method, args = []) {
        window.calls.push({ method, args });
        if (method === 'name.state' || method === 'name.refresh') return names;
        if (method === 'name.choose') {
          const { choice, name: typed } = args[0] ?? {};
          names = { ...names, acknowledged: true, choice,
            name: choice === 'anonymous' ? null : typed ?? names.name, confirmed: choice === 'account' ? typed ?? names.name : names.confirmed };
          return names;
        }
        if (method === 'admission.redeem') { window.setAdmission({ ...state, phase: 'admitted' }); return state; }
        return state;
      },
    };
  }, { code: await bundled, admission, name });
  return { context, page, errors };
}

const shot = async (page, file, locator = null) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(150);
  await (locator ?? page).screenshot({ path: `${SHOTS}/${file}.png`, ...(locator ? {} : { fullPage: false }) });
};

/** @type {[string, { width: number, height: number }, boolean, 'light' | 'dark'][]} */
const VARIANTS = [
  ['desktop-light', { width: 1280, height: 800 }, false, 'light'],
  ['desktop-dark', { width: 1280, height: 800 }, false, 'dark'],
  ['phone-light', { width: 390, height: 844 }, true, 'light'],
  ['phone-dark', { width: 390, height: 844 }, true, 'dark'],
];

let browser, bundled;
test.before(async () => { bundled = bundle(); browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined }); });
test.after(async () => { await browser?.close(); });

/** A page body behind the notice, as a notes page would show it. */
const pageBody = page => page.evaluate(() => {
  const { el } = window.ui;
  document.body.append(el('main.ds-main', { style: 'max-width:40rem;margin:2rem auto;padding:0 1rem;display:grid;gap:1rem' },
    el('h1', 'Shared notes'),
    el('section.ds-card', el('strong', 'Shopping list'), el('p.ds-muted', 'Oat milk, apples, bread')),
    el('section.ds-card', el('strong', 'Meeting · Dec 9'), el('p.ds-muted', 'Who: Ada, Grace. Decided: ship the names.'))));
});

for (const [variant, viewport, mobile, scheme] of VARIANTS) {
  test(`${variant}: the first-connect notice says how you appear; Edit works in place; any answer dismisses it`, async () => {
    const { context, page, errors } = await open(browser, { viewport, mobile, scheme });
    try {
      await pageBody(page);
      await page.evaluate(() => { window.stop = window.ui.watchNameNotice(window.extensions); });
      const notice = page.locator('[data-tendril-name-notice]');
      await notice.waitFor({ state: 'attached' });
      // Its own shadow root: Playwright reaches into it
      const region = page.getByRole('region', { name: 'Your name on this page' });
      await region.waitFor();
      assert.match(await region.innerText(), /You’ll appear here as\s+Ada Lovelace/u);
      for (const name of ['Edit', 'Stay anonymous', 'Keep']) await region.getByRole('button', { name, exact: true }).waitFor();
      await shot(page, `first-connect-${variant}`);
      // Fits the screen: no horizontal scrolling on a phone
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

      await region.getByRole('button', { name: 'Edit', exact: true }).click();
      const field = region.getByRole('textbox', { name: 'Your name' });
      await field.waitFor();
      assert.equal(await field.inputValue(), 'Ada Lovelace');
      assert.equal(await field.evaluate(node => node.getRootNode().activeElement === node), true, 'focus moves to the field');
      await region.getByRole('checkbox', { name: 'Only on this page' }).waitFor();
      await shot(page, `first-connect-edit-${variant}`);
      // Escape cancels; Enter saves
      await field.press('Escape');
      await region.getByRole('button', { name: 'Edit', exact: true }).click();
      await field.fill('Ada King');
      await field.press('Enter');
      await notice.waitFor({ state: 'detached' });
      assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'name.choose').map(c => c.args[0])), [{ choice: 'account', name: 'Ada King' }]);
      // Never shown again on this page for this account
      await page.evaluate(() => { window.stop(); window.ui.watchNameNotice(window.extensions); });
      await page.waitForTimeout(200);
      assert.equal(await notice.count(), 0);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${variant}: the members list names people who chose a name and shows the rest as Anonymous; your own line sits on your row`, async () => {
    const { context, page, errors } = await open(browser, { viewport, mobile, scheme });
    try {
      await page.evaluate(() => {
        document.body.append(window.ui.el('section', { id: 'devices',  style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }));
        window.view = window.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: window.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
      });
      const own = page.locator(`[data-key="${SELF}"]`);
      await own.getByRole('group', { name: 'Your name on this page' }).waitFor();
      const labels = await page.locator('.dv .person .who').allInnerTexts();
      for (const label of ['Ada Lovelace', 'Grace Hopper', 'Anonymous · 3f2a', '@coach', 'Anonymous · 9c41']) assert.ok(labels.some(text => text.includes(label)), label);
      assert.match(await own.innerText(), /You’ll appear here as Ada Lovelace/u);
      // Keep is the first-connect bar's; the row only changes the choice
      assert.equal(await own.getByRole('button', { name: 'Keep' }).count(), 0);
      // An anonymous member's avatar shows its alias, not a stray "A·"
      assert.equal((await page.locator(`[data-key="${ANON}"] .ds-avatar`).innerText()).trim(), '3F');
      await shot(page, `members-${variant}`, page.locator('#devices'));

      // Stay anonymous is one click; the line says so and offers the name back
      await own.getByRole('button', { name: 'Stay anonymous' }).click();
      await own.getByText('Anonymous · a1b2').waitFor();
      await own.getByRole('button', { name: 'Add your name' }).waitFor();
      // Editing in place, this page only; the row does not jump
      const before = await own.boundingBox();
      await own.getByRole('button', { name: 'Add your name' }).click();
      const field = own.getByRole('textbox', { name: 'Your name' });
      assert.equal(await field.evaluate(node => document.activeElement === node), true);
      await own.getByRole('checkbox', { name: 'Only on this page' }).check();
      const during = await own.boundingBox();
      if (!mobile) assert.ok(Math.abs(during.y - before.y) < 1, 'the row stays in place');
      await shot(page, `members-edit-${variant}`, page.locator('#devices'));
      await field.fill('Ada');
      await field.press('Enter');
      await own.locator('.nl-lead', { hasText: 'You appear here as' }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'name.choose').map(c => c.args[0])), [{ choice: 'anonymous' }, { choice: 'page', name: 'Ada' }]);
      // Escape leaves the field and returns focus to Edit
      await own.getByRole('button', { name: 'Edit' }).click();
      await own.getByRole('textbox', { name: 'Your name' }).press('Escape');
      assert.equal(await own.getByRole('button', { name: 'Edit' }).evaluate(node => document.activeElement === node), true);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${variant}: an invite is of the kind, role and duration its form shows`, async () => {
    const { context, page, errors } = await open(browser, { viewport, mobile, scheme });
    try {
      await page.evaluate(() => { const root = document.createElement('div'); root.id = 'devices'; document.body.append(root); window.ui.mountDevices({ root, session: { extensions: window.extensions }, pageUrl: location.href }); });
      const form = page.locator('.admission-invite'), pick = name => form.locator('label', { hasText: name }).locator('input').check({ force: true });
      for (const name of ['One-time link', 'Can read', '1 day']) await pick(name);
      await form.getByText('Whoever opens the link first gets in').waitFor();
      assert.equal(await form.getByPlaceholder('friend@example.com').isVisible(), false);
      await form.getByRole('button', { name: 'Create invite' }).click();
      await page.waitForFunction(() => window.calls.some(c => c.method === 'admission.invite'));
      assert.deepEqual(await page.evaluate(() => window.calls.find(c => c.method === 'admission.invite').args), [{ binding: { kind: 'open' }, role: 'reader', expiresInMs: 86_400_000 }]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${variant}: an invite screen for someone without an account: anonymous unless they type a name, before the join is signed`, async () => {
    const fragment = `invite=${'1'.repeat(64)}`;
    const { context, page, errors } = await open(browser, { viewport, mobile, scheme, hash: fragment, admission: waiting, name: visitorName });
    try {
      await page.evaluate(() => {
        document.body.append(window.ui.el('section', { id: 'devices',  style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }));
        window.view = window.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: window.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
      });
      const banner = page.locator('.admission-banner');
      await banner.getByText('You are invited to this page.').waitFor();
      await banner.getByText('Anonymous · a1b2').waitFor();
      // Nothing is redeemed until the person joins
      assert.equal(await page.evaluate(() => window.calls.some(c => c.method === 'admission.redeem')), false);
      await shot(page, `invite-no-account-${variant}`, page.locator('#devices'));
      await banner.getByRole('button', { name: 'Add your name' }).click();
      const field = banner.getByRole('textbox', { name: 'Your name' });
      await field.fill('Ada');
      await field.press('Enter');
      await banner.getByText('Ada', { exact: true }).waitFor();
      await shot(page, `invite-no-account-named-${variant}`, page.locator('#devices'));
      await banner.getByRole('button', { name: 'Join this page' }).click();
      await page.waitForFunction(() => window.calls.some(c => c.method === 'admission.redeem'));
      const order = await page.evaluate(() => window.calls.map(c => c.method).filter(m => m === 'name.choose' || m === 'admission.redeem'));
      assert.deepEqual(order, ['name.choose', 'admission.redeem'], 'the name is chosen before the join');
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${variant}: an invite screen for a signed-in person pre-fills their account's name; Stay anonymous is one click`, async () => {
    const fragment = `invite=${'1'.repeat(64)}`;
    const signedIn = { ...visitorName, signedIn: true, name: 'Ada Lovelace', suggested: 'Ada Lovelace', confirmed: 'Ada Lovelace' };
    const { context, page, errors } = await open(browser, { viewport, mobile, scheme, hash: fragment, admission: waiting, name: signedIn });
    try {
      await page.evaluate(() => {
        document.body.append(window.ui.el('section', { id: 'devices', style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }));
        window.view = window.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: window.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
      });
      const banner = page.locator('.admission-banner');
      const line = banner.getByRole('group', { name: 'Your name on this page' });
      await line.getByText('Ada Lovelace').waitFor();
      assert.match(await line.innerText(), /You’ll appear here as Ada Lovelace/u);
      await line.getByRole('button', { name: 'Edit' }).waitFor();
      assert.equal(await line.getByText(/Anonymous/u).count(), 0);
      await shot(page, `invite-signed-in-${variant}`, page.locator('#devices'));
      await line.getByRole('button', { name: 'Stay anonymous' }).click();
      await line.getByText('Anonymous · a1b2').waitFor();
      await banner.getByRole('button', { name: 'Join this page' }).click();
      await page.waitForFunction(() => window.calls.some(c => c.method === 'admission.redeem'));
      assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'name.choose').map(c => c.args[0])), [{ choice: 'anonymous' }]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test(`${variant}: Home's Profile row shows the account's name and edits it in place`, async () => {
    const { context, page, errors } = await open(browser, { viewport, mobile, scheme, name: { ...memberName, confirmed: 'Ada Lovelace', choice: 'account', acknowledged: true } });
    try {
      await page.evaluate(() => {
        const { el, mountNameLine } = window.ui;
        const profile = el('div', { style: 'display:grid;gap:.1rem' }, el('span', el('strong', { style: 'display:block' }, 'Profile'), el('small.ds-muted', 'Your name on pages you join. Each page also lets you stay anonymous.')));
        document.body.append(el('main', { style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }, el('section.ds-card', { id: 'account' },
          el('div.ds-section-head', el('strong', 'Account · Free')), profile,
          el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
            el('span', el('strong', { style: 'display:block' }, 'Default Paranoid mode'), el('small.ds-muted', 'Require manual approval for every new device on new pages.'))))));
        mountNameLine(profile, { call: (method, ...args) => window.extensions.call(method, args), account: true });
      });
      const row = page.getByRole('group', { name: 'Your name on this page' });
      await row.getByText('Pages you join show you as').waitFor();
      assert.equal(await row.getByRole('button', { name: 'Stay anonymous' }).count(), 0, 'each page offers that');
      await shot(page, `home-profile-${variant}`, page.locator('#account'));
      await row.getByRole('button', { name: 'Edit' }).click();
      assert.equal(await row.getByRole('checkbox').count(), 0, 'the account\'s name is everywhere');
      await shot(page, `home-profile-edit-${variant}`, page.locator('#account'));
      await row.getByRole('textbox', { name: 'Your name' }).fill('Ada King');
      await row.getByRole('button', { name: 'Save' }).click();
      await row.getByText('Ada King').waitFor();
      assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'name.choose').map(c => c.args[0])), [{ choice: 'account', name: 'Ada King' }]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
}

test('a name that is too long is refused in place, with the reason', async () => {
  const { context, page, errors } = await open(browser, { viewport: { width: 1280, height: 800 } });
  try {
    await page.evaluate(() => {
      const holder = window.ui.el('div#line');
      document.body.append(holder);
      window.ui.mountNameLine(holder, { call: (method, ...args) => window.extensions.call(method, args) });
    });
    await page.getByRole('button', { name: 'Edit' }).click();
    // The field caps at 64 characters; spaces alone are no name
    await page.getByRole('textbox', { name: 'Your name' }).fill('   ');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('alert').getByText('Use 1 to 64 characters.').waitFor();
    assert.equal(await page.evaluate(() => window.calls.some(c => c.method === 'name.choose')), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('waiting for approval: the line says which name the request carried', async () => {
  const { context, page, errors } = await open(browser, { viewport: { width: 1280, height: 800 }, admission: { ...waiting, phase: 'waiting-approval' },
    name: { ...memberName, mode: 'visitor', choice: 'account', acknowledged: true } });
  try {
    await page.evaluate(() => {
      document.body.append(window.ui.el('section', { id: 'devices' }));
      window.view = window.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: window.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
    });
    const line = page.locator('.dv-waiting-name').getByRole('group', { name: 'Your name on this page' });
    await line.getByText('Ada Lovelace').waitFor();
    await line.getByRole('button', { name: 'Stay anonymous' }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
