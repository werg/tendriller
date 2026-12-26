import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from '../../lib/esbuild.ts';

interface SetupWindow extends Window {
  calls: Array<[string, ...unknown[]]>;
  requests: Array<Promise<{ value: unknown } | { error: string }>>;
  start: (request: {
    publicKey: string;
    accountId: string;
    pageId?: string;
    pageTitle?: string;
  }) => void;
}

const helperBundle = (): Promise<string> =>
  build({
    entryPoints: [new URL('../../../docs/tutorial/shared/helpers/home-setup.ts', import.meta.url).pathname],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
  }).then(result => result.outputFiles[0].text);

test('a device that asked to join is let in only after an explicit approval, on Home or on one page as its Home keyring', async () => {
  const module = await helperBundle();
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/setup.mjs' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/setup.mjs' ? module : '<!doctype html><title>Home device approval</title>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await page.evaluate(async () => {
      const url: string = '/setup.mjs';
      const { approveHomeDevice } = await import(url);
      const win = window as unknown as SetupWindow;
      win.calls = [];
      win.requests = [];
      const session = {
        extensions: {
          call: async (name: string, args: unknown[]) => {
            win.calls.push([name, ...args]);
            return name === 'homePages.approve' ? true : { phase: 'admitted' };
          },
        },
      };
      win.start = request => {
        win.requests.push(
          approveHomeDevice(session, request).then(
            (value: unknown) => ({ value }),
            (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
          ),
        );
      };
      win.start({ publicKey: 'ab12'.repeat(976), accountId: 'me@example.test' });
    });
    await page.getByRole('dialog', { name: 'Let this device into your Home?' }).waitFor();
    assert.equal(await page.getByLabel('Device code').textContent(), 'ab12 ab12 ab12 ab12');
    await page.getByRole('button', { name: 'Not now', exact: true }).click();
    const first = await page.evaluate(() => (window as unknown as SetupWindow).requests[0]);
    assert.ok('error' in first);
    assert.match(first.error, /not approved/);
    assert.equal(await page.evaluate(() => (window as unknown as SetupWindow).calls.length), 0);
    // Home's own log
    await page.evaluate(() => (window as unknown as SetupWindow).start({ publicKey: 'ab12'.repeat(976), accountId: 'me@example.test' }));
    await page.getByRole('button', { name: 'Let this device in', exact: true }).click();
    const second = await page.evaluate(() => (window as unknown as SetupWindow).requests[1]);
    assert.deepEqual('value' in second ? second.value : second, { approved: true });
    assert.deepEqual(await page.evaluate(() => (window as unknown as SetupWindow).calls[0]), ['admission.approve', 'ab12'.repeat(976)]);
    // One of the account's pages, as its Home keyring
    await page.evaluate(() => (window as unknown as SetupWindow).start({
      publicKey: 'cd34'.repeat(976),
      accountId: 'me@example.test',
      pageId: 'abcdefghijkl',
      pageTitle: 'Notes',
    }));
    await page.getByRole('dialog', { name: 'Let this device open “Notes”?' }).waitFor();
    await page.getByRole('button', { name: 'Let this device in', exact: true }).click();
    const third = await page.evaluate(() => (window as unknown as SetupWindow).requests[2]);
    assert.deepEqual('value' in third ? third.value : third, { approved: true });
    assert.deepEqual(await page.evaluate(() => (window as unknown as SetupWindow).calls[1]), ['homePages.approve', 'abcdefghijkl', 'cd34'.repeat(976)]);
    assert.equal(await page.getByRole('dialog').count(), 0);
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
