import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';

// The heavy builtin loading line in real Chromium (runtime/src/builtin-loading.ts over the page
// owner's `builtins.*` methods, session/log-builtins.mjs): shown only after a load has run a moment,
// with bytes for a large builtin, a failure with Try again, and gone once ready.
// Run: node --test scripts/test/browser/builtin-loading.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const MB = 1024 * 1024;

async function bundle() {
  const out = await build({
    stdin: {
      contents: `export { watchBuiltinLoading } from './runtime/src/builtin-loading.ts';
export { adoptDesign, el } from './docs/tutorial/shared/ui/design.mjs';`,
      resolveDir: root, loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser',
  });
  return out.outputFiles[0].text;
}

let browser, bundled;
test.before(async () => { bundled = bundle(); browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined }); });
test.after(async () => { await browser?.close(); });

/** A notes page with the design system, the owner fixture (`window.push`, `window.calls`) and the bundle loaded. */
async function open({ initial = [] } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://notes.pages.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Inventory</title><body></body>' }));
  await page.goto('https://notes.pages.example/');
  await page.evaluate(async ({ code, initial }) => {
    window.ui = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    window.ui.adoptDesign(document);
    const { el } = window.ui;
    document.body.append(el('main.ds-main', { style: 'max-width:40rem;margin:4.5rem auto 2rem;padding:0 1rem;display:grid;gap:1rem' },
      el('h1', 'Inventory'),
      el('section.ds-card', el('strong', 'Warehouse A'), el('p.ds-muted', '1,204 items · last count Dec 9')),
      el('section.ds-card', el('strong', 'Reorder soon'), el('p.ds-muted', 'Oat milk, apples, bread'))));
    window.calls = [];
    let state = initial;
    const listeners = new Set();
    window.retryAnswer = null;
    window.push = next => { state = next; for (const fn of listeners) fn({ topic: 'builtins', state }); };
    window.extensions = {
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      async call(method, args = []) {
        window.calls.push({ method, args });
        if (method === 'builtins.state') return state;
        if (method === 'builtins.retry') return new Promise((resolve, reject) => { window.retryAnswer = { resolve, reject }; });
        throw Error(`unexpected ${method}`);
      },
    };
  }, { code: await bundled, initial });
  return { context, page, errors };
}

const sql = phase => ({ builtin: 'chronolog:sqlite', label: 'SQL', phase, loadedBytes: 400_000, totalBytes: 1_300_000, error: phase === 'failed' ? 'BUILTIN_FETCH_FAILED:503' : null });
const machine = (loaded, phase = 'fetching') => ({ builtin: 'chronolog:machine', label: 'the Linux machine', phase, loadedBytes: loaded, totalBytes: 52 * MB, error: null });

test('a wait shows after a moment, with bytes for the machine; a failure offers Try again; ready hides it', async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.stop = window.ui.watchBuiltinLoading(window.extensions, { showAfterMs: 300 }); });
    const holder = page.locator('[data-tendril-builtin-loading]');

    // A load that finishes within the delay never shows
    await page.evaluate(sql => window.push([sql]), sql('fetching'));
    await page.waitForTimeout(120);
    await page.evaluate(() => window.push([]));
    await page.waitForTimeout(400);
    assert.equal(await holder.count(), 0);

    // SQL: a status line with an indeterminate-free bar, no byte count for a small builtin
    await page.evaluate(sql => window.push([sql]), sql('fetching'));
    const status = page.getByRole('status');
    await status.waitFor();
    assert.equal((await status.innerText()).trim(), 'Preparing SQL…');
    // Never in the way: the page under it still takes clicks, and nothing scrolls sideways
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // The machine: bytes as they arrive
    await page.evaluate(([a]) => window.push([a]), [machine(34 * MB)]);
    await page.waitForTimeout(350);
    assert.match(await page.getByRole('status').innerText(), /Loading the Linux machine\s*34 of 52 MB/u);

    // Failure: an alert at once, with Try again
    await page.evaluate(sql => window.push([sql]), sql('failed'));
    const alert = page.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /SQL couldn’t load, so parts of this page can’t update yet\.[\s\S]*Check your connection and try again\./u);
    await alert.getByRole('button', { name: 'Try again' }).click();
    await alert.getByRole('button', { name: 'Trying again…' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'builtins.retry')), [{ method: 'builtins.retry', args: ['chronolog:sqlite'] }]);
    // Still failing: it says so, and Try again works again
    await page.evaluate(() => window.retryAnswer.reject(Error('BUILTIN_FETCH_FAILED:503')));
    await alert.getByText('It still didn’t load. Check your connection and try again.').waitFor();
    await alert.getByRole('button', { name: 'Try again' }).waitFor();
    await alert.getByRole('button', { name: 'Try again' }).click();
    await page.evaluate(() => { window.retryAnswer.resolve([]); window.push([]); });
    await holder.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('a wait that began before the page subscribed shows from the first read; stopping removes it', async () => {
  const { context, page } = await open({ initial: [sql('fetching')] });
  try {
    await page.evaluate(() => { window.stop = window.ui.watchBuiltinLoading(window.extensions, { showAfterMs: 0 }); });
    await page.getByRole('status').waitFor();
    await page.evaluate(() => window.stop());
    assert.equal(await page.locator('[data-tendril-builtin-loading]').count(), 0);
  } finally {
    await context.close();
  }
});
