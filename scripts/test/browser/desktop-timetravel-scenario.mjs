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

const SHELL = '.wm-window.shared[data-win-kind="terminal"]';

export async function checkTimeTravel(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  await launch(a, '#open-local-shell');
  const run = async (cmd, done) => {
    await a.locator(SHELL + ' .xterm:visible').click();
    await a.keyboard.type(cmd);
    await a.keyboard.press('Enter');
    await a.locator(SHELL + ' .cterm-screen', { hasText: done }).waitFor({ state: 'attached', timeout: 60_000 });
  };
  await run('mkdir -p ~/project && echo hello-from-the-past > ~/project/notes.txt && echo made-1', /\nmade-1\r?\n/);
  await run('rm -rf ~/project; ls ~/project 2>&1 | head -1; echo gone-1', /\ngone-1\r?\n/);

  // History: the bar opens on now, with the moments so far
  await a.locator('#tt-toggle').click();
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
  if (past) await run('cat ~/project/notes.txt; echo restored-1', /hello-from-the-past\r?\nrestored-1\r?\n/);
  else await run('ls ~/project 2>&1 | head -1; echo still-gone', /No such file[\s\S]*still-gone\r?\n/);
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
