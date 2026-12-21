// Window helpers the desktop browser scenarios share.
import { expect } from '@playwright/test';

// Look at window `id` in tab `t`, as a person switching windows does: from its taskbar button, or
// its app's stack menu when several windows share one button ("2 Doom Clone"; `title` names it).
// At most two windows are on stage (one on a phone); a window this tab opened earlier may have left
// it, and someone else's new window waits in the taskbar while this person uses the stage
// (stage-arrivals.mjs). Off stage a window is hidden, and no button in it has a role
export async function showWindow(t, id, title) {
  const win = t.locator(`.wm-window[data-win-id="${id}"]`);
  const direct = t.locator(`.wtab[data-tab-win-id="${id}"]:not([data-stack])`);
  const ownStack = t.locator(`.wtab[data-stack][data-tab-win-id="${id}"]`);
  const titled = t.locator('.wtab[data-stack]', { hasText: title }).first();
  // Once this tab has the window, it is on stage or in the taskbar
  await expect.poll(async () => await win.isVisible() || await direct.isVisible() || await ownStack.isVisible() || await titled.isVisible(),
    { timeout: 60000 }).toBe(true);
  if (await win.isVisible()) return;
  if (await direct.isVisible()) await direct.click();
  else {
    await (await ownStack.isVisible() ? ownStack : titled).click();
    await t.locator(`#window-stack button[data-tab-win-id="${id}"]`).click();
  }
  await expect(win).toBeVisible({ timeout: 30000 });
}
