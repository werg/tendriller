import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { build } from '../../lib/esbuild.ts';
import { chromium } from '@playwright/test';

interface RecoveryRetryWindow extends Window {
  enabledSeeds: unknown[];
  completedMethods: string[];
  setupResult: boolean | null;
  left: number;
  enabled: Array<{ seed: unknown; hosted?: boolean; expectedEnrollment?: string | null }>;
  calls: string[];
  setup: Promise<boolean>;
}

test('Home setup retries retain the recovery code and do not replace a saved method while completing setup', async t => {
  const bundle = await build({
    entryPoints: [new URL('../../../docs/tutorial/shared/helpers/home-recovery.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  const server = createServer((req, res) => {
    const script = req.url === '/recovery.mjs';
    res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    res.end(script ? bundle.outputFiles[0].text : '<!doctype html><meta name="viewport" content="width=device-width"><title>Home setup</title>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.evaluate(async () => {
    const url: string = '/recovery.mjs';
    const { openHomeRecoveryDialog } = await import(url);
    const win = window as unknown as RecoveryRetryWindow;
    win.enabledSeeds = [];
    win.completedMethods = [];
    win.setupResult = null;
    win.left = 0;
    void openHomeRecoveryDialog({
      mode: 'setup',
      enabled: false,
      configuration: { passkey: 'off' },
      session: {
        extensions: {
          async call(name: string, args: unknown[]) {
            if (name === 'homeRecovery.methods') return { accountStorage: false, passkeyStorage: false };
            if (name === 'hostKeys.leave') { win.left++; return; }
            if (name === 'homeRecovery.enable') {
              win.enabledSeeds.push(args[0]);
              if (win.enabledSeeds.length === 1) throw Error('Your connection dropped. Try again.');
            }
          },
        },
      },
      onComplete: async (method: string) => {
        win.completedMethods.push(method);
        if (win.completedMethods.length === 1) throw Error('Your recovery method is still syncing. Try again.');
      },
    }).then((result: boolean) => { win.setupResult = result; });
  });
  await page.getByRole('button', { name: 'Use a recovery code', exact: true }).click();
  const code = await page.getByLabel('Home recovery code').inputValue();
  await page.getByRole('button', { name: 'I saved my code', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Your connection dropped.' }).waitFor();
  assert.equal(await page.getByLabel('Home recovery code').inputValue(), code);
  await page.getByRole('button', { name: 'I saved my code', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Your recovery method is still syncing.' }).waitFor();
  await page.getByRole('button', { name: 'Try again', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => (window as unknown as RecoveryRetryWindow).setupResult === true);
  const result = await page.evaluate(() => {
    const win = window as unknown as RecoveryRetryWindow;
    return { seeds: win.enabledSeeds, methods: win.completedMethods, left: win.left };
  });
  assert.equal(result.left, 1, 'the service gives up its keys once the code is in place');
  assert.deepEqual(result.seeds, [code.replaceAll('-', ''), code.replaceAll('-', '')]);
  assert.deepEqual(result.methods, ['code', 'code']);
});

test('Choosing "Only I hold the key" after a failed automatic setup makes a new key: the service saw the first', async t => {
  const bundle = await build({
    entryPoints: [new URL('../../../docs/tutorial/shared/helpers/home-recovery.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    write: false,
  });
  const server = createServer((req, res) => {
    const script = req.url === '/recovery.mjs';
    res.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    res.end(script ? bundle.outputFiles[0].text : '<!doctype html><title>Home setup</title>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.evaluate(async () => {
    const url: string = '/recovery.mjs';
    const { openHomeRecoveryDialog } = await import(url);
    const win = window as unknown as RecoveryRetryWindow;
    win.enabled = [];
    win.calls = [];
    let enrollment: string | null = null;
    win.setup = openHomeRecoveryDialog({
      mode: 'setup',
      enabled: false,
      initialMethod: 'hosted',
      configuration: { passkey: 'off' },
      session: {
        extensions: {
          async call(name: string, args: unknown[]) {
            win.calls.push(name);
            if (name === 'homeRecovery.methods') return { accountStorage: true, passkeyStorage: true, enrollment };
            if (name === 'homeRecovery.enable') {
              const opts = (args[1] ?? {}) as { hosted?: boolean; expectedEnrollment?: string | null };
              win.enabled.push({ seed: args[0], ...opts });
              // The service took it, but the answer got lost
              if (opts.hosted) {
                enrollment = 'first';
                throw Error('Your connection dropped. Try again.');
              }
            }
          },
        },
      },
    });
  });
  await page.getByRole('button', { name: 'Choose another option', exact: true }).click();
  await page.getByRole('button', { name: 'Only I hold the key' }).click();
  await page.getByText('What was written before could be read until now.').waitFor();
  await page.getByRole('button', { name: 'Use a recovery code', exact: true }).click();
  const code = (await page.getByLabel('Home recovery code').inputValue()).replaceAll('-', '');
  await page.getByRole('button', { name: 'I saved my code', exact: true }).click();
  assert.equal(await page.evaluate(() => (window as unknown as RecoveryRetryWindow).setup), true);
  const { enabled, calls } = await page.evaluate(() => {
    const win = window as unknown as RecoveryRetryWindow;
    return { enabled: win.enabled, calls: win.calls };
  });
  assert.deepEqual(enabled.map(e => [Boolean(e.hosted), e.expectedEnrollment]), [[true, null], [false, 'first']]);
  assert.equal(enabled[1].seed, code);
  assert.notEqual(enabled[0].seed, code);
  assert.equal(calls.at(-1), 'hostKeys.leave');
});
