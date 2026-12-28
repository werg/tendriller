import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

// Device linking in the real devices view (docs/tutorial/shared/helpers/devices-view.mjs) and the
// runtime's real QR encoder, in Chromium at desktop and phone sizes. The admission extension is a
// fixture: it records calls and serves the admission state the owner would publish.
// Run: node --test scripts/test/browser/device-linking.test.ts
const root = fileURLToPath(new URL('../../../', import.meta.url));
const SELF = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

interface DeviceState {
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
  members: Record<string, unknown>[];
  keyrings: Record<string, unknown>[];
  pending: Record<string, unknown>[];
  invites: Record<string, unknown>[];
  notices: Record<string, unknown>[];
  error: string | null;
  [key: string]: unknown;
}

interface DeviceLinkingWindow {
  attention: string[];
  calls: { name: string; args: unknown[] }[];
  setAdmission: (next: Partial<DeviceState>) => void;
  view: unknown;
  tendril?: { qrSvg: (text: string) => string };
}

interface MountOptions {
  phase: string;
  viewport: { width: number; height: number };
  mobile?: boolean;
  hash?: string;
  state?: Partial<DeviceState>;
  configuration?: Record<string, unknown> | null;
  confirmAnswer?: boolean;
  recordAttention?: boolean;
}

async function bundle(): Promise<{ view: string; qr: string }> {
  const view = await build({
    entryPoints: [root + 'docs/tutorial/shared/helpers/devices-view.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    plugins: [{
      name: 'tendriller-core',
      setup(b) {
        b.onResolve({ filter: /^@tendriller\/core\/(home-link)$/ }, args => ({ path: root + 'session/' + args.path.split('/').at(-1) + '.ts' }));
      },
    }],
  });
  const qr = await build({
    stdin: { contents: `import { renderQrSvg } from './runtime/src/qr.ts'; window.tendril = { qrSvg: renderQrSvg };`, resolveDir: root, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
  });
  return { view: view.outputFiles[0].text, qr: qr.outputFiles[0].text };
}

const baseState = (phase: string): DeviceState => ({
  phase,
  publicKey: SELF,
  wrapKey: 'c'.repeat(2368),
  subject: 'device',
  mode: 'attested',
  access: 'private',
  administrator: phase === 'admitted',
  canAdmit: phase === 'admitted',
  canWrite: phase === 'admitted',
  ownerGrant: { reader: true, writer: true, administrator: true },
  members: phase === 'admitted' ? [{ publicKey: SELF, label: 'This laptop', administrator: true, writer: true, reader: true, self: true, subject: 'device', via: 'creator' }] : [],
  keyrings: [],
  pending: [],
  invites: [],
  notices: [],
  error: null,
});

async function mount(
  browserInstance: Browser,
  { phase, viewport, mobile = false, hash = '', state = {}, configuration = null, confirmAnswer = true, recordAttention = false }: MountOptions,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browserInstance.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  const page = await context.newPage();
  const { view, qr } = await bundles;
  // The view never opens browser dialogs: it asks in place. Answer that question like a person would.
  page.on('dialog', () => { throw Error('the devices view must not open a browser dialog'); });
  void (async () => {
    try {
      const answer = page.locator(confirmAnswer ? '[data-action="confirm-admit"]' : '[data-action="cancel-admit"]');
      if (hash.startsWith('admit=')) {
        await answer.waitFor({ timeout: 6000 });
        await answer.click();
      }
    } catch { /* the test asserts the outcome */ }
  })();
  // A real origin (like the scanned link), so the view can drop the fragment with history.replaceState.
  await page.route('https://notes.pages.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Notes</title><body></body>' }));
  await page.goto(`https://notes.pages.example/${hash ? '#' + hash : ''}`);
  await page.evaluate(async ({ view: viewCode, qr: qrCode, initial, configuration: cfg, recordAttention: trackAttention }) => {
    const w = window as unknown as DeviceLinkingWindow;
    document.body.innerHTML = '<section id="devices"></section>';
    // What the page hears: the view asking to be brought forward, and saying it no longer needs to be
    w.attention = [];
    const attention = trackAttention
      ? { onAttention: () => w.attention.push('start'), onAttentionEnd: () => w.attention.push('end') }
      : {};
    (0, eval)(qrCode);
    w.calls = [];
    let currentState = initial;
    const listeners = new Set<(event: { topic: string; state: DeviceState }) => void>();
    w.setAdmission = next => {
      currentState = { ...currentState, ...next };
      for (const fn of listeners) fn({ topic: 'admission', state: currentState });
    };
    const session = {
      extensions: {
        subscribe(fn: (event: { topic: string; state: DeviceState }) => void) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        async call(name: string, args: unknown[] = []) {
          w.calls.push({ name, args });
          if (name === 'admission.state' || name === 'admission.refresh') return currentState;
          if (name === 'admission.invite') {
            return {
              inviteId: '1'.repeat(32),
              fragment: `invite=${'1'.repeat(32)}.${'2'.repeat(64)}`,
              link: `https://service.example/invite/abcdefghijkl/${'1'.repeat(32)}#invite=${'1'.repeat(32)}.${'2'.repeat(64)}`,
            };
          }
          if (name === 'admission.approve') {
            w.setAdmission({
              pending: currentState.pending.filter(item => item.publicKey !== args[0]),
              members: [...currentState.members, { publicKey: args[0], label: 'Linux laptop', reader: true, writer: true, administrator: true, subject: 'device' }],
            });
            return { approved: args[0] };
          }
          if (name === 'admission.remove') {
            w.setAdmission({ pending: currentState.pending.filter(item => item.publicKey !== args[0]) });
            return { removed: args[0] };
          }
          return currentState;
        },
      },
    };
    const module = await import(URL.createObjectURL(new Blob([viewCode], { type: 'text/javascript' }))) as {
      mountDevices: (options: Record<string, unknown>) => unknown;
    };
    w.view = module.mountDevices({ root: document.getElementById('devices'), session, pageUrl: 'https://notes.pages.example/', storage: null, configuration: cfg, ...attention });
  }, { view, qr, initial: { ...baseState(phase), ...state }, configuration, recordAttention });
  return { context, page };
}

let browser: Browser | undefined;
let bundles: Promise<{ view: string; qr: string }>;
test.before(async () => {
  bundles = bundle();
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
});

test('a waiting computer shows an admit QR only after the grace period', async () => {
  const { context, page } = await mount(browser!, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 } });
  try {
    assert.equal(await page.locator('.device-link-qr svg').count(), 0, 'no QR while admission may still happen on its own');
    await page.waitForSelector('.device-link-qr svg', { timeout: 6000 });
    const text = await page.locator('.device-link').innerText();
    assert.match(text, /Let this computer in with your phone/);
    assert.match(text, new RegExp(`Check code: ${SELF.slice(-4).toUpperCase()}`));
    // Admission arriving later replaces the code with the member view.
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ phase: 'admitted', canAdmit: true, administrator: true }));
    await page.waitForFunction(() => !document.querySelector('.device-link-qr svg'));
    assert.match(await page.locator('.device-link').innerText(), /Add a device/);
  } finally {
    await context.close();
  }
});

test('phone: a waiting phone is told to open the page on a computer and shows no QR', async () => {
  const { context, page } = await mount(browser!, { phase: 'waiting-admission', viewport: { width: 390, height: 844 }, mobile: true });
  try {
    await page.waitForFunction(() => /open this page on your computer/i.test(document.querySelector('.device-link')?.textContent ?? ''), null, { timeout: 6000 });
    assert.equal(await page.locator('.device-link-qr svg').count(), 0);
  } finally {
    await context.close();
  }
});

test('open pages never show the waiting code', async () => {
  const { context, page } = await mount(browser!, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 }, state: { access: 'read' } });
  try {
    await page.waitForTimeout(4600);
    assert.equal(await page.locator('.device-link-qr svg').count(), 0);
  } finally {
    await context.close();
  }
});

test('a configured Home bridge exposes device authorization without any passkey keyring', async () => {
  const { context, page } = await mount(browser!, {
    phase: 'waiting-admission',
    viewport: { width: 390, height: 844 },
    mobile: true,
    state: { homeSharing: true, keyrings: [], keyringUnlock: false },
  });
  try {
    await page.getByRole('button', { name: 'Open via Home', exact: true }).waitFor();
    assert.equal(await page.locator('[data-home-unlock="unlock"]').count(), 1);
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ phase: 'admitted', homeSharing: true }));
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ homeSharing: false }));
    assert.equal(await page.locator('[data-home-unlock="none"]').count(), 1);
  } finally {
    await context.close();
  }
});

test('a device that never held a key offers Home at once, unless the host keeps a key for the page', async () => {
  for (const centralAccess of [false, true]) {
    const { context, page } = await mount(browser!, {
      phase: 'admitted',
      viewport: { width: 820, height: 1180 },
      recordAttention: true,
      state: { homeSharing: true, waitingForKeys: true, keysLate: false, holdsNoKey: true, centralAccess },
    });
    try {
      await page.locator(`[data-home-unlock="${centralAccess ? 'on' : 'unlock'}"]`).waitFor();
      assert.deepEqual(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).attention), centralAccess ? [] : ['start']);
    } finally {
      await context.close();
    }
  }
});

// A page that changes its keys waits a moment for the new one on each device: that is nothing to tell
// anybody (`waitingForKeys` alone). Once it lasts (`keysLate`), the view asks to be brought forward for
// Home's unlock, and must say so once the keys are there, or the page keeps the Devices sheet open
// over everything (dashboard-pages e2e: "More" could never be clicked).
test('a device that stops waiting for keys ends the attention its Home unlock asked for', async () => {
  const { context, page } = await mount(browser!, {
    phase: 'admitted',
    viewport: { width: 820, height: 1180 },
    recordAttention: true,
    state: { homeSharing: true, keyrings: [{ publicKey: 'c'.repeat(64), scope: 'home' }] },
  });
  try {
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).attention), []);
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ waitingForKeys: true, keysLate: false }));
    assert.equal(await page.locator('[data-home-unlock="on"]').count(), 1);
    assert.deepEqual(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).attention), []);
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ keysLate: true }));
    await page.locator('[data-home-unlock="unlock"]').waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).attention), ['start']);
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ waitingForKeys: false, keysLate: false }));
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).attention), ['start', 'end']);
    // Waiting again asks again, once
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ waitingForKeys: true, keysLate: true }));
    await page.locator('[data-home-unlock="unlock"]').waitFor();
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ phase: 'admitted' }));
    assert.deepEqual(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).attention), ['start', 'end', 'start']);
  } finally {
    await context.close();
  }
});

test('connecting to Home shows as saving until the host holds the keyring\'s keys, then as on', async () => {
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 1280, height: 800 } });
  try {
    // The log names Home's keyring, but the enrollment has not confirmed its keys yet
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ homeSharing: false, keyrings: [{ publicKey: 'c'.repeat(64), scope: 'home', settingUp: true }] }));
    await page.getByText('Connecting this page to your Home…', { exact: true }).waitFor();
    assert.equal(await page.getByText('Home Tendril unlock is on', { exact: true }).count(), 0);
    assert.equal(await page.locator('[data-home-unlock="connecting"]').count(), 1);
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ homeSharing: true, keyrings: [{ publicKey: 'c'.repeat(64), scope: 'home' }] }));
    await page.getByText('Home Tendril unlock is on', { exact: true }).waitFor();
  } finally {
    await context.close();
  }
});

test('a member device shows a single-use invite QR on "Add a device" (keyboard operable)', async () => {
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 1280, height: 800 } });
  try {
    const add = page.getByRole('button', { name: 'Add a device' });
    await add.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('.device-link-qr svg');
    const call = (await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls)).find(c => c.name === 'admission.invite')!;
    const options = call.args[0] as { binding: unknown; role: string; expiresInMs: number };
    assert.deepEqual(options.binding, { kind: 'open' });
    assert.equal(options.role, 'admin');
    assert.equal(options.expiresInMs, 15 * 60_000);
    assert.match(await page.locator('.device-link').innerText(), /works once, for 15 minutes/);
  } finally {
    await context.close();
  }
});

test('a member phone opening a waiting computer\'s code lets exactly that key in after confirming the check code in place', async () => {
  const pending = [{ publicKey: OTHER, label: 'Linux laptop', email: 'friend@example.test', reason: 'account_not_authorized' }];
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=${OTHER}`, state: { pending } });
  try {
    await page.waitForFunction(() => (window as unknown as DeviceLinkingWindow).calls.some(c => c.name === 'admission.approve'), null, { timeout: 6000 });
    const approve = (await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls)).find(c => c.name === 'admission.approve')!;
    assert.deepEqual(approve.args, [OTHER]);
    await page.waitForFunction(() => /that device is in/i.test(document.querySelector('.admission-banner')?.textContent ?? ''));
    assert.equal(await page.evaluate(() => location.hash), '', 'the admit fragment is dropped from the address bar');
  } finally {
    await context.close();
  }
});

test('declining the confirmation lets nobody in', async () => {
  const pending = [{ publicKey: OTHER, label: 'Unknown laptop', email: 'stranger@example.test', reason: 'account_not_authorized' }];
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=${OTHER}`, state: { pending }, confirmAnswer: false });
  try {
    await page.waitForFunction(() => /not let in/i.test(document.querySelector('.admission-banner')?.textContent ?? ''), null, { timeout: 6000 });
    assert.equal((await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls)).some(c => c.name === 'admission.approve'), false);
  } finally {
    await context.close();
  }
});

test('an email invite shares the service invite route, never the owner page link', async () => {
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true });
  try {
    await page.getByLabel('Invitee email').fill('friend@example.test');
    await page.getByRole('button', { name: 'Create invite' }).click();
    const field = page.getByLabel('Invite link');
    await field.waitFor();
    const value = await field.inputValue();
    assert.match(value, /^https:\/\/service\.example\/invite\/abcdefghijkl\/1{32}#invite=1{32}\.2{64}$/);
    assert.ok(!value.startsWith('https://notes.pages.example/'));
  } finally {
    await context.close();
  }
});

test('a page URL too long for a QR code falls back to a plain link instead of breaking the view', async () => {
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 1280, height: 800 } });
  try {
    await page.evaluate(() => { (window as unknown as DeviceLinkingWindow).tendril!.qrSvg = () => { throw Error('QR payload too large'); }; });
    await page.getByRole('button', { name: 'Add a device' }).click();
    await page.waitForSelector('.device-link a');
    assert.match(await page.locator('.device-link').innerText(), /Open this link on your phone/);
    assert.match(await page.locator('#devices h2').innerText(), /Devices and access/, 'the rest of the view still renders');
  } finally {
    await context.close();
  }
});

test('a notice names the new device, and Dismiss keeps it dismissed', async () => {
  const notice = { id: `new-${OTHER}`, at: 1, kind: 'new-device', subject: 'device', publicKey: OTHER, label: 'Sam’s phone' };
  const { context, page } = await mount(browser!, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true });
  try {
    await page.evaluate(value => (window as unknown as DeviceLinkingWindow).setAdmission({ notices: [value] }), notice);
    const item = page.locator('[data-kind="new-device"]');
    await item.waitFor();
    assert.match(await item.innerText(), /Sam’s phone \(bbbbbbbb…bbbb\)/u);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the notice fits the width');
    await item.getByRole('button', { name: 'Dismiss' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[data-kind="new-device"]'));
    // The same notice (stable id) arriving again stays dismissed.
    await page.evaluate(value => (window as unknown as DeviceLinkingWindow).setAdmission({ notices: [value] }), notice);
    assert.equal(await item.count(), 0);
  } finally {
    await context.close();
  }
});

// Another device of an account that already uses the page (paranoid page, or no member online):
// the new device waits with its fingerprint and continues by itself; an administrator sees the
// request with the same fingerprint and approves or denies it in one action.
const FINGERPRINT = 'aaaa aaaa aaaa aaaa';
test('a new device waits for an administrator with its fingerprint and continues without a reload', async () => {
  const { context, page } = await mount(browser!, {
    phase: 'waiting-approval',
    viewport: { width: 390, height: 844 },
    mobile: true,
    state: { paranoid: true, fingerprint: FINGERPRINT },
  });
  try {
    const banner = page.locator('.admission-banner');
    await banner.waitFor();
    const text = await banner.innerText();
    assert.match(text, new RegExp(`Device fingerprint: ${FINGERPRINT}`));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the banner fits the width');
    // Approval arrives: the view moves on without a reload.
    await page.evaluate(() => (window as unknown as DeviceLinkingWindow).setAdmission({ phase: 'admitted', accountRole: 'reader', administrator: false, canWrite: false }));
    await page.waitForFunction(() => (document.querySelector('.admission-banner') as HTMLElement | null)?.hidden === true);
  } finally {
    await context.close();
  }
});

test('an administrator sees "<account> wants to add a new device" with the fingerprint, and approves or denies it from the keyboard', async () => {
  const requests = [OTHER, 'd'.repeat(64)].map((publicKey, index) => ({
    publicKey,
    subject: 'device',
    label: 'acct_bob',
    accountId: 'acct_bob',
    displayName: 'Bob',
    requestedAtMs: 1,
    reason: 'paranoid_mode',
    fingerprint: `${publicKey.slice(0, 4)} ${publicKey.slice(4, 8)} ${publicKey.slice(8, 12)} ${publicKey.slice(12, 16)}`,
    accountRole: index === 0 ? 'reader' : 'writer',
  }));
  const { context, page } = await mount(browser!, {
    phase: 'admitted',
    viewport: { width: 390, height: 844 },
    mobile: true,
    state: { paranoid: true, pending: requests },
  });
  try {
    const first = page.locator('[data-account-role="reader"]');
    await first.waitFor();
    const text = await first.innerText();
    assert.match(text, /Bob wants to add a new device/);
    assert.match(text, /fingerprint bbbb bbbb bbbb bbbb/);
    assert.match(text, /joins able to read/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the request fits the width');
    await first.getByRole('button', { name: 'Approve this device' }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[data-account-role="reader"]'));
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls.filter(call => call.name === 'admission.approve').map(call => call.args[0])),
      [OTHER],
    );
    const second = page.locator('[data-account-role="writer"]');
    await second.getByRole('button', { name: 'Deny' }).focus();
    await page.keyboard.press('Enter');
    // Denying asks in place first; confirm from the keyboard too.
    await second.locator('[data-action="confirm-deny"]').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[data-account-role="writer"]'));
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls.filter(call => call.name === 'admission.remove').map(call => call.args[0])),
      ['d'.repeat(64)],
    );
  } finally {
    await context.close();
  }
});

test('removing a device from Home confirms what it removes on Home\'s pages, then removes it from Home once', async () => {
  const { context, page } = await mount(browser!, {
    phase: 'admitted',
    viewport: { width: 390, height: 844 },
    configuration: { homeSetup: { kind: 'account' } },
    state: { members: [...baseState('admitted').members, { publicKey: OTHER, label: 'Old phone', subject: 'device', reader: true, writer: true }] },
  });
  try {
    await page.getByRole('button', { name: 'Remove from Home', exact: true }).click();
    await page.getByText('Remove Old phone from Home? Pages Home manages drop the same device', { exact: false }).waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls.some(c => c.name === 'admission.removeHomeDevice')), false);
    await page.locator('.ds-confirm button').filter({ hasText: /Remove/ }).click();
    await page.waitForFunction(() => (window as unknown as DeviceLinkingWindow).calls.some(c => c.name === 'admission.removeHomeDevice'));
    assert.equal(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls.filter(c => c.name === 'admission.removeHomeDevice').length), 1);
    assert.equal(await page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls.some(c => c.name === 'admission.remove')), false);
  } finally {
    await context.close();
  }
});

test('ML-DSA-65 public keys (3904 hex chars) fit in a QR code via sha256 token and admit the exact pending device', async () => {
  const { createHash } = await import('node:crypto');
  const ML_KEY = `${'f'.repeat(3900)}9a7c`;
  const digest = createHash('sha256').update(ML_KEY).digest('hex');

  // 1. Waiting desktop with a 3904-char ML-DSA-65 key renders a real QR code (not the fallback link).
  const desktop = await mount(browser!, { phase: 'waiting-admission', viewport: { width: 1280, height: 800 }, state: { publicKey: ML_KEY, members: [] } });
  try {
    await desktop.page.waitForSelector('.device-link-qr svg', { timeout: 8000 });
    assert.equal(await desktop.page.locator('.device-link-fallback').count(), 0);
    assert.match(await desktop.page.locator('.device-link').innerText(), /Check code: 9A7C/);
  } finally {
    await desktop.context.close();
  }

  // 2. Member phone opening the compact `#admit=sha256:<digest>` QR link approves the exact 3904-char key.
  const pending = [{ publicKey: ML_KEY, label: 'Workstation', email: 'owner@example.test', reason: 'paranoid_mode' }];
  const phone = await mount(browser!, { phase: 'admitted', viewport: { width: 390, height: 844 }, mobile: true, hash: `admit=sha256:${digest}`, state: { pending } });
  try {
    await phone.page.waitForFunction(() => (window as unknown as DeviceLinkingWindow).calls.some(c => c.name === 'admission.approve'), null, { timeout: 6000 });
    const approve = (await phone.page.evaluate(() => (window as unknown as DeviceLinkingWindow).calls)).find(c => c.name === 'admission.approve')!;
    assert.deepEqual(approve.args, [ML_KEY]);
    await phone.page.waitForFunction(() => /that device is in/i.test(document.querySelector('.admission-banner')?.textContent ?? ''));
  } finally {
    await phone.context.close();
  }
});
