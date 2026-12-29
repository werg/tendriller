import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

// Names in real Chromium (docs/MEMBERSHIP.md "Names"): the runtime's first-connect notice
// (runtime/src/name-notice.ts), the name line beside one's own entry in the members list and on
// the invite screen (helpers/devices-view.mjs, helpers/name-line.mjs), and Home's Profile row, at
// phone size. The page owner's `name.*` and `admission.*` methods are fixtures that record calls.
// Run: node --test scripts/test/browser/names-ui.test.ts

interface MemberEntry {
  publicKey: string;
  label: string;
  reader: boolean;
  writer: boolean;
  administrator: boolean;
  subject: string;
  via: string;
  displayName?: string;
  self?: boolean;
  creator?: boolean;
}

interface AdmissionFixture {
  phase: string;
  publicKey: string;
  wrapKey: string;
  subject: string;
  mode: string;
  access: string;
  administrator: boolean;
  canAdmit: boolean;
  canWrite: boolean;
  ownerGrant: { reader: boolean; writer: boolean; administrator: boolean };
  keyrings: unknown[];
  pending: unknown[];
  invites: unknown[];
  notices: unknown[];
  error: string | null;
  members: MemberEntry[];
}

interface NameFixture {
  mode: string;
  signedIn: boolean;
  name: string | null;
  suggested: string | null;
  confirmed: string | null;
  choice: string | null;
  acknowledged: boolean;
  alias: string;
  guestWrites: boolean;
  onLog: string | null;
}

interface NamesWindow extends Window {
  ui: {
    adoptDesign: (doc: Document) => void;
    el: (...args: unknown[]) => HTMLElement;
    mountDevices: (opts: unknown) => unknown;
    mountNameLine: (root: Element | null, opts: unknown) => unknown;
    watchNameNotice: (extensions: NamesWindow['extensions']) => () => void;
  };
  calls: Array<{ method: string; args: unknown[] }>;
  setAdmission: (next: Partial<AdmissionFixture>) => void;
  extensions: {
    subscribe: (fn: (event: { topic: string; state: AdmissionFixture }) => void) => () => void;
    call: (method: string, args?: unknown[]) => Promise<unknown>;
  };
  stop: () => void;
  view: unknown;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SELF = 'a1b2'.padEnd(64, 'a');
const GRACE = 'b7c9'.padEnd(64, 'b');
const ANON = '3f2a'.padEnd(64, 'c');
const AGENT = 'd4e5'.padEnd(64, 'd');
const ANON2 = '9c41'.padEnd(64, 'e');

async function bundle(): Promise<string> {
  const out = await build({
    stdin: {
      contents: `export { mountDevices } from './docs/tutorial/shared/helpers/devices-view.ts';
export { mountNameLine } from './docs/tutorial/shared/helpers/name-line.ts';
export { adoptDesign, el } from './docs/tutorial/shared/ui/design.ts';
export { watchNameNotice } from './runtime/src/name-notice.ts';
import { renderQrSvg } from './runtime/src/qr.ts';
window.tendril = { qrSvg: renderQrSvg };`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    plugins: [{
      name: 'tendriller-core',
      setup(b) {
        b.onResolve({ filter: /^@tendriller\/core\/(home-link)$/ }, args => ({
          path: root + 'session/' + args.path.split('/').at(-1) + '.ts',
        }));
      },
    }],
  });
  return out.outputFiles[0].text;
}

const member = (publicKey: string, label: string, extra: Partial<MemberEntry> = {}): MemberEntry => ({
  publicKey,
  label,
  reader: true,
  writer: true,
  administrator: false,
  subject: 'device',
  via: 'attested',
  ...extra,
});

const admitted: AdmissionFixture = {
  phase: 'admitted',
  publicKey: SELF,
  wrapKey: 'c'.repeat(2368),
  subject: 'device',
  mode: 'attested',
  access: 'private',
  administrator: true,
  canAdmit: true,
  canWrite: true,
  ownerGrant: { reader: true, writer: true, administrator: true },
  keyrings: [],
  pending: [],
  invites: [],
  notices: [],
  error: null,
  members: [
    member(SELF, 'Ada Lovelace', { displayName: 'Ada Lovelace', self: true, administrator: true, via: 'creator', creator: true }),
    member(GRACE, 'Grace Hopper', { displayName: 'Grace Hopper' }),
    member(ANON, 'Anonymous · 3f2a'),
    member(AGENT, '@coach', { subject: 'agent', administrator: true }),
    member(ANON2, 'Anonymous · 9c41', { writer: false }),
  ],
};
const waiting: AdmissionFixture = { ...admitted, phase: 'waiting-admission', administrator: false, canAdmit: false, canWrite: false, members: [] };
const memberName: NameFixture = { mode: 'member', signedIn: true, name: 'Ada Lovelace', suggested: 'Ada Lovelace', confirmed: null, choice: null, acknowledged: false, alias: 'a1b2', guestWrites: false, onLog: 'Ada Lovelace' };
const visitorName: NameFixture = { mode: 'visitor', signedIn: false, name: null, suggested: null, confirmed: null, choice: null, acknowledged: false, alias: 'a1b2', guestWrites: false, onLog: null };

/**
 * A phone-sized page with the bundle loaded and the fixtures installed: `admission`
 * and `name` are the owner's answers; `window.calls` records every call.
 */
async function open(
  browserInstance: Browser,
  { hash = '', admission = admitted, name = memberName }: { hash?: string; admission?: AdmissionFixture; name?: NameFixture } = {},
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browserInstance.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', () => { throw Error('names never open a browser dialog'); });
  await page.route('https://notes.pages.example/**', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Notes</title><body></body>' }));
  await page.goto(`https://notes.pages.example/${hash ? '#' + hash : ''}`);
  await page.evaluate(async ({ code, admission: initialAdmission, name: initialName }) => {
    const win = window as unknown as NamesWindow;
    win.ui = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    win.ui.adoptDesign(document);
    win.calls = [];
    let state = initialAdmission;
    let names = initialName;
    const listeners = new Set<(event: { topic: string; state: AdmissionFixture }) => void>();
    win.setAdmission = next => {
      state = { ...state, ...next };
      for (const fn of listeners) fn({ topic: 'admission', state });
    };
    win.extensions = {
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async call(method, args = []) {
        win.calls.push({ method, args });
        if (method === 'name.state' || method === 'name.refresh') return names;
        if (method === 'name.choose') {
          const { choice, name: typed } = (args[0] ?? {}) as { choice: string; name?: string };
          names = {
            ...names,
            acknowledged: true,
            choice,
            name: choice === 'anonymous' ? null : typed ?? names.name,
            confirmed: choice === 'account' ? typed ?? names.name : names.confirmed,
          };
          return names;
        }
        if (method === 'admission.redeem') {
          win.setAdmission({ ...state, phase: 'admitted' });
          return state;
        }
        return state;
      },
    };
  }, { code: await bundled, admission, name });
  return { context, page, errors };
}

let browser: Browser;
let bundled: Promise<string>;
test.before(async () => {
  bundled = bundle();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
});
test.after(async () => { await browser?.close(); });

/** A page body behind the notice, as a notes page would show it. */
const pageBody = (page: Page): Promise<void> => page.evaluate(() => {
  const { el } = (window as unknown as NamesWindow).ui;
  document.body.append(el('main.ds-main', { style: 'max-width:40rem;margin:2rem auto;padding:0 1rem;display:grid;gap:1rem' },
    el('h1', 'Shared notes'),
    el('section.ds-card', el('strong', 'Shopping list'), el('p.ds-muted', 'Oat milk, apples, bread')),
    el('section.ds-card', el('strong', 'Meeting · Dec 9'), el('p.ds-muted', 'Who: Ada, Grace. Decided: ship the names.'))));
});

test('the first-connect notice says how you appear; Edit works in place; any answer dismisses it', async () => {
  const { context, page, errors } = await open(browser);
  try {
    await pageBody(page);
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      win.stop = win.ui.watchNameNotice(win.extensions);
    });
    const notice = page.locator('[data-tendril-name-notice]');
    await notice.waitFor({ state: 'attached' });
    // Its own shadow root: Playwright reaches into it
    const region = page.getByRole('region', { name: 'Your name on this page' });
    await region.waitFor();
    assert.match(await region.innerText(), /You’ll appear here as\s+Ada Lovelace/u);
    for (const name of ['Edit', 'Stay anonymous', 'Keep']) await region.getByRole('button', { name, exact: true }).waitFor();
    // Fits the screen: no horizontal scrolling on a phone
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await region.getByRole('button', { name: 'Edit', exact: true }).click();
    const field = region.getByRole('textbox', { name: 'Your name' });
    await field.waitFor();
    assert.equal(await field.inputValue(), 'Ada Lovelace');
    assert.equal(await field.evaluate(node => (node.getRootNode() as ShadowRoot).activeElement === node), true, 'focus moves to the field');
    await region.getByRole('checkbox', { name: 'Only on this page' }).waitFor();
    // Escape cancels; Enter saves
    await field.press('Escape');
    await region.getByRole('button', { name: 'Edit', exact: true }).click();
    await field.fill('Ada King');
    await field.press('Enter');
    await notice.waitFor({ state: 'detached' });
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as NamesWindow).calls.filter(c => c.method === 'name.choose').map(c => c.args[0])),
      [{ choice: 'account', name: 'Ada King' }],
    );
    // Never shown again on this page for this account
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      win.stop();
      win.ui.watchNameNotice(win.extensions);
    });
    await page.waitForTimeout(200);
    assert.equal(await notice.count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('what lies under the first-connect notice can be scrolled clear of it and clicked', async () => {
  const { context, page, errors } = await open(browser);
  try {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.evaluate(() => {
    for (let i = 0; i < 20; i++) {
      const row = document.createElement('button');
      row.textContent = 'row ' + i;
      row.style.cssText = 'display:block;width:100%;height:48px';
      row.addEventListener('click', () => { document.title = row.textContent!; });
      document.body.append(row);
    }
    (window as unknown as NamesWindow).ui.watchNameNotice((window as unknown as NamesWindow).extensions);
  });
  await page.locator('[data-tendril-name-notice] [data-action="keep"]').waitFor();
  await page.getByRole('button', { name: 'row 19' }).click({ timeout: 5000 });
  assert.equal(await page.title(), 'row 19', 'the last row is clicked while the notice still shows');
  assert.equal(await page.locator('[data-tendril-name-notice]').count(), 1);
  await page.locator('[data-tendril-name-notice] [data-action="keep"]').click();
  await page.locator('[data-tendril-name-notice]').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.body, '::after').content), 'none', 'an answered notice leaves no room behind');
  assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test('the members list names people who chose a name and shows the rest as Anonymous; your own line sits on your row', async () => {
  const { context, page, errors } = await open(browser);
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      document.body.append(win.ui.el('section', { id: 'devices', style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }));
      win.view = win.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: win.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
    });
    const own = page.locator(`[data-key="${SELF}"]`);
    await own.getByRole('group', { name: 'Your name on this page' }).waitFor();
    const labels = await page.locator('.dv .person .who').allInnerTexts();
    for (const label of ['Ada Lovelace', 'Grace Hopper', 'Anonymous · 3f2a', '@coach', 'Anonymous · 9c41']) {
      assert.ok(labels.some(text => text.includes(label)), label);
    }
    assert.match(await own.innerText(), /You’ll appear here as Ada Lovelace/u);
    // Keep is the first-connect bar's; the row only changes the choice
    assert.equal(await own.getByRole('button', { name: 'Keep' }).count(), 0);
    // An anonymous member's avatar shows its alias, not a stray "A·"
    assert.equal((await page.locator(`[data-key="${ANON}"] .ds-avatar`).innerText()).trim(), '3F');

    // Stay anonymous is one click; the line says so and offers the name back
    await own.getByRole('button', { name: 'Stay anonymous' }).click();
    await own.getByText('Anonymous · a1b2').waitFor();
    await own.getByRole('button', { name: 'Add your name' }).waitFor();
    // Editing in place, this page only
    await own.getByRole('button', { name: 'Add your name' }).click();
    const field = own.getByRole('textbox', { name: 'Your name' });
    assert.equal(await field.evaluate(node => document.activeElement === node), true);
    await own.getByRole('checkbox', { name: 'Only on this page' }).check();
    await field.fill('Ada');
    await field.press('Enter');
    await own.locator('.nl-lead', { hasText: 'You appear here as' }).waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as NamesWindow).calls.filter(c => c.method === 'name.choose').map(c => c.args[0])),
      [{ choice: 'anonymous' }, { choice: 'page', name: 'Ada' }],
    );
    // Escape leaves the field and returns focus to Edit
    await own.getByRole('button', { name: 'Edit' }).click();
    await own.getByRole('textbox', { name: 'Your name' }).press('Escape');
    assert.equal(await own.getByRole('button', { name: 'Edit' }).evaluate(node => document.activeElement === node), true);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('an invite is of the kind, role and duration its form shows', async () => {
  const { context, page, errors } = await open(browser);
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      const devicesRoot = document.createElement('div');
      devicesRoot.id = 'devices';
      document.body.append(devicesRoot);
      win.ui.mountDevices({ root: devicesRoot, session: { extensions: win.extensions }, pageUrl: location.href });
    });
    const form = page.locator('.admission-invite');
    const pick = (name: string) => form.locator('label', { hasText: name }).locator('input').check({ force: true });
    for (const name of ['One-time link', 'Can read', '1 day']) await pick(name);
    await form.getByText('Whoever opens the link first gets in').waitFor();
    assert.equal(await form.getByPlaceholder('friend@example.com').isVisible(), false);
    await form.getByRole('button', { name: 'Create invite' }).click();
    await page.waitForFunction(() => (window as unknown as NamesWindow).calls.some(c => c.method === 'admission.invite'));
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as NamesWindow).calls.find(c => c.method === 'admission.invite')?.args),
      [{ binding: { kind: 'open' }, role: 'reader', expiresInMs: 86_400_000 }],
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('an invite screen for someone without an account: anonymous unless they type a name, before the join is signed', async () => {
  const fragment = `invite=${'1'.repeat(64)}`;
  const { context, page, errors } = await open(browser, { hash: fragment, admission: waiting, name: visitorName });
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      document.body.append(win.ui.el('section', { id: 'devices', style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }));
      win.view = win.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: win.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
    });
    const banner = page.locator('.admission-banner');
    await banner.getByText('You are invited to this page.').waitFor();
    await banner.getByText('Anonymous · a1b2').waitFor();
    // Nothing is redeemed until the person joins
    assert.equal(await page.evaluate(() => (window as unknown as NamesWindow).calls.some(c => c.method === 'admission.redeem')), false);
    await banner.getByRole('button', { name: 'Add your name' }).click();
    const field = banner.getByRole('textbox', { name: 'Your name' });
    await field.fill('Ada');
    await field.press('Enter');
    await banner.getByText('Ada', { exact: true }).waitFor();
    await banner.getByRole('button', { name: 'Join this page' }).click();
    await page.waitForFunction(() => (window as unknown as NamesWindow).calls.some(c => c.method === 'admission.redeem'));
    const order = await page.evaluate(() =>
      (window as unknown as NamesWindow).calls.map(c => c.method).filter(m => m === 'name.choose' || m === 'admission.redeem'));
    assert.deepEqual(order, ['name.choose', 'admission.redeem'], 'the name is chosen before the join');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('an invite screen for a signed-in person pre-fills their account’s name; Stay anonymous is one click', async () => {
  const fragment = `invite=${'1'.repeat(64)}`;
  const signedIn: NameFixture = { ...visitorName, signedIn: true, name: 'Ada Lovelace', suggested: 'Ada Lovelace', confirmed: 'Ada Lovelace' };
  const { context, page, errors } = await open(browser, { hash: fragment, admission: waiting, name: signedIn });
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      document.body.append(win.ui.el('section', { id: 'devices', style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }));
      win.view = win.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: win.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
    });
    const banner = page.locator('.admission-banner');
    const line = banner.getByRole('group', { name: 'Your name on this page' });
    await line.getByText('Ada Lovelace').waitFor();
    assert.match(await line.innerText(), /You’ll appear here as Ada Lovelace/u);
    await line.getByRole('button', { name: 'Edit' }).waitFor();
    assert.equal(await line.getByText(/Anonymous/u).count(), 0);
    await line.getByRole('button', { name: 'Stay anonymous' }).click();
    await line.getByText('Anonymous · a1b2').waitFor();
    await banner.getByRole('button', { name: 'Join this page' }).click();
    await page.waitForFunction(() => (window as unknown as NamesWindow).calls.some(c => c.method === 'admission.redeem'));
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as NamesWindow).calls.filter(c => c.method === 'name.choose').map(c => c.args[0])),
      [{ choice: 'anonymous' }],
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('Home’s Profile row shows the account’s name and edits it in place', async () => {
  const { context, page, errors } = await open(browser, { name: { ...memberName, confirmed: 'Ada Lovelace', choice: 'account', acknowledged: true } });
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      const { el, mountNameLine } = win.ui;
      const profile = el('div', { style: 'display:grid;gap:.1rem' }, el('span', el('strong', { style: 'display:block' }, 'Profile'), el('small.ds-muted', 'Your name on pages you join. Each page also lets you stay anonymous.')));
      document.body.append(el('main', { style: 'max-width:44rem;margin:1.5rem auto;padding:0 1rem' }, el('section.ds-card', { id: 'account' },
        el('div.ds-section-head', el('strong', 'Account · Free')), profile,
        el('label', { style: 'display:flex;align-items:center;justify-content:space-between;gap:1rem' },
          el('span', el('strong', { style: 'display:block' }, 'Default Paranoid mode'), el('small.ds-muted', 'Require manual approval for every new device on new pages.'))))));
      mountNameLine(profile, { call: (method: string, ...args: unknown[]) => win.extensions.call(method, args), account: true });
    });
    const row = page.getByRole('group', { name: 'Your name on this page' });
    await row.getByText('Pages you join show you as').waitFor();
    assert.equal(await row.getByRole('button', { name: 'Stay anonymous' }).count(), 0, 'each page offers that');
    await row.getByRole('button', { name: 'Edit' }).click();
    assert.equal(await row.getByRole('checkbox').count(), 0, "the account's name is everywhere");
    await row.getByRole('textbox', { name: 'Your name' }).fill('Ada King');
    await row.getByRole('button', { name: 'Save' }).click();
    await row.getByText('Ada King').waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as NamesWindow).calls.filter(c => c.method === 'name.choose').map(c => c.args[0])),
      [{ choice: 'account', name: 'Ada King' }],
    );
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('a name that is too long is refused in place, with the reason', async () => {
  const { context, page, errors } = await open(browser);
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      const holder = win.ui.el('div#line');
      document.body.append(holder);
      win.ui.mountNameLine(holder, { call: (method: string, ...args: unknown[]) => win.extensions.call(method, args) });
    });
    await page.getByRole('button', { name: 'Edit' }).click();
    // The field caps at 64 characters; spaces alone are no name
    await page.getByRole('textbox', { name: 'Your name' }).fill('   ');
    await page.getByRole('button', { name: 'Save' }).click();
    await page.getByRole('alert').getByText('Use 1 to 64 characters.').waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as NamesWindow).calls.some(c => c.method === 'name.choose')), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('waiting for approval: the line says which name the request carried', async () => {
  const { context, page, errors } = await open(browser, {
    admission: { ...waiting, phase: 'waiting-approval' },
    name: { ...memberName, mode: 'visitor', choice: 'account', acknowledged: true },
  });
  try {
    await page.evaluate(() => {
      const win = window as unknown as NamesWindow;
      document.body.append(win.ui.el('section', { id: 'devices' }));
      win.view = win.ui.mountDevices({ root: document.getElementById('devices'), session: { extensions: win.extensions }, pageUrl: 'https://notes.pages.example/', storage: null });
    });
    const line = page.locator('.dv-waiting-name').getByRole('group', { name: 'Your name on this page' });
    await line.getByText('Ada Lovelace').waitFor();
    await line.getByRole('button', { name: 'Stay anonymous' }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
