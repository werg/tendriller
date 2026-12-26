// Exercise a running, disposable loopback Desktop. Each run has a fresh browser
// profile. No host setup, synthetic identities or template changes are needed.
import { chromium } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fixtureBrowserOptions, localCertificatePin } from '../first-app-fixture.ts';
import { appScenarios } from './desktop-app-scenarios.ts';
import type { AppScenarioContext } from './desktop-app-scenarios.ts';

interface ScenarioHandlerContext extends AppScenarioContext {
  observer?: { waitFile(path: string, content: string): Promise<Array<number | null>> };
  progress?: (data: Record<string, unknown>) => void;
}

export function localUrl(raw: string): URL {
  const url = new URL(raw);
  if (
    !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    !(url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname.endsWith('.localhost'))
  ) {
    throw Error('Use a loopback Desktop URL (localhost, *.localhost or 127.0.0.1).');
  }
  return url;
}

export const time = async (fn: () => Promise<void>): Promise<number> => {
  const start = performance.now();
  await fn();
  return Math.round(performance.now() - start);
};

export function tools(page: Page, url: string): AppScenarioContext {
  const navigate = async (target = url): Promise<void> => {
    const dest = localUrl(target);
    if (dest.origin !== new URL(url).origin) throw Error('Expected the same local origin.');
    const response = await page.goto(dest.href, { waitUntil: 'commit' });
    if (!response?.ok() || new URL(page.url()).origin !== dest.origin) throw Error('Unexpected Desktop response or redirect.');
  };
  const mark = async (name: string): Promise<number> => {
    const handle = await page.waitForFunction(
      (n: string) => performance.getEntriesByName(n, 'mark')[0]?.startTime ?? false,
      name,
    );
    return handle.jsonValue();
  };
  return { page, url, navigate, mark, time };
}

export async function newTerminal(page: Page, shared = false): Promise<Locator> {
  if (await page.locator('#welcome-close').isVisible()) await page.locator('#welcome-close').click();
  if (shared) await page.waitForFunction(() => document.documentElement.dataset.osMode === 'shared');
  const windows = page.locator('.wm-window[data-win-kind=terminal]');
  const old = await windows.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.winId ?? ''));
  if (!(await page.locator('#sidebar').isVisible())) await page.locator('#dock-toggle').click();
  // Each window has its own scope. In a Shared VM the launcher opens shared, and its context menu
  // opens it privately; in a private VM every window is private.
  const sharedVm = await page.evaluate(() => document.documentElement.dataset.osMode === 'shared');
  if (!shared && sharedVm) {
    await page.locator('#open-local-shell').click({ button: 'right' });
    await page.locator('.wm-menu [data-item="open-private"]').click();
  } else await page.locator('#open-local-shell').click();
  const handle = await page.waitForFunction(
    ({ prev, isShared }: { prev: string[]; isShared: boolean }) => {
      const el = document.querySelector('.wm-window.focused[data-win-kind=terminal]') as HTMLElement | null;
      if (!el || !el.classList.contains(isShared ? 'shared' : 'local') || prev.includes(el.dataset.winId ?? '')) return false;
      return el.dataset.winId ?? false;
    },
    { prev: old, isShared: shared },
  );
  const id = await handle.jsonValue();
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw Error('Unexpected terminal ID');
  const win = page.locator(`.wm-window[data-win-id="${id}"]`);
  await win.locator('.xterm:visible').click();
  return win;
}

// xterm's visible rows reflect actual cursor placement and redraw. Its hidden
// .cterm-screen transcript can contain prompts already erased or never painted.
export const screen = (win: Locator): Locator => win.locator('.xterm:visible .xterm-rows');

// Returns true only for the latest ls. A seeded file distinguishes program
// output from error messages, including a refused command followed by a prompt.
export function listingComplete(lines: string[]): boolean {
  const command = lines.findLastIndex((line) => /\$\s*ls$/.test(line));
  return (
    command >= 0 &&
    lines.length > command + 2 &&
    /\$$/.test(lines.at(-1)!) &&
    lines.slice(command + 1, -1).includes('sales.csv')
  );
}

// A partial redraw can leave "N No  ^C Cancel" on screen after losing
// the prompt. Never send a destructive answer on that evidence alone.
export function scratchPrompt(text: string, file: string, marker: string): boolean {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return (
    Boolean(lines[0]?.includes('GNU nano') && lines[0].split(/\s+/).includes(file)) &&
    lines[1] === marker &&
    /Save modified buffer\?/i.test(lines[2] ?? '') &&
    lines.some((line) => /^Y\s+Yes\b/.test(line)) &&
    lines.some((line) => /^N\s+No\b/.test(line))
  );
}

async function nano({ page, progress, observer }: ScenarioHandlerContext, win: Locator, openMs: number, staged: boolean) {
  const rows = screen(win);
  const file = 'bench-' + randomUUID().slice(0, 8) + '.txt';
  const marker = 'hello';
  const prompt = win.locator('.nano-exit:visible').filter({ hasText: /Save modified buffer\?/i });
  await page.keyboard.type('nano ' + file);
  const startMs = await time(async () => {
    await page.keyboard.press('Enter');
    await rows.filter({ hasText: /GNU nano/ }).filter({ hasText: file }).waitFor();
  });
  const editor = win.locator('.xterm:visible');
  const autoFocus = await editor.evaluate((el) => el.contains(document.activeElement));
  if (!autoFocus) await editor.click();
  const editMs = await time(async () => {
    await page.keyboard.type(marker);
    await rows.filter({ hasText: marker }).waitFor();
  });
  const exitPromptMs = await time(async () => {
    await page.keyboard.press('Control+x');
    await prompt.waitFor();
  });
  const cancelMs = await time(async () => {
    await page.keyboard.press('Control+c');
    await prompt.waitFor({ state: 'hidden' });
    await rows.filter({ hasText: marker }).filter({ hasText: /\^X\s+Exit/ }).waitFor();
  });
  const measurements: Record<string, unknown> = { openMs, startMs, autoFocus, editMs, exitPromptMs, cancelMs };
  progress?.(measurements);
  // Let the cancelled draft settle before cleanup. A shared preview can
  // temporarily paint just the prompt over an earlier empty buffer.
  if (staged) await win.locator('.process-draft.staged').waitFor();
  else await win.locator('.process-draft').waitFor({ state: 'hidden' });
  await rows.filter({ hasText: marker }).filter({ hasText: /\^X\s+Exit/ }).waitFor();
  await page.keyboard.press('Control+x');
  await prompt.waitFor();
  const linesBefore = (await rows.innerText()).split('\n').map((line) => line.trim()).filter(Boolean);
  if (
    !linesBefore[0]?.includes('GNU nano') || !linesBefore[0]?.split(/\s+/u).includes(file) ||
    linesBefore[1] !== marker || !(await prompt.getByText('N · No').isVisible()) ||
    !(await prompt.getByText('Y · Yes').isVisible()) ||
    !(await editor.evaluate((el) => el.contains(document.activeElement)))
  ) {
    throw Error('Scratch buffer changed or prompt incomplete. No answer sent.');
  }
  if (staged) {
    const destination = win.locator('.nano-exit:visible strong').filter({ hasText: 'Write to File: ' + file });
    measurements.destinationMs = await time(async () => {
      await page.keyboard.press('y');
      await destination.waitFor();
    });
    if (
      !(await destination.innerText())
        .split('\n')
        .some((line) => /^(?:Write to File|File Name to Write):/u.test(line.trim()) && line.split(':').at(-1)?.trim() === file) ||
      !/Step 1\b/u.test(await win.locator('.scrubber-bar').innerText()) ||
      !(await editor.evaluate((el) => el.contains(document.activeElement)))
    ) {
      throw Error('Unexpected shared step or save destination.');
    }
    const delivery = observer?.waitFile('/shared/' + file, marker + '\n');
    measurements.saveMs = await time(async () => {
      await page.keyboard.press('Enter');
      await rows.filter({ hasText: /exited with status 0/ }).waitFor();
    });
    await page.keyboard.type('cat ' + file);
    await page.keyboard.press('Enter');
    await rows.filter({ hasText: marker }).waitFor();
    const lines = (await rows.innerText()).split('\n').map((line) => line.trim());
    const command = lines.findLastIndex((line) => line.endsWith('$ cat ' + file));
    if (command < 0 || lines[command + 1] !== marker) throw Error('Saved Nano file did not match the edited buffer.');
    progress?.({ ...measurements, file });
    if (delivery) [measurements.peerSavedMs] = await delivery;
    return { ...measurements, file };
  }
  await page.keyboard.press('n');
  // Simulate moving to another control while the foreground job exits.
  await page.evaluate(() => {
    const field = document.body.appendChild(document.createElement('input'));
    field.id = 'bench-other-control';
    field.focus();
  });
  await rows.filter({ hasText: /exited with status 0/ }).waitFor();
  if (!(await page.evaluate(() => document.activeElement?.id === 'bench-other-control'))) {
    throw Error('A background job took focus on exit.');
  }
  return measurements;
}

async function shell(ctx: ScenarioHandlerContext, mode: string) {
  const { page, navigate, mark } = ctx;
  const staged = mode === 'shared-staged-nano';
  if (staged) await page.addInitScript(() => sessionStorage.setItem('desktop.shared-edits', 'preview'));
  await navigate();
  await mark('desktop.session-ready');
  let win!: Locator;
  const openMs = await time(async () => { win = await newTerminal(page, mode.startsWith('shared-')); });
  const rows = screen(win);
  if (mode.endsWith('-nano')) return nano(ctx, win, openMs, staged);
  const ls = async (): Promise<number> => {
    await page.keyboard.type('ls');
    // Wait until the latest line visibly contains the typed command. On a
    // repeat, the preceding listing and prompt may still fill xterm's rows.
    const lines = (): Promise<string[]> =>
      rows.evaluate((el) => [...el.children].map((row) => (row as HTMLElement).innerText.trim()).filter(Boolean));
    const deadline = performance.now() + 90000;
    const nextFrame = async (): Promise<void> => {
      if (performance.now() > deadline) throw Error('Missing seeded ls output or next prompt');
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    };
    while (!/\$\s*ls$/.test((await lines()).at(-1) ?? '')) await nextFrame();
    return time(async () => {
      await page.keyboard.press('Enter');
      while (!listingComplete(await lines())) await nextFrame();
    });
  };
  return { openMs, firstMs: await ls(), repeatMs: await ls() };
}

export const scenarios: Record<string, (ctx: ScenarioHandlerContext) => Promise<unknown>> = {
  startup: async ({ navigate, mark }) => { await navigate(); await mark('desktop.session-ready'); return {}; },
  'private-ls': (ctx) => shell(ctx, 'private-ls'),
  'shared-ls': (ctx) => shell(ctx, 'shared-ls'),
  'shared-staged-nano': (ctx) => shell(ctx, 'shared-staged-nano'),
  'shared-nano': (ctx) => shell(ctx, 'shared-nano'),
  'private-nano': (ctx) => shell(ctx, 'private-nano'),
  ...appScenarios,
};

export async function runBench({
  url,
  scenario = 'startup',
  runs = 1,
  out,
  workspace,
  scenarios: extra = {},
}: {
  url: string;
  scenario?: string;
  runs?: number;
  out?: string;
  workspace?: string;
  scenarios?: Record<string, (ctx: ScenarioHandlerContext) => Promise<unknown>>;
}) {
  const dest = localUrl(url);
  const registry = { ...scenarios, ...extra };
  const id = /^app:([\w.-]+)$/.exec(scenario)?.[1];
  const key = id ? 'app' : scenario;
  if (!Object.hasOwn(registry, key) || (key === 'app' && !id)) throw Error('Unknown scenario: ' + scenario);
  if (!Number.isSafeInteger(runs) || runs < 1) throw Error('--runs must be a positive integer');
  if (dest.hash || dest.search) throw Error('Supply the Desktop root without a query string or a fragment.');
  const port = Number(dest.port || 443);
  const options = dest.protocol === 'https:' ? fixtureBrowserOptions({ certificatePin: await localCertificatePin(port), port }) : {};
  const browser = await chromium.launch(options);
  const result = {
    scenario,
    chromium: browser.version(),
    startedAt: new Date().toISOString(),
    runs: [] as Array<{ run: number; measurements?: unknown; partial?: Record<string, unknown>; error?: string; marks?: Array<{ name: string; ms: number }> }>,
  };
  let observer: { waitFile(path: string, content: string): Promise<Array<number | null>>; close(): Promise<void> } | undefined;
  try {
    if (workspace && key === 'shared-staged-nano') {
      const { replicas } = await import('./desktop-replicas.ts');
      observer = (await replicas({ root: resolve(workspace), url: dest.href, count: 1, timeoutMs: 60000 })) as unknown as typeof observer;
    }
    for (let i = 0; i < runs; i++) {
      const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
      page.setDefaultTimeout(90000);
      const sample: (typeof result.runs)[number] = { run: i + 1 };
      try {
        // A demoMode page starts every visitor in a private VM; a Shared VM opens shared windows. There is no global switch.
        sample.measurements = await registry[key]({
          ...tools(page, dest.href),
          id,
          observer,
          progress: (data) => { sample.partial = data; },
        });
        delete sample.partial;
      } catch (error) {
        sample.error = (error as Error).message.slice(0, 800);
        if (out) await page.screenshot({ path: out + '.' + (i + 1) + '.png', timeout: 5000 }).catch(() => {});
      } finally {
        sample.marks = await page
          .evaluate(() =>
            performance
              .getEntriesByType('mark')
              .filter((e) => e.name.startsWith('desktop.'))
              .map((e) => ({ name: e.name, ms: Math.round(e.startTime) })),
          )
          .catch(() => []);
        await page.context().close();
      }
      result.runs.push(sample);
      if (out) {
        await mkdir(dirname(out), { recursive: true });
        await writeFile(out, JSON.stringify(result, null, 2) + '\n');
      }
    }
  } finally {
    try {
      await observer?.close();
    } finally {
      await browser.close();
    }
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      url: { type: 'string' },
      scenario: { type: 'string' },
      runs: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(`node scripts/bench/desktop-interactions.ts --url LOCAL_URL [--workspace DIR] [--scenario startup|private-ls|shared-ls|private-nano|shared-nano|shared-staged-nano|replay|game|app:<id>] [--runs 1] [--out results.json]
Use an already running local Desktop with the seeded /mnt/shared/sales.csv.
Each run uses a fresh profile. Shared-ls, shared-nano, shared-staged-nano (writes a scratch file) and game explicitly opt into shared actions.
Nano cancels the save question before exiting its unsaved scratch file. Failure screenshots are saved next to --out.`);
  } else {
    if (!values.url) throw Error('Pass --url LOCAL_URL. See --help.');
    const result = await runBench({ ...values, url: values.url, runs: Number(values.runs ?? 1) });
    console.log(JSON.stringify(result, null, 2));
    if (result.runs.some((run) => run.error)) process.exitCode = 1;
  }
}
