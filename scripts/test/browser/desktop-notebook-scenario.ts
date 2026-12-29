// DESKTOP_NOTEBOOK: two peers share one Notebook window. They edit different
// cells and both edits merge; cells run as operations of one CPython kernel
// process, whoever runs them, and both peers see the recorded outputs; a fork
// of the window forks the kernel with its variables, and the two kernels
// diverge. Each run cell names who ran it; a missing library names its %pip
// command; "Run as of 5 min ago" (the notebook's ⋯ menu) shows a fork's run beside the present
// without touching it; Publish page (also in ⋯) downloads a page that runs nothing.
// Needs the `python-kernel` program registered in the machine's apps.
// Wired into desktop-wm-e2e.test.ts as checkNotebook(owner, visitor, {launch}).
import { readFile } from 'node:fs/promises';
import { expect, type FrameLocator, type Locator, type Page } from '@playwright/test';
import { openObservedApp, showWindow } from './desktop-windows.ts';
import { checkNotebookPip } from './desktop-egress-scenario.ts';

interface NotebookFixtureWindow extends Window {
  fixtureAdmit: (key: string) => unknown;
  fixtureKey: string;
  fixtureReader: () => boolean;
}

interface NotebookScenarioOptions {
  launch: (page: Page, selector: string) => Promise<void>;
}

export async function checkNotebook(a: Page, b: Page, { launch }: NotebookScenarioOptions): Promise<void> {
  await a.evaluate(key => (window as unknown as NotebookFixtureWindow).fixtureAdmit(key), await b.evaluate(() => (window as unknown as NotebookFixtureWindow).fixtureKey));
  await b.waitForFunction(() => (window as unknown as NotebookFixtureWindow).fixtureReader());
  const windows = (page: Page): Locator => page.locator('.wm-window.shared[data-app-name="notebook"]');
  let winId: string | null = null;
  const original = (page: Page): Locator => windows(page).and(page.locator(`[data-win-id="${winId}"]`));
  const forked = (page: Page): Locator => page.locator(`.wm-window.shared[data-app-name="notebook"]:not([data-win-id="${winId}"])`).first();
  const book = (win: Locator): FrameLocator => win.frameLocator('iframe[title="Notebook"]:not([inert])').first();
  const cell = (win: Locator, id: string): Locator => book(win).locator(`.cell[data-id="${id}"]`);
  // The latest history entry, as the history slider announces it (the bar stays hidden until asked for)
  const described = (win: Locator, text: string): Promise<void> =>
    expect(win.locator('.local-history input[type=range]')).toHaveAttribute('aria-valuetext', new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} · `), { timeout: 60_000 });
  // Replace a cell's source as a person would (pasting it), then leave the cell to share it.
  const edit = async (win: Locator, id: string, from: string, to: string): Promise<void> => {
    const editor = cell(win, id).locator('.cm-content');
    await editor.click();
    await expect(editor).toContainText(from);
    await editor.press('ControlOrMeta+a');
    // As a paste: typed key by key, the editor's auto-indent would add to the source's own
    // indentation (a Python IndentationError, not the edit a person makes)
    await editor.page().keyboard.insertText(to);
    await editor.press('Escape');
  };
  const run = async (win: Locator, id: string): Promise<void> => {
    await cell(win, id).locator('.cm-content').click();
    await cell(win, id).locator('.cm-content').press('Shift+Enter');
  };
  const output = (win: Locator, id: string): Locator => cell(win, id).locator('.outputs');

  await launch(a, '#open-notebook');
  await windows(a).first().waitFor({ timeout: 60_000 });
  winId = await windows(a).first().getAttribute('data-win-id');
  expect(winId).toBeTruthy();
  for (const page of [a, b]) {
    await openObservedApp(original(page));
    await expect(book(original(page)).locator('h1')).toHaveText('Explore the sales log', { timeout: 60_000 });
    await expect(book(original(page)).locator('#kernel')).toContainText('No kernel yet');
    await expect(book(original(page)).locator('#kernel')).not.toHaveAttribute('data-pid', /./);
  }

  // Different cells, edited at the same time, merge.
  await Promise.all([
    edit(original(a), 'walk-setup', 'seed = 7', 'import random\nseed = 11\ndrift = 0.0\nrng = random.Random(seed)\nposition, path = 0.0, [0.0]'),
    edit(original(b), 'regions', 'Counter', 'from collections import Counter\nrevenue = Counter()\nfor row in rows:\n    revenue[row["region"]] += row["revenue"]\nsorted(revenue.items())'),
  ]);
  for (const page of [a, b]) {
    await expect(cell(original(page), 'walk-setup')).toContainText('seed = 11', { timeout: 45_000 });
    await expect(cell(original(page), 'regions')).toContainText('sorted(revenue.items())', { timeout: 45_000 });
  }

  // Ada starts the kernel; Bob runs the next cell on the same kernel state.
  await run(original(a), 'load');
  await expect(output(original(a), 'load')).toHaveText('6', { timeout: 120_000 });
  await expect(book(original(a)).locator('#kernel')).toHaveAttribute('data-pid', /^nb-/);
  await described(original(a), 'Ran cell 2');
  await expect(output(original(b), 'load')).toHaveText('6', { timeout: 45_000 });
  await run(original(b), 'regions');
  await expect(output(original(b), 'regions')).toContainText("('APAC', 8200)", { timeout: 120_000 });
  await expect(output(original(a), 'regions')).toContainText("('APAC', 8200)", { timeout: 45_000 });
  await expect(cell(original(a), 'regions').locator('.prompt')).toHaveText('[2]:');

  // The walk keeps its state between runs, whoever runs it.
  await run(original(a), 'walk-setup');
  await expect(cell(original(a), 'walk-setup').locator('.prompt')).toHaveText('[3]:', { timeout: 120_000 });
  await run(original(a), 'walk');
  await expect(output(original(a), 'walk')).toContainText('25 steps', { timeout: 120_000 });
  await expect(output(original(b), 'walk')).toContainText('25 steps', { timeout: 45_000 });
  await run(original(b), 'walk');
  await expect(output(original(b), 'walk')).toContainText('50 steps', { timeout: 120_000 });
  await expect(output(original(a), 'walk')).toContainText('50 steps', { timeout: 45_000 });

  // Bob ran the cell last: Ada's badge comes from the run's signed record, which may reach her after his
  // notebook does, and says her cell shows what his run printed.
  await expect(cell(original(a), 'walk').locator('.ran .trust')).toContainText('output matches', { timeout: 45_000 });
  // The badge is the Desktop's (trustBadge): Bob's browser ran it; Ada's says who signed it and what it checked.
  // A write goes out before its programs run, so Ada, who is online and has the program, may have run the
  // step herself; her badge credits Bob's signature all the same.
  await expect(cell(original(b), 'walk').locator('.ran .trust')).toHaveAttribute('data-state', 'ran-here', { timeout: 45_000 });
  await expect(cell(original(a), 'walk').locator('.ran .trust')).toHaveAttribute('data-state', /^(ran-here|signed|checked|proved)$/, { timeout: 45_000 });
  await expect(cell(original(a), 'walk').locator('.ran .trust')).toContainText('Signed by ');

  // A library this OS does not have says so and names the command that would install it.
  // When the image ships matplotlib (DX12), this cell draws a plot instead: see the CHECK REQUEST.
  await book(original(a)).getByRole('button', { name: '+ Code' }).click();
  await book(original(a)).locator('.cell.selected .cm-content').pressSequentially('import matplotlib');
  await book(original(a)).locator('.cell.selected .cm-content').press('Shift+Enter');
  await expect(book(original(a)).locator('.outputs').filter({ hasText: 'matplotlib is not installed in this OS. Run %pip install matplotlib' }))
    .toHaveCount(1, { timeout: 120_000 });
  // Bob's %pip install: only Ada's Desktop asks to approve the download, since the kernel is hers.
  await checkNotebookPip(a, b, { window: original, book });

  // As of 5 minutes ago: a fork of the kernel beside the present, which stays as it is.
  await cell(original(b), 'walk').locator('.cm-content').click();
  await book(original(b)).getByRole('button', { name: 'More notebook actions' }).click();
  await book(original(b)).getByRole('menuitem', { name: 'Run as of 5 min ago' }).click();
  await expect(cell(original(b), 'walk').locator('.compare')).toContainText(
    /kept no state from that long ago|a fork\)[\s\S]*steps/, { timeout: 180_000 });
  await expect(cell(original(b), 'walk').locator('.compare h4').first()).toHaveText('Now');
  await cell(original(b), 'walk').getByRole('button', { name: 'Close comparison' }).click();
  await expect(cell(original(b), 'walk').locator('.compare')).toBeEmpty();
  // Closing it ends the fork's process (a signed SIGKILL); a refused end would say so here.
  await b.waitForTimeout(2_000);
  await expect(cell(original(b), 'walk').locator('.note')).not.toContainText('could not be ended');
  for (const page of [a, b]) await expect(output(original(page), 'walk')).toContainText('50 steps');

  // Publish page: one HTML file of the cells and outputs that loads and runs nothing.
  await book(original(a)).getByRole('button', { name: 'More notebook actions' }).click();
  const [file] = await Promise.all([a.waitForEvent('download'), book(original(a)).getByRole('menuitem', { name: 'Publish page' }).click()]);
  expect(file.suggestedFilename()).toBe('explore.html');
  const html = await readFile((await file.path())!, 'utf8');
  expect(html).toContain("default-src 'none'");
  expect(html).toContain('nothing on this page runs');
  expect(html).toContain('50 steps');
  expect(html).not.toContain('<script');

  // Fork the window: its first run forks the kernel, variables and all.
  await original(a).locator('.wm-titlebar [data-action="fork"]').click();
  // Ada's own fork takes her stage. For Bob it is someone else's new window: a free stage place, or
  // his taskbar with a notice while he works in the notebook (stage-arrivals.mjs); he looks at it from there
  await expect(windows(a)).toHaveCount(2, { timeout: 45_000 });
  await showWindow(b, await forked(a).getAttribute('data-win-id'), 'Notebook');
  for (const page of [a, b]) await openObservedApp(forked(page));
  await expect(output(forked(a), 'walk')).toContainText('50 steps', { timeout: 45_000 });
  await book(forked(a)).getByRole('button', { name: '+ Code' }).click();
  await book(forked(a)).locator('.cell.selected .cm-content').pressSequentially('drift = 0.4');
  await book(forked(a)).locator('.cell.selected .cm-content').press('Shift+Enter');
  await expect(book(forked(a)).locator('#kernel')).toHaveAttribute('data-forked-from', /\S/, { timeout: 120_000 });
  await run(forked(a), 'walk');
  await expect(output(forked(a), 'walk')).toContainText('75 steps', { timeout: 120_000 });
  await run(original(b), 'walk');
  await expect(output(original(b), 'walk')).toContainText('75 steps', { timeout: 120_000 });

  // Two futures from one state: the same step count, different walks, and
  // each window names its own kernel process.
  for (const page of [a, b]) {
    await expect(output(forked(page), 'walk')).toContainText('75 steps', { timeout: 45_000 });
    await expect(output(original(page), 'walk')).toContainText('75 steps', { timeout: 45_000 });
  }
  const line = async (win: Locator): Promise<string> => (await output(win, 'walk').locator('pre').first().innerText()).trim();
  expect(await line(forked(b))).not.toBe(await line(original(b)));
  const kernelOf = (win: Locator): Promise<string | null> => book(win).locator('#kernel').getAttribute('data-pid');
  expect(await kernelOf(forked(a))).toMatch(/^nb-/);
  expect(await kernelOf(forked(a))).not.toBe(await kernelOf(original(a)));
}
