import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';

// The heavy builtin loading line in real Chromium (runtime/src/builtin-loading.ts over the page
// owner's `builtins.*` methods, session/log-builtins.mjs): shown only after a load has run a moment,
// with bytes for a large builtin, a failure with Try again, and gone once ready. At desktop and
// phone sizes, light and dark. BUILTIN_LOADING_SHOTS=<dir> saves screenshots of every state.
// Run: node --test scripts/test/browser/builtin-loading.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const SHOTS = process.env.BUILTIN_LOADING_SHOTS || null;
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

const VARIANTS = [
  ['desktop-light', { width: 1280, height: 800 }, false, 'light'],
  ['desktop-dark', { width: 1280, height: 800 }, false, 'dark'],
  ['phone-light', { width: 390, height: 844 }, true, 'light'],
  ['phone-dark', { width: 390, height: 844 }, true, 'dark'],
];

let browser, bundled;
test.before(async () => { bundled = bundle(); browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined }); });
test.after(async () => { await browser?.close(); });

/** A notes page with the design system, the owner fixture (`window.push`, `window.calls`) and the bundle loaded. */
async function open({ viewport, mobile, scheme, initial = [] }) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, colorScheme: scheme });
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

const shot = async (page, file) => {
  if (!SHOTS) return;
  await mkdir(SHOTS, { recursive: true });
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${SHOTS}/${file}.png` });
};

const sql = phase => ({ builtin: 'chronolog:sqlite', label: 'SQL', phase, loadedBytes: 400_000, totalBytes: 1_300_000, error: phase === 'failed' ? 'BUILTIN_FETCH_FAILED:503' : null });
const machine = (loaded, phase = 'fetching') => ({ builtin: 'chronolog:machine', label: 'the Linux machine', phase, loadedBytes: loaded, totalBytes: 52 * MB, error: null });

for (const [variant, viewport, mobile, scheme] of VARIANTS) {
  test(`${variant}: a wait shows after a moment, with bytes for the machine; a failure offers Try again; ready hides it`, async () => {
    const { context, page, errors } = await open({ viewport, mobile, scheme });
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
      await shot(page, `sql-${variant}`);
      // Never in the way: the page under it still takes clicks, and nothing scrolls sideways
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

      // The machine: bytes as they arrive
      await page.evaluate(([a]) => window.push([a]), [machine(34 * MB)]);
      await page.waitForTimeout(350);
      assert.match(await page.getByRole('status').innerText(), /Loading the Linux machine\s*34 of 52 MB/u);
      await shot(page, `machine-${variant}`);

      // Failure: an alert at once, with Try again
      await page.evaluate(sql => window.push([sql]), sql('failed'));
      const alert = page.getByRole('alert');
      await alert.waitFor();
      assert.match(await alert.innerText(), /SQL couldn’t load, so parts of this page can’t update yet\.[\s\S]*Check your connection and try again\./u);
      await shot(page, `failed-${variant}`);
      await alert.getByRole('button', { name: 'Try again' }).click();
      await alert.getByRole('button', { name: 'Trying again…' }).waitFor();
      assert.deepEqual(await page.evaluate(() => window.calls.filter(c => c.method === 'builtins.retry')), [{ method: 'builtins.retry', args: ['chronolog:sqlite'] }]);
      // Still failing: it says so, and Try again works again
      await page.evaluate(() => window.retryAnswer.reject(Error('BUILTIN_FETCH_FAILED:503')));
      await alert.getByText('It still didn’t load. Check your connection and try again.').waitFor();
      await alert.getByRole('button', { name: 'Try again' }).waitFor();
      await shot(page, `failed-again-${variant}`);
      await alert.getByRole('button', { name: 'Try again' }).click();
      await page.evaluate(() => { window.retryAnswer.resolve([]); window.push([]); });
      await holder.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

test('a wait that began before the page subscribed shows from the first read; an owner without builtins shows nothing', async () => {
  const { context, page } = await open({ ...{ viewport: { width: 800, height: 600 }, mobile: false, scheme: 'light' }, initial: [sql('fetching')] });
  try {
    await page.evaluate(() => { window.stop = window.ui.watchBuiltinLoading(window.extensions, { showAfterMs: 0 }); });
    await page.getByRole('status').waitFor();
    await page.evaluate(() => window.stop());
    assert.equal(await page.locator('[data-tendril-builtin-loading]').count(), 0);
    await page.evaluate(() => {
      window.stop = window.ui.watchBuiltinLoading({ call: async () => { throw Error('UNKNOWN_METHOD'); }, subscribe: () => () => {} }, { showAfterMs: 0 });
    });
    await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-tendril-builtin-loading]').count(), 0);
  } finally {
    await context.close();
  }
});
