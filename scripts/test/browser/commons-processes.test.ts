import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

interface ProcessRow {
  pid: string;
  parentPid?: string;
  status: string;
  step: number;
  openFds?: number[];
  fuelUsed?: number;
  maxFuel?: number;
}

interface CommonsProcWindow extends Window {
  calls: [string, unknown][];
  update: (rows: ProcessRow[], writable: boolean) => void;
  rows: ProcessRow[];
}

test('Commons shows live process summaries and preserves the selected PID across updates', async t => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 640 } });
  const dir = new URL('../../../docs/tutorial/templates/commons/', import.meta.url);
  const [html, bundled] = await Promise.all([
    readFile(new URL('index.html', dir), 'utf8'),
    build({ entryPoints: [new URL('processes.ts', dir).pathname], bundle: true, format: 'esm', platform: 'browser', write: false }),
  ]);
  const js = bundled.outputFiles[0]!.text;
  await page.route('https://commons.example/**', route => route.fulfill(route.request().url().endsWith('/processes.mjs')
    ? { contentType: 'text/javascript', body: js }
    : { contentType: 'text/html', body: html.replace(/<script[^>]*src="\.\/page.mjs"[^>]*><\/script>/u, '') }));
  await page.goto('https://commons.example/');
  await page.evaluate(async () => {
    const { mountProcesses } = await import(('./processes.mjs')) as {
      mountProcesses: (
        root: Element | null,
        client: { command: (command: string, args: unknown) => Promise<{ materialized: () => Promise<{ outcome: string }> }> },
      ) => (rows: ProcessRow[], writable: boolean) => void;
    };
    const w = window as unknown as CommonsProcWindow;
    w.calls = [];
    w.update = mountProcesses(document.querySelector('#processes'), {
      async command(command, args) {
        w.calls.push([command, args]);
        return { materialized: async () => ({ outcome: 'accepted' }) };
      },
    });
    w.rows = [
      { pid: 'parent', status: 'waiting', step: 3, openFds: [0, 4], fuelUsed: 8, maxFuel: 80 },
      { pid: 'worker', parentPid: 'parent', status: 'yielded', step: 2 },
    ];
    w.update(w.rows, false);
  });
  const proc = (name: string) => page.locator('[data-proc="' + name + '"]');
  assert.match(await proc('tree').innerText(), /FDs 0, 4 · fuel 8 \/ 80/u);
  assert.equal(await proc('controls').isVisible(), false);
  await page.evaluate(() => { const w = window as unknown as CommonsProcWindow; w.update(w.rows, true); });
  await proc('pid').selectOption('worker');
  await proc('value').fill('ready');
  await page.evaluate(() => { const w = window as unknown as CommonsProcWindow; w.update([...w.rows].reverse(), true); });
  await proc('send').click();
  await proc('action').selectOption('signal');
  await proc('send').click();
  await proc('action').selectOption('fork');
  await proc('value').fill('copy');
  await proc('send').click();
  assert.deepEqual(await page.evaluate(() => (window as unknown as CommonsProcWindow).calls), [
    ['proc_deliver', { pid: 'worker', kind: 'message', data: 'ready', step: true }],
    ['proc_signal', { pid: 'worker', signal: 'SIGINT' }],
    ['proc_fork', { pid: 'worker', childPid: 'copy' }],
  ]);
  await page.setViewportSize({ width: 1200, height: 850 });
  await page.evaluate(() => { const w = window as unknown as CommonsProcWindow; w.update([w.rows[0]], true); });
  assert.equal(await proc('send').isDisabled(), true);
});
