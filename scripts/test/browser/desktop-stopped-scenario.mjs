// DESKTOP_STOPPED=1: a public Desktop stops at a command its browsers cannot finish (the program's
// proof verifier is kept from loading, helpers/stopping-program.mjs). Ada, who administers the page,
// Bob, a signed-in member, and a guest without an account who arrives after it each see the notice
// and which command it is; only Ada gets the button, and once she takes the command back all go on.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { STOPPING_WASM } from '../helpers/stopping-program.mjs';

const STOPS = 'check > /mnt/shared/checked';

/** The page's agent installs the program, then leaves: it could finish the command for the others. */
export async function installStopping(w, agent) {
  await writeFile(join(w.app, 'check.wasm'), STOPPING_WASM);
  await w.node([w.cli, 'os', 'env', 'add', './check.wasm', '--page', 'desktop']);
  await agent.stop();
}
/** No browser of this context loads the proof verifier. */
export const withoutVerifier = ctx => ctx.route('**/_tendril/sequence-verifier.wasm', route => route.abort());

const openNotice = async tab => {
  await expect(tab.locator('#sb-stopped')).toBeVisible({ timeout: 60_000 });
  const pop = tab.locator('#stopped-pop');
  if (!await pop.isVisible()) await tab.locator('#sb-stopped').click();
  await expect(pop).toContainText(STOPS);
  return pop;
};

/** @param {{ ada: import('@playwright/test').Page, bob: import('@playwright/test').Page, openGuest: () => Promise<import('@playwright/test').Page>, shots?: string }} tabs */
export async function checkStopped({ ada, bob, openGuest, shots }) {
  const shot = async (tab, name) => {
    if (!shots) return;
    await tab.screenshot({ path: join(shots, `stopped-${name}.png`) });
    const theme = await tab.evaluate(() => { const was = document.documentElement.dataset.theme ?? ''; document.documentElement.dataset.theme = 'dark'; return was; });
    await tab.waitForTimeout(400); // colours fade over
    await tab.screenshot({ path: join(shots, `stopped-${name}-dark.png`) });
    await tab.evaluate(was => { if (was) document.documentElement.dataset.theme = was; else delete document.documentElement.dataset.theme; }, theme);
  };
  const write = (tab, name) => tab.evaluate(path => window.fixtureWrite(path, 'here').then(() => 'written', error => error.code), `/shared/${name}`);
  await expect(ada.locator('#sb-stopped')).toBeHidden();
  assert.equal(await ada.evaluate(cmd => window.fixtureRecord(cmd), STOPS), 'FOLD_STOPPED');

  // 1. Ada: told once, then the notice stays in the status bar with the button
  await expect(ada.locator('.os-toast', { hasText: STOPS })).toBeVisible({ timeout: 30_000 });
  const mine = await openNotice(ada);
  await expect(mine).toContainText(/you sent today at \d/u);
  await expect(mine.locator('[data-action="take-back"]')).toBeVisible();
  await expect(ada.locator('.os-toast', { hasText: STOPS })).toHaveCount(0);
  await shot(ada, 'administrator');

  // 2. Bob and the guest: which command, who can take it back, and no button; a write ends
  const guest = await openGuest();
  for (const [name, tab] of [['member', bob], ['guest', guest]]) {
    const pop = await openNotice(tab);
    await expect(pop).toContainText('can take this one command back');
    await expect(pop.locator('[data-action="take-back"]')).toHaveCount(0);
    await shot(tab, name);
    assert.equal(await write(tab, `late-${name}`), 'FOLD_STOPPED');
  }
  const size = guest.viewportSize();
  await guest.setViewportSize({ width: 390, height: 844 });
  await expect(await openNotice(guest)).toBeInViewport();
  await shot(guest, 'phone');
  await guest.setViewportSize(size);

  // 3. It asks first, and the first focus is on Cancel
  await openNotice(ada);
  await mine.locator('[data-action="take-back"]').click();
  await expect(mine).toContainText('cannot be undone');
  await expect(mine.locator('[data-action="take-back-cancel"]')).toBeFocused();
  await shot(ada, 'confirm');
  await mine.locator('[data-action="take-back-confirm"]').click();

  // 4. Everyone goes on
  for (const tab of [ada, bob, guest]) await expect(tab.locator('#sb-stopped')).toBeHidden({ timeout: 60_000 });
  assert.equal(await write(bob, 'after'), 'written');
  await expect.poll(() => ada.evaluate(() => window.fixtureFile('/shared/after').then(file => file?.text ?? null, () => null)), { timeout: 60_000 }).toBe('here');
}
