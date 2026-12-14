// DESKTOP_OFFLINE: Ada's device goes offline (the browser's own network switch), and she keeps
// working in the Shared Terminal. Her indicator says she is offline and counts the changes waiting
// on her device. When the network is back they go out ("Synced N changes") and both devices end
// with the same file. While Ada is offline, a direct link to Bob may still carry her changes
// (peer-to-peer; the host is not needed for that): the run logs whether Bob had them before she
// reconnected, and requires only the final agreement.
// Wired into desktop-wm-e2e.test.mjs as checkOffline(owner, visitor, {launch}).
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

const FILE = '/shared/offline-demo.txt';

export async function checkOffline(a, b, { launch }) {
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  await launch(a, '#open-local-shell');
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  const run = async (page, cmd, done) => {
    await page.locator(shell + ' .xterm:visible').click();
    await page.keyboard.type(cmd);
    await page.keyboard.press('Enter');
    await page.locator(shell + ' .cterm-screen', { hasText: done }).waitFor({ state: 'attached', timeout: 60_000 });
  };
  await run(a, `echo online-0 > /mnt${FILE} && echo ready-0`, /\nready-0\r?\n/);
  const fileOf = page => page.evaluate(path => window.fixtureFile(path).then(file => file?.text ?? null), FILE);
  await expect.poll(() => fileOf(b), { timeout: 45_000 }).toBe('online-0\n');

  // Offline: the indicator says so, and the edits wait on Ada's device
  await a.context().setOffline(true);
  await expect(a.locator('#net-pill')).toHaveAttribute('data-state', 'offline', { timeout: 15_000 });
  await run(a, `echo offline-1 >> /mnt${FILE} && echo ready-1`, /\nready-1\r?\n/);
  await run(a, `echo offline-2 >> /mnt${FILE} && echo ready-2`, /\nready-2\r?\n/);
  assert.equal(await fileOf(a), 'online-0\noffline-1\noffline-2\n', 'Ada keeps working offline');
  await expect(a.locator('#net-pill')).toHaveAttribute('title', /^Offline · \d+ changes? waiting$/u, { timeout: 15_000 });
  console.log('DESKTOP_OFFLINE waiting', await a.locator('#net-pill').getAttribute('title'));
  console.log('DESKTOP_OFFLINE bob before reconnect', JSON.stringify(await fileOf(b)));

  // Back online: the waiting changes go out, and both devices hold the same file
  await a.context().setOffline(false);
  await expect(a.locator('.os-toast', { hasText: /^Synced \d+ changes?/u })).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => fileOf(b), { timeout: 60_000 }).toBe('online-0\noffline-1\noffline-2\n');
  assert.equal(await fileOf(a), await fileOf(b));
  await expect(a.locator('#net-pill')).not.toHaveAttribute('data-state', 'offline');
  // After reloading, Ada's device still agrees
  await a.reload();
  await a.waitForFunction(() => typeof window.fixtureFile === 'function');
  await expect.poll(() => fileOf(a), { timeout: 60_000 }).toBe('online-0\noffline-1\noffline-2\n');
}
