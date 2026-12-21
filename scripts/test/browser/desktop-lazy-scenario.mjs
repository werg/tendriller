// DESKTOP_LAZY: a visitor pays only for what it looks at or touches. Ada runs Shared Terminal
// commands and notebook cells while Bob looks at a window of his own. Bob's Desktop folds Ada's
// operations (he sees her windows, her file, her cells' results) but runs none of her programs and
// holds none of her processes' checkpoints. Opening the notebook shows Ada's outputs from its saved
// document, still without the kernel. Running a cell is what loads the kernel on Bob's device.
// Counters come from the page worker (shared/helpers/lazy-counters.mjs): guest programs
// instantiated, content fetched and received, and which of the given checkpoint roots this device
// stores. Each stage is held to the Desktop notebook row of the budget table (lazy-budgets.mjs).
// Wired into desktop-wm-e2e.test.mjs as checkLazy(owner, visitor, {launch}).
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { LAZY_BUDGETS, overBudget, spent } from '../lazy-budgets.mjs';
import { runInTerminal } from './desktop-terminal.mjs';
import { showWindow } from './desktop-windows.mjs';

const row = LAZY_BUDGETS.find(r => r.template === 'desktop' && r.app === 'notebook');
const within = (stage, from, to) => {
  const used = spent(from, to);
  console.log(`DESKTOP_LAZY ${stage}`, JSON.stringify(used));
  assert.equal(overBudget(used, row[stage]), null, `the Desktop notebook ${stage} stays within its budget`);
};

export async function checkLazy(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  // One window on stage: Bob's own Connect window keeps the focus, Ada's windows arrive as tabs.
  await b.setViewportSize({ width: 820, height: 900 });
  await launch(b, '#open-connect-agent');
  await b.locator('.wm-window[data-win-kind="connect-agent"]').waitFor({ timeout: 30_000 });
  const counters = (page, refs = []) => page.evaluate(refs => window.fixtureLazy(refs), refs);
  const roots = page => page.evaluate(() => window.fixtureProcRoots());
  const before = await counters(b);

  // Ada: a Shared Terminal command and two notebook cells.
  await launch(a, '#open-local-shell');
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  // The command's own "done" row, not the typed line that ends in the word
  await runInTerminal(a, a.locator(shell), 'echo lazy-from-ada > /mnt/shared/lazy.txt && echo done', 'done', { timeout: 45_000 });
  const notebook = page => page.locator('.wm-window.shared[data-app-name="notebook"]').first();
  const book = window => window.frameLocator('iframe[title="Notebook"]:not([inert])').first();
  const cell = (window, id) => book(window).locator(`.cell[data-id="${id}"]`);
  const run = async (window, id) => {
    await cell(window, id).locator('.cm-content').click();
    await cell(window, id).locator('.cm-content').press('Shift+Enter');
  };
  const output = (window, id) => cell(window, id).locator('.outputs');
  await launch(a, '#open-notebook');
  await notebook(a).waitFor({ timeout: 60_000 });
  await run(notebook(a), 'load');
  await expect(output(notebook(a), 'load')).toHaveText('6', { timeout: 120_000 });
  await run(notebook(a), 'regions');
  await expect(output(notebook(a), 'regions')).toContainText("'APAC': 8200", { timeout: 120_000 });
  await expect(cell(notebook(a), 'regions').locator('.prompt')).toHaveText('[2]:', { timeout: 45_000 });

  // Bob folded all of it: Ada's windows, her file, her processes, without running or loading them.
  await expect(b.locator('.wtab', { hasText: 'Notebook' })).toHaveCount(1, { timeout: 45_000 });
  await expect.poll(() => b.evaluate(async () => (await window.fixtureFile('/shared/lazy.txt'))?.text), { timeout: 45_000 })
    .toBe('lazy-from-ada\n');
  const rootMap = async page => Object.fromEntries((await roots(page)).map(p => [p.pid, p.checkpointRoot]));
  const rootsMatch = async () => {
    const [ra, rb] = await Promise.all([rootMap(a), rootMap(b)]);
    const sa = JSON.stringify(ra), sb = JSON.stringify(rb);
    return sa === sb ? 'match' : `a=${sa} b=${sb}`;
  };
  await expect.poll(rootsMatch, { timeout: 45_000 }).toBe('match');
  assert.ok(await notebook(b).isHidden(), "Ada's notebook is not on Bob's stage");
  const procs = await roots(b);
  const checkpoints = procs.map(p => p.checkpointRoot).filter(Boolean);
  assert.ok(checkpoints.length >= 1 && procs.some(p => p.pid.startsWith('nb-') && p.checkpointRoot), "Ada's notebook kernel is folded as a process");
  const folded = await counters(b, checkpoints);
  within('background', before, folded);
  assert.deepEqual(folded.held, [], 'a visitor with no window open holds no process checkpoint');

  // Bob opens the notebook: Ada's outputs, from the saved document, and still no kernel.
  // Ada's notebook is someone else's window on Bob's desktop, in his taskbar while he uses the stage (stage-arrivals.mjs)
  await showWindow(b, await notebook(a).getAttribute('data-win-id'), 'Notebook');
  await expect(output(notebook(b), 'load')).toHaveText('6', { timeout: 60_000 });
  await expect(output(notebook(b), 'regions')).toContainText("'APAC': 8200", { timeout: 45_000 });
  const kernel = procs.find(p => p.pid.startsWith('nb-'));
  assert.ok(kernel?.checkpointRoot, "Ada's kernel is folded as a process");
  const opened = await counters(b, checkpoints);
  within('open', folded, opened);
  assert.deepEqual(opened.held, [], 'opening the notebook loads no kernel checkpoint');

  // Bob runs a cell: now his device loads the kernel and runs it, on Ada's kernel state.
  await run(notebook(b), 'walk-setup');
  await expect(cell(notebook(b), 'walk-setup').locator('.prompt')).toHaveText('[3]:', { timeout: 120_000 });
  const acted = await counters(b, [kernel.checkpointRoot]);
  within('interact', opened, acted);
  assert.ok(acted.instantiations > before.instantiations, 'running a cell runs the kernel here');
  assert.deepEqual(acted.held, [kernel.checkpointRoot], "running a cell loads the kernel state Ada left");
  // Both devices end on the same kernel and the same outputs.
  await expect(cell(notebook(a), 'walk-setup').locator('.prompt')).toHaveText('[3]:', { timeout: 45_000 });
  await expect.poll(rootsMatch, { timeout: 45_000 }).toBe('match');
}
