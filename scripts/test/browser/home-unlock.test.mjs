import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { keyringWorld, until } from '../helpers/keyring-world.mjs';

test('a waiting browser consumes its Home credential across origins by opener or top-level bounce', async () => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const w = await keyringWorld();
  try {
    const context = await browser.newContext();
    const source = await readFile(new URL('../../../session/home-unlock.mjs', import.meta.url), 'utf8');
    const owner = await w.participant();
    await until(() => owner.admission.state.keyringEnroll, 'owner can enroll');
    const logId = owner.session.logId;
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const { keyring } = await owner.admission.call('admission.keyring.enroll', secret, { scope: 'home' });
    await owner.admission.refresh();
    await owner.close();
    let device;
    const newDevice = async () => {
      device = await w.participant();
      await until(() => device.admission.state.phase === 'waiting-admission' && device.admission.state.keyringUnlock, 'new device is waiting');
    };
    await newDevice();
    await context.exposeFunction('admissionRpc', (name, args) => device.admission.call(name, ...args));
    const home = 'https://home.example', child = 'https://child.example';
    await context.route('https://*.example/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/unlock.mjs') return route.fulfill({ contentType: 'text/javascript', body: source });
      const script = url.origin === home ? `
        import { attachHomeUnlockResponder } from '/unlock.mjs';
        const responder = attachHomeUnlockResponder({
          isAllowedOrigin: (origin, id) => origin === '${child}' && id === '${logId}',
          getPageSecret: (origin, id) => origin === '${child}' && id === '${logId}' ? '${secret}' : null,
        });
        document.querySelector('button').onclick = () => responder.openPage('${child}', { logId: '${logId}' });
        const bounce = await responder.handleBounceHash();
        if (bounce.redirectUrl) location.replace(bounce.redirectUrl);` : `
        import { attachChildHomeUnlock, buildHomeBounceUrl } from '/unlock.mjs';
        document.querySelector('button').onclick = () => location.assign(buildHomeBounceUrl({
          homeUrl: '${home}', logId: '${logId}', returnUrl: location.href,
        }));
        attachChildHomeUnlock({ applicationId: 'endpoint-id', extensions: {
          subscribe: () => () => {},
          async call(method, args) {
            const state = await window.admissionRpc(method, args);
            if (method === 'admission.keyring.unlock') document.querySelector('output').value = state.phase;
            return state;
          },
        } });`;
      await route.fulfill({ contentType: 'text/html', body: '<button>Open</button><output></output><script type="module">' + script + '</script>' });
    });
    const page = await context.newPage();
    await page.goto(home);
    const [opened] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button').click()]);
    await opened.waitForFunction(() => document.querySelector('output')?.value === 'admitted');
    assert.equal(device.session.member(device.device.identity.publicKey).admittedBy, keyring);
    await device.close();
    await newDevice();
    const external = await context.newPage();
    await external.goto(child);
    await external.getByRole('button').click();
    await external.waitForFunction(() => document.querySelector('output')?.value === 'admitted');
    assert.equal(device.session.member(device.device.identity.publicKey).admittedBy, keyring);
    assert.equal(new URL(external.url()).hash, '');
  } finally { await browser.close(); await w.close(); }
});
