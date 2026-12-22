// DESKTOP_TIMETRAVEL: the machine timeline. Ada makes ~/project in the Shared Terminal and deletes
// it with rm -rf. She opens History and scrubs back to before the delete: the whole Desktop shows
// that moment, read-only (nothing she does there reaches the present), and the address holds a
// link to it. Reloading shows the same moment again; Bob opening her link sees it too. With a
// Chronolog that reads the past (`readViewAt`), the folder is there then: Restore brings it back
// to the present, and Fork from here opens a copy of the computer at that moment. Without one, the
// Desktop says files at that moment need a newer Chronolog, and the run prints PARTIAL.
// Wired into desktop-wm-e2e.test.mjs as checkTimeTravel(owner, visitor, {launch}).
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { runInTerminal } from './desktop-terminal.mjs';

const SHELL = '.wm-window.shared[data-win-kind="terminal"]';

// History has no always-on taskbar button: it opens from the command palette ("Time travel").
async function openHistory(page) {
  await page.locator('#open-palette').click();
  await page.locator('#palette-input').fill('Time travel');
  await page.locator('#palette-list .palette-item', { hasText: 'Time travel' }).first().click();
  await expect(page.locator('#tt-bar')).toBeVisible();
}

export async function checkTimeTravel(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  await launch(a, '#open-local-shell');
  // `done` is the program's own output row(s), never part of the typed command's row
  const run = (cmd, done) => runInTerminal(a, a.locator(SHELL), cmd, done);
  await run('mkdir -p ~/project && echo hello-from-the-past > ~/project/notes.txt && echo made-1', 'made-1');
  await run('rm -rf ~/project; ls ~/project 2>&1 | head -1; echo gone-1', 'gone-1');

  // History: the bar opens on now, with the moments so far
  await openHistory(a);
  const bar = a.locator('#tt-bar');
  const output = bar.locator('output');
  await expect(output).toHaveText(/^Now · \d+ moments$/u, { timeout: 30_000 });
  const chassis = a.locator('#computer-chassis');
  await expect(chassis).not.toHaveClass(/tt-viewing-past/u);

  // Step back (Alt+Shift+[) to the rm -rf, then one moment before it
  let seen = '';
  for (let i = 0; i < 40 && !/rm -rf ~\/project/u.test(seen); i++) {
    await a.keyboard.press('Alt+Shift+BracketLeft');
    await expect(a.locator('#tt-past')).toBeVisible();
    seen = (await output.textContent()) ?? '';
  }
  assert.match(seen, /Ran rm -rf ~\/project/u, 'the delete is a moment of its own');
  await a.keyboard.press('Alt+Shift+BracketLeft');
  await expect(output).not.toHaveText(seen);
  const then = await output.textContent();
  console.log('DESKTOP_TIMETRAVEL moment', then);

  // The past is shown read-only: the Desktop is inert under it, and the address links to it
  await expect(chassis).toHaveClass(/tt-viewing-past/u);
  assert.equal(await a.locator('#desktop').evaluate(node => node.inert), true, 'the present is not reachable while the past is shown');
  await expect(a.locator('#tt-past .tt-banner')).toContainText(then);
  const at = new URL(a.url()).hash.match(/[?&]t=([0-9a-f]{64})/u)?.[1];
  assert.ok(at, 'the address names the moment: ' + a.url());

  // The link survives a reload, and opens the same moment for Bob
  const link = a.url();
  await a.reload();
  await expect(a.locator('#tt-past .tt-banner')).toContainText(then, { timeout: 60_000 });
  assert.match(new URL(a.url()).hash, new RegExp(`t=${at}`, 'u'));
  await b.goto(link);
  await expect(b.locator('#tt-past .tt-banner strong')).toHaveText(/./u, { timeout: 60_000 });
  assert.match(new URL(b.url()).hash, new RegExp(`t=${at}`, 'u'), "Bob's address names Ada's moment");

  const files = a.locator('#tt-past [data-tt-files="unavailable"]');
  const entry = a.locator('#tt-past ul[aria-label="Files at this moment"] button.tt-entry').first();
  await expect(files.or(entry)).toBeVisible({ timeout: 30_000 });
  const past = await entry.isVisible();
  if (past) await restoreAndFork(a, output);
  else {
    await expect(files).toContainText('Files at this moment need a newer Chronolog');
    await expect(a.locator('#tt-past [data-action="tt-fork"]')).toBeDisabled();
    console.log('DESKTOP_TIMETRAVEL PARTIAL: this Chronolog has no readViewAt; restore and fork from a past moment were not exercised');
  }

  // Back to now: the address forgets the moment, the Desktop takes input again
  await a.locator('#tt-past [data-action="tt-back-to-now"]').click();
  await expect(chassis).not.toHaveClass(/tt-viewing-past/u);
  assert.equal(await a.locator('#desktop').evaluate(node => node.inert), false);
  assert.doesNotMatch(new URL(a.url()).hash, /[?&]t=/u, 'now has no moment in the address');
  if (past) await run('cat ~/project/notes.txt; echo restored-1', /hello-from-the-past\r?\nrestored-1/u);
  else await run('ls ~/project 2>&1 | head -1; echo still-gone', /.*No such file[\s\S]*still-gone/u);

  await windowLink(a);
  await forkAndCompare(a, b, run);
}

async function restoreAndFork(a, output) {
  // The folder is there at that moment; Restore brings it back to the present
  const shown = await output.textContent();
  await a.locator('#tt-past input[type="search"]').fill('project/notes');
  await a.locator('#tt-past button.tt-entry[data-path$="/project/notes.txt"]').click();
  await expect(a.locator('#tt-past pre')).toContainText('hello-from-the-past');
  await a.locator('#tt-past input[type="search"]').fill('');
  await a.locator('#tt-past button.tt-entry[data-path$="/project"]').click();
  await a.locator('#tt-past [data-action="tt-restore"]').click();
  await expect(a.locator('.os-toast', { hasText: /^Restored .*\/project/u })).toBeVisible({ timeout: 60_000 });
  // The restore wrote the present; the view stays on the moment
  await expect(output).toHaveText(shown);

  // Fork from here: a copy of the whole computer at that moment
  await a.locator('#tt-past [data-action="tt-fork"]').click();
  await expect(a.locator('.os-toast', { hasText: /^Forked the computer as it was at/u })).toBeVisible({ timeout: 60_000 });
}

// Fork this computer now, change main, and Compare: the fork has what main had, not the change.
// The fork is recorded on the page, so Bob opens it from its link.
async function forkAndCompare(a, b, run) {
  await openHistory(a);
  await a.locator('#tt-bar [data-action="tt-forks"]').click();
  const dialog = a.locator('dialog[open]', { hasText: 'Forks of this computer' });
  await dialog.locator('[data-action="tt-fork-now"]').click();
  const row = dialog.locator('.tt-fork').first();
  await expect(row.getByRole('button', { name: 'Compare with main' })).toBeVisible({ timeout: 60_000 });
  const label = (await row.locator('strong').textContent()).trim();
  await expect(a.locator('#tt-bar [data-action="tt-forks"]')).toHaveText('Forks (1)');
  const link = await copied(a, () => row.getByRole('button', { name: 'Copy link' }).click());
  assert.match(new URL(link).hash, /[?&]k=fork-[0-9a-f]{16}/u, 'the fork link names the recorded fork: ' + link);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await a.locator('#tt-bar').getByRole('button', { name: 'Close history' }).click();
  await run('echo only-in-main > ~/after-fork.txt; echo wrote-2', 'wrote-2');
  await openHistory(a);
  await a.locator('#tt-bar [data-action="tt-forks"]').click();
  await a.locator('dialog[open] .tt-fork', { hasText: label }).getByRole('button', { name: 'Compare with main' }).click();
  const compare = a.locator(`dialog[open][data-compare="Main|${label}"]`);
  await expect(compare.locator('[data-summary]')).toBeVisible({ timeout: 60_000 });
  await expect(compare.locator('h3', { hasText: 'Files only in Main' })).toBeVisible();
  await expect(compare.locator('li[data-kind="file"]', { hasText: '/after-fork.txt' })).toHaveCount(1);
  assert.equal(await compare.locator('li[data-kind="file"]', { hasText: '/project' }).count(), 0, 'the fork and main agree on everything before the change');
  console.log('DESKTOP_TIMETRAVEL compare', await compare.locator('[data-summary]').textContent());
  await compare.getByRole('button', { name: 'Close' }).click();
  await a.locator('#tt-bar').getByRole('button', { name: 'Close history' }).click();
  // Bob opens the fork from its link: its files, not main's change
  await b.goto(link);
  const files = b.locator('dialog[open] [data-fork-files]');
  await expect(files).toBeVisible({ timeout: 60_000 });
  await files.locator('input[type="search"]').fill('after-fork');
  await expect(files.locator('li.tt-note', { hasText: 'No file matches.' })).toBeVisible({ timeout: 30_000 });
}

async function copied(page, click) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  await click();
  const toast = page.locator('.os-toast', { hasText: /^Link to .* copied/u });
  const fallback = page.locator('dialog[open] input[readonly]');
  await expect(toast.or(fallback)).toBeVisible({ timeout: 15_000 });
  if (await fallback.isVisible()) {
    const url = await fallback.inputValue();
    await page.locator('dialog[open]', { has: fallback }).getByRole('button', { name: 'Close' }).click();
    return url;
  }
  return page.evaluate(() => navigator.clipboard.readText());
}

// The shared terminal's window menu copies a link to it
async function windowLink(a) {
  await a.locator(SHELL + ' [data-action="window-menu"]').first().click();
  const url = await copied(a, () => a.getByRole('menuitem', { name: 'Copy link to this window' }).click());
  assert.match(new URL(url).hash, /[?&]w=[\w-]+/u, 'the link names the window: ' + url);
}
