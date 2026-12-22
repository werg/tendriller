import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';

// Device linking in the real devices view (docs/tutorial/shared/helpers/devices-view.mjs) and the
// runtime's real QR encoder, in Chromium at desktop and phone sizes. The admission extension is a
// fixture: it records calls and serves the admission state the owner would publish.
// Run: node --test scripts/test/browser/device-linking.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const SELF = 'a'.repeat(64), OTHER = 'b'.repeat(64);

async function bundle() {
  const view = await build({
    entryPoints: [root + 'docs/tutorial/shared/helpers/devices-view.mjs'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    plugins: [{
      name: 'tendriller-core',
      setup(b) {
        b.onResolve({ filter: /^@tendriller\/core\/(home-link)$/ }, args => ({ path: root + 'session/' + args.path.split('/').at(-1) + '.mjs' }));
      },
    }],
  });
  const qr = await build({ stdin: { contents: `import { renderQrSvg } from './runtime/src/qr.ts'; window.tendril = { qrSvg: renderQrSvg };`, resolveDir: root, loader: 'ts' },
    bundle: true, write: false, format: 'iife', platform: 'browser' });
  return { view: view.outputFiles[0].text, qr: qr.outputFiles[0].text };
}

const baseState = phase => ({
  phase, publicKey: SELF, wrapKey: 'c'.repeat(2368), subject: 'device', mode: 'attested', access: 'private', administrator: phase === 'admitted',
  canAdmit: phase === 'admitted', canWrite: phase === 'admitted', ownerGrant: { reader: true, writer: true, administrator: true },
  members: phase === 'admitted' ? [{ publicKey: SELF, label: 'This laptop', administrator: true, writer: true, reader: true, self: true, subject: 'device', via: 'creator' }] : [],
  pending: [], invites: [], notices: [], error: null,
});

async function mount(browser, { phase, viewport, mobile = false, hash = '', state = {}, configuration = null, confirmAnswer = true, recordAttention = false }) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  const page = await context.newPage();
  const { view, qr } = await bundles;
  // The view never opens browser dialogs: it asks in place. Answer that question like a person would.
  page.on('dialog', () => { throw Error('the devices view must not open a browser dialog'); });
  void (async () => { try {
    const answer = page.locator(confirmAnswer ? '[data-action="confirm-admit"]' : '[data-action="cancel-admit"]');
    if (hash.startsWith('admit=')) { await answer.waitFor({ timeout: 6000 }); await answer.click(); }
  } catch { /* the test asserts the outcome */ } })();
  // A real origin (like the scanned link), so the view can drop the fragment with history.replaceState.
  await page.route('https://notes.pages.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Notes</title><body></body>' }));
  await page.goto(`https://notes.pages.example/${hash ? '#' + hash : ''}`);
  await page.evaluate(async ({ view, qr, initial, configuration, recordAttention }) => {
    document.body.innerHTML = '<section id="devices"></section>';
    // What the page hears: the view asking to be brought forward, and saying it no longer needs to be
    window.attention = [];
    const attention = recordAttention ? { onAttention: () => window.attention.push('start'), onAttentionEnd: () => window.attention.push('end') } : {};
    (0, eval)(qr);
    window.calls = [];
    let state = initial; const listeners = new Set();
    window.setAdmission = next => { state = { ...state, ...next }; for (const fn of listeners) fn({ topic: 'admission', state }); };
    const session = { extensions: {
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async call(name, args) {
        window.calls.push({ name, args });
        if (name === 'admission.state' || name === 'admission.refresh') return state;
        if (name === 'admission.invite') return { inviteId: '1'.repeat(32), fragment: `invite=${'1'.repeat(32)}.${'2'.repeat(64)}`,
          link: `https://service.example/invite/abcdefghijkl/${'1'.repeat(32)}#invite=${'1'.repeat(32)}.${'2'.repeat(64)}` };
        if (name === 'admission.approve') { window.setAdmission({ pending: state.pending.filter(item => item.publicKey !== args[0]), members: [...state.members, { publicKey: args[0], label: 'Linux laptop', reader: true, writer: true, administrator: true, subject: 'device' }] }); return { approved: args[0] }; }
        if (name === 'admission.remove') { window.setAdmission({ pending: state.pending.filter(item => item.publicKey !== args[0]) }); return { removed: args[0] }; }
        return state;
      } } };
    const module = await import(URL.createObjectURL(new Blob([view], { type: 'text/javascript' })));
    window.view = module.mountDevices({ root: document.getElementById('devices'), session, pageUrl: 'https://notes.pages.example/', storage: null, configuration, ...attention });
  }, { view, qr, initial: { ...baseState(phase), ...state }, configuration, recordAttention });
  return { context, page };
}

let browser, bundles;
test.before(async () => { bundles = bundle(); browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); });

for (const [label, viewport] of [['desktop', { width: 1280, height: 800 }], ['narrow desktop', { width: 760, height: 900 }]]) {
  test(`${label}: a waiting computer shows an admit QR only after the grace period`, async () => {
    const { context, page } = await mount(browser, { phase: 'waiting-admission', viewport });
    try {
      assert.equal(await page.locator('.device-link-qr svg').count(), 0, 'no QR while admission may still happen on its own');
      await page.waitForSelector('.device-link-qr svg', { timeout: 6000 });
      const text = await page.locator('.device-link').innerText();
      assert.match(text, /Let this computer in with your phone/);
      assert.match(text, new RegExp(`Check code: ${SELF.slice(-4).toUpperCase()}`));
      // Admission arriving later replaces the code with the member view.
      await page.evaluate(() => window.setAdmission({ phase: 'admitted', canAdmit: true, administrator: true }));
      await page.waitForFunction(() => !document.querySelector('.device-link-qr svg'));
      assert.match(await page.locator('.device-link').innerText(), /Add a device/);
    } finally { await context.close(); }
  });
}

test('phone: a waiting phone is told to open the page on a computer and shows no QR', async () => {
  const { context, page } = await mount(browser, { phase: 'waiting-admission', viewport: { width: 390, height: 844 }, mobile: true });
  try {
    await page.waitForFunction(() => /open this page on your computer/i.test(document.querySelector('.device-link')?.textContent ?? ''), null, { timeout: 6000 });
    assert.equal(await page.locator('.device-link-qr svg').count(), 0);
  } finally { await context.close(); }
});

test('open pages never show the waiting code', async () => {
  const { context, page } = await mount(browser, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 }, state: { access: 'read' } });
  try {
    await page.waitForTimeout(4600);
    assert.equal(await page.locator('.device-link-qr svg').count(), 0);
  } finally { await context.close(); }
});

test('a configured Home bridge exposes device authorization without any passkey keyring',async()=>{
  const {context,page}=await mount(browser,{phase:'waiting-admission',viewport:{width:390,height:844},mobile:true,
    state:{homeSharing:true,keyrings:[],keyringUnlock:false}});
  try {
    await page.getByRole('button',{name:'Open via Home',exact:true}).waitFor();
    assert.equal(await page.locator('[data-home-unlock="unlock"]').count(),1);
    await page.evaluate(()=>window.setAdmission({phase:'admitted',homeSharing:true}));
    await page.getByText('Home Tendril unlock is on',{exact:true}).waitFor();
    await page.evaluate(()=>window.setAdmission({homeSharing:false}));
    assert.equal(await page.locator('[data-home-unlock="none"]').count(),1);
  }finally{await context.close();}
});

// A device that turns central access off rotates the page keys as it reopens: for a moment its
// state shows the new epoch before it holds that epoch's key (waiting for keys). The view asks to be
// brought forward for Home's unlock, and must say so once the keys are there, or the page keeps
// the Devices sheet open over everything (dashboard-pages e2e: "More" could never be clicked).
test('a device that stops waiting for keys ends the attention its Home unlock asked for', async () => {
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 820, height: 1180 }, recordAttention: true,
    state: { homeSharing: true, keyrings: [{ publicKey: 'c'.repeat(64), scope: 'home' }] } });
  try {
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.attention), []);
    await page.evaluate(() => window.setAdmission({ waitingForKeys: true }));
    await page.locator('[data-home-unlock="unlock"]').waitFor();
    assert.deepEqual(await page.evaluate(() => window.attention), ['start']);
    await page.evaluate(() => window.setAdmission({ waitingForKeys: false }));
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.attention), ['start', 'end']);
    // Waiting again asks again, once
    await page.evaluate(() => window.setAdmission({ waitingForKeys: true }));
    await page.locator('[data-home-unlock="unlock"]').waitFor();
    await page.evaluate(() => window.setAdmission({ phase: 'admitted' }));
    assert.deepEqual(await page.evaluate(() => window.attention), ['start', 'end', 'start']);
  } finally { await context.close(); }
});

test('connecting to Home shows as saving until the host holds the keyring\'s keys, then as on', async () => {
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 1280, height: 800 } });
  try {
    // The log names Home's keyring, but the enrollment has not confirmed its keys yet
    await page.evaluate(() => window.setAdmission({ homeSharing: false, keyrings: [{ publicKey: 'c'.repeat(64), scope: 'home', settingUp: true }] }));
    await page.getByText('Connecting this page to your Home…', { exact: true }).waitFor();
    assert.equal(await page.getByText('Home Tendril unlock is on', { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-home-unlock="connecting"]').count(), 1);
    await page.evaluate(() => window.setAdmission({ homeSharing: true, keyrings: [{ publicKey: 'c'.repeat(64), scope: 'home' }] }));
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
  } finally { await context.close(); }
});

test('a member device shows a single-use invite QR on "Add a device" (keyboard operable)', async () => {
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 1280, height: 800 } });
  try {
    const add = page.getByRole('button', { name: 'Add a device' });
    await add.focus(); await page.keyboard.press('Enter');
    await page.waitForSelector('.device-link-qr svg');
    const call = (await page.evaluate(() => window.calls)).find(c => c.name === 'admission.invite');
    assert.deepEqual(call.args[0].binding, { kind: 'open' });
    assert.equal(call.args[0].role, 'admin');
    assert.equal(call.args[0].expiresInMs, 15 * 60_000);
    assert.match(await page.locator('.device-link').innerText(), /works once, for 15 minutes/);
  } finally { await context.close(); }
});

test('a member phone opening a waiting computer\'s code lets exactly that key in after confirming the check code in place', async () => {
  const pending = [{ publicKey: OTHER, label: 'Linux laptop', email: 'friend@example.test', reason: 'account_not_authorized' }];
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=${OTHER}`, state: { pending } });
  try {
    await page.waitForFunction(() => window.calls.some(c => c.name === 'admission.approve'), null, { timeout: 6000 });
    const approve = (await page.evaluate(() => window.calls)).find(c => c.name === 'admission.approve');
    assert.deepEqual(approve.args, [OTHER]);
    await page.waitForFunction(() => /that device is in/i.test(document.querySelector('.admission-banner')?.textContent ?? ''));
    assert.equal(await page.evaluate(() => location.hash), '', 'the admit fragment is dropped from the address bar');
  } finally { await context.close(); }
});

test('declining the confirmation lets nobody in', async () => {
  const pending = [{ publicKey: OTHER, label: 'Unknown laptop', email: 'stranger@example.test', reason: 'account_not_authorized' }];
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=${OTHER}`, state: { pending }, confirmAnswer: false });
  try {
    await page.waitForFunction(() => /not let in/i.test(document.querySelector('.admission-banner')?.textContent ?? ''), null, { timeout: 6000 });
    assert.equal((await page.evaluate(() => window.calls)).some(c => c.name === 'admission.approve'), false);
  } finally { await context.close(); }
});

test('an email invite shares the service invite route, never the owner page link', async () => {
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true });
  try {
    await page.getByLabel('Invitee email').fill('friend@example.test');
    await page.getByRole('button', { name: 'Create invite' }).click();
    const field = page.getByLabel('Invite link');
    await field.waitFor();
    const value = await field.inputValue();
    assert.match(value, /^https:\/\/service\.example\/invite\/abcdefghijkl\/1{32}#invite=1{32}\.2{64}$/);
    assert.ok(!value.startsWith('https://notes.pages.example/'));
  } finally { await context.close(); }
});

test('a page URL too long for a QR code falls back to a plain link instead of breaking the view', async () => {
  const { context, page } = await mount(browser, { phase: 'admitted', viewport: { width: 1280, height: 800 } });
  try {
    await page.evaluate(() => { window.tendril.qrSvg = () => { throw Error('QR payload too large'); }; });
    await page.getByRole('button', { name: 'Add a device' }).click();
    await page.waitForSelector('.device-link a');
    assert.match(await page.locator('.device-link').innerText(), /Open this link on your phone/);
    assert.match(await page.locator('#devices h2').innerText(), /Devices and access/, 'the rest of the view still renders');
  } finally { await context.close(); }
});

for (const [label, viewport, mobile] of /** @type {[string, { width: number, height: number }, boolean][]} */ ([['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 844 }, true]])) {
  test(`${label}: a discarded snapshot is a plain security notice naming the member, and Dismiss keeps it dismissed`, async () => {
    const sealer = 'e'.repeat(64);
    const notice = { id: 'snapshot-eeeeeeeeeeeeeeee-9999999999999999', at: 1, kind: 'snapshot-rejected', publicKey: sealer, label: 'Sam’s phone', reason: 'replay_mismatch', trusted: false };
    const { context, page } = await mount(browser, { phase: 'admitted', viewport, mobile });
    try {
      assert.equal(await page.locator('[data-kind="snapshot-rejected"]').count(), 0);
      await page.evaluate(value => window.setAdmission({ notices: [value] }), notice);
      const item = page.locator('[data-kind="snapshot-rejected"]');
      await item.waitFor();
      assert.equal((await item.innerText()).split('\n')[0].replace(/Dismiss$/u, '').trim(),
        `A snapshot from Sam’s phone (${sealer.slice(0, 8)}…${sealer.slice(-4)}) did not match the page’s history and was discarded.`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the notice fits the width');
      await item.getByRole('button', { name: 'Dismiss' }).focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[data-kind="snapshot-rejected"]'));
      // The same notice (stable id) arriving again stays dismissed.
      await page.evaluate(value => window.setAdmission({ notices: [value] }), notice);
      assert.equal(await page.locator('[data-kind="snapshot-rejected"]').count(), 0);
      // An unknown sealer is still named by its key.
      await page.evaluate(value => window.setAdmission({ notices: [{ ...value, id: 'snapshot-other', label: null }] }), notice);
      await page.locator('[data-kind="snapshot-rejected"]').waitFor();
      assert.match(await page.locator('[data-kind="snapshot-rejected"]').innerText(), /^A snapshot from a member \(eeeeeeee…eeee\) did not match/u);
    } finally { await context.close(); }
  });
}

// Another device of an account that already uses the page (paranoid page, or no member online):
// the new device waits with its fingerprint and continues by itself; an administrator sees the
// request with the same fingerprint and approves or denies it in one action.
const FINGERPRINT = 'aaaa aaaa aaaa aaaa';
for (const [label, viewport, mobile] of /** @type {[string, { width: number, height: number }, boolean][]} */ ([['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 844 }, true]])) {
  test(`${label}: a new device of a member account waits for an administrator with its fingerprint and continues without a reload`, async () => {
    const { context, page } = await mount(browser, { phase: 'waiting-approval', viewport, mobile, state: { paranoid: true, accountRole: 'reader', fingerprint: FINGERPRINT } });
    try {
      const banner = page.locator('.admission-banner');
      await banner.waitFor();
      const text = await banner.innerText();
      assert.match(text, /new device of an account that already uses this page/);
      assert.match(text, /administrator must approve it/);
      assert.match(text, /able to read/);
      assert.match(text, new RegExp(`Device fingerprint: ${FINGERPRINT}`));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the banner fits the width');
      // Approval arrives: the view moves on without a reload.
      await page.evaluate(() => window.setAdmission({ phase: 'admitted', accountRole: null, administrator: false, canWrite: false }));
      await page.waitForFunction(() => document.querySelector('.admission-banner')?.hidden === true);
    } finally { await context.close(); }
  });
}

test('a new device of a member account on a page with nobody online waits for a member to come online', async () => {
  const { context, page } = await mount(browser, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 }, state: { accountRole: 'writer', fingerprint: FINGERPRINT } });
  try {
    const text = await page.locator('.admission-banner').innerText();
    assert.match(text, /Waiting for a member to come online/);
    assert.match(text, /able to edit/);
    assert.match(text, new RegExp(FINGERPRINT));
  } finally { await context.close(); }
});

test('a declined device says so and how to try again', async () => {
  const { context, page } = await mount(browser, { phase: 'waiting-approval', viewport: { width: 1280, height: 800 }, state: { paranoid: true, denied: true, fingerprint: FINGERPRINT } });
  try {
    assert.match(await page.locator('.admission-banner').innerText(), /An administrator declined this browser\. Ask them to approve it, then reload/);
  } finally { await context.close(); }
});

for (const [label, viewport, mobile] of /** @type {[string, { width: number, height: number }, boolean][]} */ ([['desktop', { width: 1280, height: 800 }, false], ['phone', { width: 390, height: 844 }, true]])) {
  test(`${label}: an administrator sees "<account> wants to add a new device" with the fingerprint, and approves or denies it from the keyboard`, async () => {
    const requests = [OTHER, 'd'.repeat(64)].map((publicKey, index) => ({ publicKey, subject: 'device', label: 'Browser device', accountId: 'acct_bob', email: 'bob@example.test',
      inviteId: null, issuedAt: 1, expiresAt: 2, reason: 'paranoid_mode', fingerprint: `${publicKey.slice(0, 4)} ${publicKey.slice(4, 8)} ${publicKey.slice(8, 12)} ${publicKey.slice(12, 16)}`, accountRole: index === 0 ? 'reader' : 'writer' }));
    const { context, page } = await mount(browser, { phase: 'admitted', viewport, mobile, state: { paranoid: true, pending: requests } });
    try {
      const first = page.locator('[data-account-role="reader"]');
      await first.waitFor();
      const text = await first.innerText();
      assert.match(text, /bob@example\.test wants to add a new device/);
      assert.match(text, /fingerprint bbbb bbbb bbbb bbbb/);
      assert.match(text, /joins able to read/);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the request fits the width');
      await first.getByRole('button', { name: 'Approve this device' }).focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[data-account-role="reader"]'));
      assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.name === 'admission.approve').map(call => call.args[0])), [OTHER]);
      const second = page.locator('[data-account-role="writer"]');
      await second.getByRole('button', { name: 'Deny' }).focus();
      await page.keyboard.press('Enter');
      // Denying asks in place first; confirm from the keyboard too.
      await second.locator('[data-action="confirm-deny"]').focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[data-account-role="writer"]'));
      assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.name === 'admission.remove').map(call => call.args[0])), ['d'.repeat(64)]);
    } finally { await context.close(); }
  });
}


test('removing a device from Home confirms what it removes on Home\'s pages, then removes it from Home once',async()=>{
  const {context,page}=await mount(browser,{phase:'admitted',viewport:{width:390,height:844},configuration:{homeSetup:{kind:'account'}},state:{members:[...baseState('admitted').members,{publicKey:OTHER,label:'Old phone',subject:'device',reader:true,writer:true}]}});
  try{
    await page.getByRole('button',{name:'Remove from Home',exact:true}).click();
    await page.getByText('Remove Old phone from Home? Pages Home manages drop the same device',{exact:false}).waitFor();
    assert.equal(await page.evaluate(()=>window.calls.some(c=>c.name==='admission.removeHomeDevice')),false);
    await page.locator('.ds-confirm button').filter({hasText:/Remove/}).click();
    await page.waitForFunction(()=>window.calls.some(c=>c.name==='admission.removeHomeDevice'));
    assert.equal(await page.evaluate(()=>window.calls.filter(c=>c.name==='admission.removeHomeDevice').length),1);
    assert.equal(await page.evaluate(()=>window.calls.some(c=>c.name==='admission.remove')),false);
  }finally{await context.close();}
});

test('waiting-admission hides the empty member count, keeps dark-mode contrast legible, and uses link copy when QR fallback triggers', async () => {
  const { context, page } = await mount(browser, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 }, state: { members: [] } });
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => { window.tendril.qrSvg = () => null; });
    assert.equal(await page.locator('.admission-summary').isVisible(), false, '0 with access should stay hidden while waiting');
    // Wait past LINK_GRACE_MS (4 s) for the fallback phone-link card to appear.
    await page.waitForSelector('.device-link-fallback', { timeout: 8000 });
    const linkText = await page.locator('.device-link').innerText();
    assert.match(linkText, /Open this link on your phone/);
    assert.match(linkText, /Copy link/);
    assert.doesNotMatch(linkText, /Point your phone’s camera at this code/);
    // Verify text inside the waiting banner and link card uses light ink in dark mode (not dark-on-dark).
    const bannerColor = await page.locator('.admission-banner').evaluate(el => getComputedStyle(el).color);
    const [r, g, b] = bannerColor.match(/\d+/g).map(Number);
    assert.ok(r > 180 && g > 180 && b > 180, `expected light ink on dark banner, got ${bannerColor}`);
  } finally { await context.close(); }
});

test('ML-DSA-65 public keys (3904 hex chars) fit in a QR code via sha256 token and admit the exact pending device', async () => {
  const { createHash } = await import('node:crypto');
  const ML_KEY = `${'f'.repeat(3900)}9a7c`;
  const digest = createHash('sha256').update(ML_KEY).digest('hex');

  // 1. Waiting desktop with a 3904-char ML-DSA-65 key renders a real QR code (not the fallback link).
  const desktop = await mount(browser, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 }, state: { publicKey: ML_KEY, members: [] } });
  try {
    await desktop.page.waitForSelector('.device-link-qr svg', { timeout: 8000 });
    assert.equal(await desktop.page.locator('.device-link-fallback').count(), 0);
    assert.match(await desktop.page.locator('.device-link').innerText(), /Check code: 9A7C/);
  } finally { await desktop.context.close(); }

  // 2. Member phone opening the compact `#admit=sha256:<digest>` QR link approves the exact 3904-char key.
  const pending = [{ publicKey: ML_KEY, label: 'Workstation', email: 'owner@example.test', reason: 'paranoid_mode' }];
  const phone = await mount(browser, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=sha256:${digest}`, state: { pending } });
  try {
    await phone.page.waitForFunction(() => window.calls.some(c => c.name === 'admission.approve'), null, { timeout: 6000 });
    const approve = (await phone.page.evaluate(() => window.calls)).find(c => c.name === 'admission.approve');
    assert.deepEqual(approve.args, [ML_KEY]);
    await phone.page.waitForFunction(() => /that device is in/i.test(document.querySelector('.admission-banner')?.textContent ?? ''));
  } finally { await phone.context.close(); }

  // 3. Full 3904-char `#admit=<key>` links are also accepted.
  const phoneFull = await mount(browser, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=${ML_KEY}`, state: { pending } });
  try {
    await phoneFull.page.waitForFunction(() => window.calls.some(c => c.name === 'admission.approve'), null, { timeout: 6000 });
    const approve = (await phoneFull.page.evaluate(() => window.calls)).find(c => c.name === 'admission.approve');
    assert.deepEqual(approve.args, [ML_KEY]);
  } finally { await phoneFull.context.close(); }
});
