import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import type { AddressInfo } from 'node:net';
import { chromium } from '@playwright/test';
import { rewriteRelativeToMjs } from '../../lib/package-types.ts';

const root = new URL('../../../', import.meta.url);
const PAGE = `<!doctype html><textarea id="field" aria-label="Message"></textarea><button id="other">Other</button><script type="module">
  import { attachMentionPicker } from '/ui/mention-composer.mjs';
  const agents = Array.from({ length: 30 }, (_, i) => ({ kind: 'agent', id: 'a' + i, label: 'Agent ' + i, token: '@agent-' + i }));
  window.picker = attachMentionPicker(document.querySelector('#field'), { candidates: () => agents });
</script>`;

test('the mention picker names its active suggestion, and the pointer, the keys and Enter agree on it', { timeout: 60_000 }, async t => {
  const server = createServer(async (request, response) => {
    const name = /^\/ui\/(mention-composer|foundation)\.mjs$/u.exec(request.url ?? '')?.[1];
    response.setHeader('Content-Type', name ? 'text/javascript' : 'text/html');
    response.end(name ? rewriteRelativeToMjs(stripTypeScriptTypes(await readFile(new URL(`docs/tutorial/shared/ui/${name}.ts`, root), 'utf8'))) : PAGE);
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
  await page.waitForFunction(() => 'picker' in window);
  const field = page.locator('#field'), list = page.getByRole('listbox'), active = page.locator('.tm-row.is-active');
  /** The suggestion the field names, which must be the one that is marked and in sight. */
  const named = async () => {
    const id = await field.getAttribute('aria-activedescendant');
    assert.equal(id, await active.getAttribute('id'));
    assert.equal(await active.getAttribute('aria-selected'), 'true');
    assert.ok(await active.evaluate(row => {
      const box = row.getBoundingClientRect(), of = row.parentElement!.getBoundingClientRect();
      return box.top >= of.top - 1 && box.bottom <= of.bottom + 1;
    }), 'the active suggestion is in sight');
    return active.locator('.tm-tok').textContent();
  };

  await field.pressSequentially('hi @');
  await list.waitFor();
  assert.equal(await field.getAttribute('aria-controls'), await list.getAttribute('id'));
  assert.equal(await page.getByRole('option').count(), 12);
  assert.equal(await named(), '@agent-0');
  for (let i = 0; i < 9; i++) await field.press('ArrowDown');
  assert.equal(await named(), '@agent-9');
  await field.press('ArrowDown');
  await field.press('ArrowDown');
  await field.press('ArrowDown');
  assert.equal(await named(), '@agent-0', 'round to the first');

  await page.getByRole('option').nth(2).hover();
  assert.equal(await named(), '@agent-2', 'the pointer moves the mark with the choice');
  // An Enter that ends the composing of a word is the input method's
  await field.evaluate(node => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
  assert.equal(await field.inputValue(), 'hi @');
  await field.press('Enter');
  assert.equal(await field.inputValue(), 'hi @agent-2 ');
  assert.equal(await field.getAttribute('aria-activedescendant'), null);
  assert.ok(await list.isHidden());

  await field.pressSequentially('@');
  await list.waitFor();
  await page.locator('#other').focus();
  await list.waitFor({ state: 'hidden' });

  await page.evaluate(() => (window as unknown as { picker: { destroy(): void } }).picker.destroy());
  assert.deepEqual(await field.evaluate(node => node.getAttributeNames().filter(name => name.startsWith('aria-'))), ['aria-label']);
});
