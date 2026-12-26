// Measure a published Desktop in a fresh guest context. The terminal opens privately: a guest's
// VM is private, and in a Shared VM (guests may write) the launcher's "Open privately" is used.
import { chromium } from '@playwright/test';

const url = new URL(process.argv[2]);
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 1380, height: 940 } });
  page.setDefaultTimeout(90000);
  let reads = 0;
  const documents: string[] = [];
  page.context().on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/getContent')) reads++;
    if (path.endsWith('.json')) documents.push(path.split('/').pop()!);
  });
  const start = performance.now();
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof (document.querySelector('#open-local-shell') as HTMLElement | null)?.onclick === 'function');
  await page.evaluate(() => {
    const shell = document.querySelector('#open-local-shell') as HTMLElement;
    if (document.documentElement.dataset.osMode !== 'shared') {
      shell.click();
      return;
    }
    shell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    (document.querySelector('.wm-menu [data-item="open-private"]') as HTMLElement).click();
  });
  const terminal = page.locator('.wm-window.local[data-win-kind="terminal"]:visible').first();
  const screen = terminal.locator('.cterm-screen');
  async function run(line: string, result: string | RegExp): Promise<{ ms: number; reads: number }> {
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
  const version = await page.evaluate(() => (window as typeof window & { __TENDRIL__: { version: unknown } }).__TENDRIL__.version);
  console.log(JSON.stringify({ version, prompt, cold, warm }));
} finally {
  await browser.close();
}
