import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

// The heavy builtin loading line in real Chromium (runtime/src/builtin-loading.ts over the page
// owner's `builtins.*` methods, session/log-builtins.mjs): shown only after a load has run a moment,
// with bytes for a large builtin, a failure with Try again, and gone once ready.
// Run: node --test scripts/test/browser/builtin-loading.test.ts
const root = fileURLToPath(new URL('../../../', import.meta.url));
const MB = 1024 * 1024;

interface BuiltinEntry {
  builtin: string;
  label: string;
  phase: string;
  loadedBytes: number;
  totalBytes: number;
  error: string | null;
}

interface BuiltinLoadingWindow extends Window {
  ui: {
    watchBuiltinLoading: (extensions: BuiltinLoadingWindow['extensions'], options: { showAfterMs: number }) => () => void;
    adoptDesign: (doc: Document) => void;
    el: (tag: string, ...args: unknown[]) => HTMLElement;
  };
  calls: { method: string; args: unknown[] }[];
  retryAnswer: { resolve: (value: unknown) => void; reject: (error: Error) => void } | null;
  push: (next: BuiltinEntry[]) => void;
  extensions: {
    subscribe: (fn: (event: { topic: string; state: BuiltinEntry[] }) => void) => () => void;
    call: (method: string, args?: unknown[]) => Promise<unknown>;
  };
  stop: () => void;
}

async function bundle(): Promise<string> {
  const out = await build({
    stdin: {
      contents: `export { watchBuiltinLoading } from './runtime/src/builtin-loading.ts';
export { adoptDesign, el } from './docs/tutorial/shared/ui/design.mjs';`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  return out.outputFiles[0].text;
}

let browser: Browser | undefined;
let bundled: Promise<string>;
test.before(async () => {
  bundled = bundle();
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
});
test.after(async () => {
  await browser?.close();
});

/** A notes page with the design system, the owner fixture (`window.push`, `window.calls`) and the bundle loaded. */
async function open({ initial = [] }: { initial?: BuiltinEntry[] } = {}): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser!.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://notes.pages.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Inventory</title><body></body>' }));
  await page.goto('https://notes.pages.example/');
  await page.evaluate(async ({ code, initial }) => {
    const w = window as unknown as BuiltinLoadingWindow;
    w.ui = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    w.ui.adoptDesign(document);
    const { el } = w.ui;
    document.body.append(el('main.ds-main', { style: 'max-width:40rem;margin:4.5rem auto 2rem;padding:0 1rem;display:grid;gap:1rem' },
      el('h1', 'Inventory'),
      el('section.ds-card', el('strong', 'Warehouse A'), el('p.ds-muted', '1,204 items · last count Dec 9')),
      el('section.ds-card', el('strong', 'Reorder soon'), el('p.ds-muted', 'Oat milk, apples, bread'))));
    w.calls = [];
    let state = initial;
    const listeners = new Set<(event: { topic: string; state: BuiltinEntry[] }) => void>();
    w.retryAnswer = null;
    w.push = next => {
      state = next;
      for (const fn of listeners) fn({ topic: 'builtins', state });
    };
    w.extensions = {
      subscribe(fn) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      async call(method, args = []) {
        w.calls.push({ method, args });
        if (method === 'builtins.state') return state;
        if (method === 'builtins.retry') return new Promise((resolve, reject) => { w.retryAnswer = { resolve, reject }; });
        throw Error(`unexpected ${method}`);
      },
    };
  }, { code: await bundled, initial });
  return { context, page, errors };
}

const sql = (phase: string): BuiltinEntry => ({
  builtin: 'chronolog:sqlite',
  label: 'SQL',
  phase,
  loadedBytes: 400_000,
  totalBytes: 1_300_000,
  error: phase === 'failed' ? 'BUILTIN_FETCH_FAILED:503' : null,
});
const machine = (loaded: number, phase = 'fetching'): BuiltinEntry => ({
  builtin: 'chronolog:machine',
  label: 'the Linux machine',
  phase,
  loadedBytes: loaded,
  totalBytes: 52 * MB,
  error: null,
});

test('a wait shows after a moment, with bytes for the machine; a failure offers Try again; ready hides it', async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      const w = window as unknown as BuiltinLoadingWindow;
      w.stop = w.ui.watchBuiltinLoading(w.extensions, { showAfterMs: 300 });
    });
    const holder = page.locator('[data-tendril-builtin-loading]');

    // A load that finishes within the delay never shows
    await page.evaluate(entry => (window as unknown as BuiltinLoadingWindow).push([entry]), sql('fetching'));
    await page.waitForTimeout(120);
    await page.evaluate(() => (window as unknown as BuiltinLoadingWindow).push([]));
    await page.waitForTimeout(400);
    assert.equal(await holder.count(), 0);

    // SQL: a status line with an indeterminate-free bar, no byte count for a small builtin
    await page.evaluate(entry => (window as unknown as BuiltinLoadingWindow).push([entry]), sql('fetching'));
    const status = page.getByRole('status');
    await status.waitFor();
    assert.equal((await status.innerText()).trim(), 'Preparing SQL…');
    // Never in the way: the page under it still takes clicks, and nothing scrolls sideways
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    // The machine: bytes as they arrive
    await page.evaluate(([a]) => (window as unknown as BuiltinLoadingWindow).push([a]), [machine(34 * MB)]);
    await page.waitForTimeout(350);
    assert.match(await page.getByRole('status').innerText(), /Loading the Linux machine\s*34 of 52 MB/u);

    // Failure: an alert at once, with Try again
    await page.evaluate(entry => (window as unknown as BuiltinLoadingWindow).push([entry]), sql('failed'));
    const alert = page.getByRole('alert');
    await alert.waitFor();
    assert.match(await alert.innerText(), /SQL couldn’t load, so parts of this page can’t update yet\.[\s\S]*Check your connection and try again\./u);
    await alert.getByRole('button', { name: 'Try again' }).click();
    await alert.getByRole('button', { name: 'Trying again…' }).waitFor();
    assert.deepEqual(
      await page.evaluate(() => (window as unknown as BuiltinLoadingWindow).calls.filter(c => c.method === 'builtins.retry')),
      [{ method: 'builtins.retry', args: ['chronolog:sqlite'] }],
    );
    // Still failing: it says so, and Try again works again
    await page.evaluate(() => (window as unknown as BuiltinLoadingWindow).retryAnswer!.reject(Error('BUILTIN_FETCH_FAILED:503')));
    await alert.getByText('It still didn’t load. Check your connection and try again.').waitFor();
    await alert.getByRole('button', { name: 'Try again' }).waitFor();
    await alert.getByRole('button', { name: 'Try again' }).click();
    await page.evaluate(() => {
      const w = window as unknown as BuiltinLoadingWindow;
      w.retryAnswer!.resolve([]);
      w.push([]);
    });
    await holder.waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test('a wait that began before the page subscribed shows from the first read; stopping removes it', async () => {
  const { context, page } = await open({ initial: [sql('fetching')] });
  try {
    await page.evaluate(() => {
      const w = window as unknown as BuiltinLoadingWindow;
      w.stop = w.ui.watchBuiltinLoading(w.extensions, { showAfterMs: 0 });
    });
    await page.getByRole('status').waitFor();
    await page.evaluate(() => (window as unknown as BuiltinLoadingWindow).stop());
    assert.equal(await page.locator('[data-tendril-builtin-loading]').count(), 0);
  } finally {
    await context.close();
  }
});
