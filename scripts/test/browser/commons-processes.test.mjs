import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from '@playwright/test';

test('Commons shows live process summaries and preserves the selected PID across updates', async t => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 640 } });
  const dir = new URL('../../../docs/tutorial/templates/commons/', import.meta.url);
  const [html, js] = await Promise.all(['index.html', 'processes.mjs'].map(file => readFile(new URL(file, dir), 'utf8')));
  await page.route('https://commons.example/**', route => route.fulfill(route.request().url().endsWith('/processes.mjs')
    ? { contentType: 'text/javascript', body: js }
    : { contentType: 'text/html', body: html.replace(/<script[^>]*src="\.\/page.mjs"[^>]*><\/script>/u, '') }));
  await page.goto('https://commons.example/');
  await page.evaluate(async () => {
    const { mountProcesses } = await import(/** @type {any} */ ('./processes.mjs'));
    window.calls = [];
    window.update = mountProcesses(document.querySelector('#processes'), {
      async command(command, args) {
        window.calls.push([command, args]);
        return { materialized: async () => ({ outcome: 'accepted' }) };
      },
    });
    window.rows = [{ pid: 'parent', status: 'waiting', step: 3, openFds: [0, 4], fuelUsed: 8, maxFuel: 80 },
      { pid: 'worker', parentPid: 'parent', status: 'yielded', step: 2 }];
    window.update(window.rows, false);
  });
  const proc = name => page.locator('[data-proc="' + name + '"]');
  assert.match(await proc('tree').innerText(), /FDs 0, 4 · fuel 8 \/ 80/u);
  assert.equal(await proc('controls').isVisible(), false);
  await page.evaluate(() => window.update(window.rows, true));
  await proc('pid').selectOption('worker');
  await proc('value').fill('ready');
  await page.evaluate(() => window.update([...window.rows].reverse(), true));
  await proc('send').click();
  await proc('action').selectOption('signal');
  await proc('send').click();
  await proc('action').selectOption('fork');
  await proc('value').fill('copy');
  await proc('send').click();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ['proc_deliver', { pid: 'worker', kind: 'message', data: 'ready', step: true }],
    ['proc_signal', { pid: 'worker', signal: 'SIGINT' }],
    ['proc_fork', { pid: 'worker', childPid: 'copy' }],
  ]);
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.evaluate(() => window.update([window.rows[0]], true));
  assert.equal(await proc('send').isDisabled(), true);
});
