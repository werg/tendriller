// DESKTOP_TRUST: a visitor sees how each result is known and can check it. Ada runs a Shared
// Terminal command that writes a file. Bob's Desktop shows her result at once, marked "Signed by …
// · not checked" (his browser trusted her signed step). Bob opens "Who ran what", picks the result
// and presses Verify: his browser runs the step again, reports what it fetched, and the badge
// becomes "checked in your browser". Bob then asks the File Explorer where the file came from: it
// names Ada's command, links that moment (UX1's deep link `#/?t=<fact id>…`, a fact Bob's history
// lists) and lists the file's history. "What my browser did" counts at least one checked step.
// Wired into desktop-wm-e2e.test.mjs as checkTrust(owner, visitor, {launch}).
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { runInTerminal } from './desktop-terminal.mjs';
import { showWindow } from './desktop-windows.mjs';

const COMMAND = 'echo trust-from-ada > /mnt/shared/trust.txt && echo done';

export async function checkTrust(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());

  // Ada runs a command in the Shared Terminal. Her own strip says her browser ran it.
  await launch(a, '#open-local-shell');
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  // The command's own "done" row, not the typed line that ends in the word
  await runInTerminal(a, a.locator(shell), COMMAND, 'done', { timeout: 45_000 });
  await expect(a.locator(shell + ' [data-trust-strip] [data-trust]')).toHaveText(/^Ran in your browser/, { timeout: 30_000 });

  // Bob sees the result signed and not checked, without having run it.
  await expect.poll(() => b.evaluate(async () => (await window.fixtureFile('/shared/trust.txt'))?.text), { timeout: 45_000 }).toBe('trust-from-ada\n');
  // Ada's terminal is someone else's window on Bob's desktop: on his stage, or in his taskbar (stage-arrivals.mjs)
  await showWindow(b, await a.locator(shell).first().getAttribute('data-win-id'), 'Terminal');
  const strip = b.locator(shell + ' [data-trust-strip]');
  await expect(strip.locator('[data-trust]')).toHaveAttribute('data-trust', 'signed', { timeout: 45_000 });
  await expect(strip.locator('[data-trust]')).toHaveText(/^Signed by .+ · not checked/);

  // Who ran what → Ada's result → Verify: his browser runs it again and the badge becomes checked.
  await strip.locator('[data-action="trust-who"]').click();
  const who = b.locator('dialog[data-trust-dialog="who-ran-what"]');
  await who.locator('button.trust-row', { hasText: COMMAND }).click();
  const where = b.locator('dialog[data-trust-dialog="provenance"]');
  await expect(where).toContainText(COMMAND);
  await expect(where.locator('[data-trust]')).toHaveAttribute('data-trust', 'signed', { timeout: 30_000 });
  await where.locator('[data-action="trust-verify"]').click();
  await expect(where.locator('.trust-progress')).toHaveText(/^Matches what .+ signed: your browser ran [1-9]\d* steps? again/, { timeout: 120_000 });
  await expect(where.locator('[data-trust]')).toHaveAttribute('data-trust', 'checked', { timeout: 30_000 });
  await expect(where.locator('[data-trust]')).toHaveText(/ · checked in your browser$/);
  const moment = await where.locator('[data-action="trust-jump"]').getAttribute('href');
  assert.match(moment, /[?&]t=[0-9a-f]{64}/u, 'the moment link names the fact that ran the command');
  // ... a fact Bob's own history lists, never the write's id (which no moment names)
  const at = /[?&]t=([0-9a-f]{64})/u.exec(moment)[1];
  await expect.poll(() => b.evaluate(() => window.fixtureFacts(['os/desktop'])), { timeout: 30_000 })
    .toContain(at);
  // What the command read: the redirect looked up trust.txt before it existed, so it is listed as not there
  await where.locator('[data-action="trust-reads"]').click();
  await expect(where.locator('.trust-progress').last()).toHaveText(/^It read \d+ paths? from the drive and looked for [1-9]\d* that (?:was|were) not there\.$/, { timeout: 30_000 });
  await expect(where.locator('.trust-row', { hasText: '/mnt/shared/trust.txt' })).toContainText('not there');
  await where.locator('button[aria-label="Close"]').click();
  await expect(strip.locator('[data-trust]')).toHaveAttribute('data-trust', 'checked', { timeout: 30_000 });

  // Where did the file come from? Ada's command, its moment, and the file's history.
  await launch(b, '#open-files');
  const files = b.locator('.wm-window[data-win-kind="file-explorer"]');
  await files.getByPlaceholder('Filter files…').fill('trust');
  await files.getByText('trust.txt', { exact: true }).first().click();
  await files.locator('[data-fe-action="where-from"]').click();
  const file = b.locator('dialog[data-trust-dialog="provenance"]');
  await expect(file).toContainText('/mnt/shared/trust.txt');
  await expect(file).toContainText(COMMAND);
  assert.match(await file.locator('[data-action="trust-jump"]').getAttribute('href'), new RegExp(`t=${/t=([0-9a-f]{64})/u.exec(moment)[1]}`, 'u'),
    'the file and the terminal line name the same moment');
  await file.locator('[data-action="trust-history"]').click();
  await expect(file.locator('ol.trust-list li')).toHaveCount(1, { timeout: 30_000 });
  await expect(file.locator('ol.trust-list')).toContainText(COMMAND);
  await file.locator('button[aria-label="Close"]').click();

  // What my browser did: it checked at least one step.
  await b.locator('#sb-browser-work').click();
  const work = b.locator('dialog[data-trust-dialog="browser-work"]');
  await expect(work.locator('.trust-work-sentence')).toHaveText(/^You downloaded .+; you .*checked [1-9]/, { timeout: 30_000 });
  console.log('DESKTOP_TRUST', await work.locator('.trust-work-sentence').textContent());
}
