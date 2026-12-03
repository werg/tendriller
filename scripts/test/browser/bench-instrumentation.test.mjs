import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { instrument } from '../../bench/browser.mjs';

test('benchmark observes note titles separately from card metadata and bounds missing-note waits', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<ul id="notes"><li><a>📝<span class="ds-item-title"><span>Unique note</span></span>You · just now</a></li></ul>');
  await page.evaluate(instrument, { expected: 1 });
  assert.equal(typeof await page.evaluate(() => window.__bench.waitForText('Unique note', 1000)), 'number');
  const result = await page.evaluate(async () => {
    try { await window.__bench.waitForText('Never arrived', 20); return null; }
    catch (error) { return { error: error.message, remaining: window.__bench.waiters.length }; }
  });
  assert.match(result.error, /Note title did not render within 20 ms/);
  assert.equal(result.remaining, 0);
  assert.equal(await page.evaluate(async () => {
    const seen = window.__bench.waitForText('Later note', 1000);
    document.querySelector('#notes').insertAdjacentHTML('beforeend', '<li><a><span class="ds-item-title"><span>Later note</span></span>Another person</a></li>');
    return typeof await seen;
  }), 'number');
});
