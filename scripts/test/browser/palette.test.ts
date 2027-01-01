import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { rewriteRelativeToMjs } from '../../lib/package-types.ts';
import type * as PaletteModule from '../../../docs/tutorial/shared/ui/palette.ts';

type PaletteWindow = Window & typeof globalThis & { palette: typeof PaletteModule; answer: unknown };

const root = new URL('../../../', import.meta.url);

test('the palette runs only what it shows as chosen, and its buttons keep their own keys', { timeout: 60_000 }, async t => {
  const server = createServer(async (request, response) => {
    const name = /^\/ui\/(palette|foundation)\.mjs$/u.exec(request.url ?? '')?.[1];
    response.setHeader('Content-Type', name ? 'text/javascript' : 'text/html');
    response.end(name
      ? rewriteRelativeToMjs(stripTypeScriptTypes(await readFile(new URL(`docs/tutorial/shared/ui/${name}.ts`, root), 'utf8')))
      : '<!doctype html><button id="before">Before</button><script type="module">window.palette = await import("/ui/palette.mjs");</script>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.waitForFunction(() => Boolean((window as unknown as PaletteWindow).palette));
  const pick = (multiple = false) => page.evaluate(many => {
    const win = window as unknown as PaletteWindow;
    win.answer = undefined;
    const options = { title: 'Choose', items: Array.from({ length: 70 }, (_, i) => `choice-${i}`) };
    void (many ? win.palette.promptPick({ ...options, multiple: true }) : win.palette.promptPick(options)).then(value => { win.answer = value; });
  }, multiple);
  const answer = async () => {
    await page.waitForFunction(() => (window as unknown as PaletteWindow).answer !== undefined);
    return page.evaluate(() => (window as unknown as PaletteWindow).answer);
  };
  const activeText = () => page.locator('.tp-item.is-active .tp-label').textContent();

  await pick();
  await page.getByText('Showing 60 of 70').waitFor();
  for (let i = 0; i < 65; i++) await page.keyboard.press('ArrowDown');
  assert.equal(await activeText(), 'choice-59', 'the keys stop at the last choice that is shown');
  assert.equal(await page.locator('.tp-input').getAttribute('aria-activedescendant'), await page.locator('.tp-item.is-active').getAttribute('id'));
  await page.keyboard.press('Enter');
  assert.equal(await answer(), 'choice-59');

  await pick();
  await page.locator('.tp-item', { hasText: 'choice-3' }).first().hover();
  assert.equal(await activeText(), 'choice-3', 'the pointer moves the highlight with the choice');
  await page.keyboard.press('Enter');
  assert.equal(await answer(), 'choice-3');

  await pick(true);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'tp-confirm');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.className), 'tp-esc', 'Tab stays inside the dialog');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  assert.deepEqual(await answer(), ['choice-0'], 'Enter on Confirm confirms, and toggles nothing');

  await pick();
  await page.locator('.tp-esc').focus();
  await page.keyboard.press('Enter');
  assert.equal(await answer(), null, 'Enter on Cancel cancels');
});
