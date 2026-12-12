// Measure a published Desktop in a fresh guest context. Only type in the
// dedicated private Python launcher, even if the room defaults to Shared.
import { chromium } from '@playwright/test';

const url = new URL(process.argv[2]);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1380, height: 940 } });
  page.setDefaultTimeout(90000);
  let reads = 0;
  const documents = [];
  page.context().on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/getContent')) reads++;
    if (path.endsWith('.json')) documents.push(path.split('/').pop());
  });
  const start = performance.now();
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof document.querySelector('#open-py-repl')?.onclick === 'function');
  await page.evaluate(() => document.querySelector('#open-py-repl').click());
  const terminal = page.locator('.wm-window.local[data-win-id^="local-py-"]:visible')
    .first();
  const screen = terminal.locator('.cterm-screen');
  async function run(line, result) {
    const input = terminal.locator('.xterm');
    await input.click();
    await page.keyboard.type(line);
    const before = reads;
    const sent = performance.now();
    await page.keyboard.press('Enter');
    await screen.filter({ hasText: result }).waitFor({ state: 'attached' });
    return { ms: Math.round(performance.now() - sent), reads: reads - before };
  }
  await run('python', 'fresh interpreter');
  const prompt = { ms: Math.round(performance.now() - start), reads, documents: [...documents] };
  const cold = await run('6 * 7 + 1', /\n43\r?\n/);
  const warm = await run('6 * 7', /\n42\r?\n/);
  await run('.exit', 'Back in the shell');
  console.log(JSON.stringify({ version: await page.evaluate(() => window.__TENDRIL__.version), prompt, cold, warm }));
} finally {
  await browser.close();
}
