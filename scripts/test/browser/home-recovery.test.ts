import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from '../../lib/esbuild.ts';
import { chromium } from '@playwright/test';

interface RecoveryWindow extends Window {
  actions: string[];
  openRecovery: (mode: string, enabled: boolean) => void;
}

test('Home recovery makes account storage explicit and keeps a saved code usable', async t => {
  const bundle = await build({
    stdin: {
      contents: "export * from './helpers/home-recovery.ts'; export { adoptDesign } from './ui/design.mjs';",
      resolveDir: new URL('../../../docs/tutorial/shared', import.meta.url).pathname,
    },
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  const server = createServer((req, res) => {
    const script = req.url === '/recovery.mjs';
    res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    res.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta name="viewport" content="width=device-width"><title>Home</title>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await page.evaluate(async () => {
      const url: string = '/recovery.mjs';
      const { adoptDesign, openHomeRecoveryDialog } = await import(url);
      const win = window as unknown as RecoveryWindow;
      adoptDesign(); // as on a real page: where a toast lies decides what can be clicked
      win.actions = [];
      let saved: unknown;
      let hosted = false;
      win.openRecovery = (mode, enabled) => {
        void openHomeRecoveryDialog({
          mode,
          enabled,
          configuration: { passkey: 'off' },
          session: {
            extensions: {
              async call(name: string, args: unknown[]) {
                if (name === 'groups.ensureDeclared') return;
                if (name === 'homeRecovery.methods') return { accountStorage: true, passkeyStorage: false, hosted, passkey: false };
                if (name === 'homeRecovery.enable') {
                  saved = args[0];
                  hosted = Boolean((args[1] as { hosted?: boolean } | undefined)?.hosted);
                }
                if (name === 'homeRecovery.open' && args[0] !== saved) throw Error('Enter your saved Home code.');
                win.actions.push(name);
              },
            },
          },
        });
      };
      win.openRecovery('settings', false);
    });
    const account = page.getByRole('button', { name: 'Automatic' });
    await account.waitFor();
    assert.deepEqual(await page.evaluate(() => (window as unknown as RecoveryWindow).actions), []);
    assert.equal(await page.getByLabel('Home recovery code').count(), 0);
    await page.getByRole('button', { name: 'Only I hold the key' }).click();
    assert.equal(await page.getByLabel('Home recovery code').count(), 0);
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    const code = await page.getByLabel('Home recovery code').inputValue();
    await page.getByRole('button', { name: 'I saved my code' }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.evaluate(() => (window as unknown as RecoveryWindow).openRecovery('open', true));
    await page.getByRole('dialog').getByLabel('Home recovery code').fill(code);
    await page.getByRole('button', { name: 'Use my saved code' }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.evaluate(() => (window as unknown as RecoveryWindow).openRecovery('settings', false));
    await account.click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.evaluate(() => (window as unknown as RecoveryWindow).openRecovery('open', true));
    await page.getByRole('button', { name: 'Recover with my account' }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.evaluate(() => (window as unknown as RecoveryWindow).openRecovery('open', true));
    await page.getByRole('dialog').getByText('Recovery code', { exact: true }).click();
    const input = page.getByRole('dialog').getByLabel('Home recovery code', { exact: true });
    await input.fill('bad-code');
    await page.getByRole('button', { name: 'Use my saved code' }).click();
    await page.getByRole('status').filter({ hasText: 'Enter your saved Home code.' }).waitFor();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.evaluate(() => (window as unknown as RecoveryWindow).openRecovery('inbox', true));
    await page.waitForFunction(() => (window as unknown as RecoveryWindow).actions.length === 6);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as RecoveryWindow).actions),
      ['homeRecovery.enable', 'hostKeys.leave', 'homeRecovery.open', 'homeRecovery.enable', 'homeRecovery.openHosted', 'homeRecovery.openHosted'],
    );
    // Leaving the account makes a new key, and the service gives up its own
    await page.evaluate(() => (window as unknown as RecoveryWindow).openRecovery('settings', true));
    await page.getByRole('button', { name: 'Only I hold the key', exact: true }).click();
    await page.getByRole('heading', { name: 'Keep the recovery key yourself' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Other options' }).count(), 0);
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    assert.notEqual(await page.getByLabel('Home recovery code').inputValue(), code);
    await page.getByRole('button', { name: 'I saved my code' }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => (window as unknown as RecoveryWindow).actions.slice(6)), ['homeRecovery.enable', 'hostKeys.leave']);

    // Inline first-run mode renders inside one card (zero modal dialog overlay) and auto-completes hosted setup in 1 click.
    const inlineAuto = await page.evaluate(async () => {
      const url: string = '/recovery.mjs';
      const { openHomeRecoveryDialog } = await import(url);
      const container = document.createElement('main');
      document.body.append(container);
      const calls: Array<[string, boolean]> = [];
      const completed: string[] = [];
      const ok = await openHomeRecoveryDialog({
        mode: 'setup',
        container,
        initialMethod: 'hosted',
        destination: 'Daily Anchor',
        enabled: false,
        configuration: { passkey: 'off' },
        methods: { accountStorage: true, passkeyStorage: false, hosted: false, passkey: false, enrollment: null },
        session: {
          extensions: {
            async call(name: string, args: unknown[]) {
              calls.push([name, Boolean((args[1] as { hosted?: boolean } | undefined)?.hosted)]);
            },
          },
        },
        onComplete: async (m: string) => { completed.push(m); },
      });
      const dialogCount = document.querySelectorAll('dialog').length;
      container.remove();
      return { ok, calls, completed, dialogCount };
    });
    assert.deepEqual(inlineAuto, { ok: true, calls: [['homeRecovery.enable', true]], completed: ['hosted'], dialogCount: 0 });
  } finally {
    await page.close();
  }
});
