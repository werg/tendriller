// Window helpers the desktop browser scenarios share.
import { expect, type Locator, type Page } from '@playwright/test';

// Look at window `id` in tab `t`, as a person switching windows does: from its taskbar button, or
// its app's stack menu when several windows share one button ("2 Doom Clone"; `title` names it).
// At most two windows are on stage (one on a phone); a window this tab opened earlier may have left
// it, and someone else's new window waits in the taskbar while this person uses the stage
// (stage-arrivals.mjs). Off stage a window is hidden, and no button in it has a role
export async function showWindow(t: Page, id: string | null, title: string): Promise<void> {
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

/**
 * Opens a dialog, reads it, and closes it however the read ends, so a try that fails leaves nothing
 * open. A dialog a failed try left behind is what the next try reads (a poll that opened a second
 * one read the first, stale, one), and a poll that opens one each try needs it gone each time.
 * `open()` resolves to the dialog (a locator) as soon as it is opened: wait for what the read
 * needs inside `read(dialog)`, so a dialog that never fills is closed too. `close(dialog)`
 * defaults to the panel's Close button, or Escape when it has none; it does nothing for a dialog
 * that is not open. A failing close never hides the read's own failure.
 */
export async function withDialog<T>(
  open: () => Promise<Locator>,
  read: (dialog: Locator) => Promise<T>,
  close: (dialog: Locator) => Promise<void> = closeDialog,
): Promise<T> {
  const dialog = await open();
  let value: T | undefined;
  let failure: { error: unknown } | undefined;
  try {
    value = await read(dialog);
  } catch (error) {
    failure = { error };
  }
  try {
    await close(dialog);
  } catch (error) {
    if (!failure) throw error;
  }
  if (failure) throw failure.error;
  return value as T;
}

/**
 * Opens the app in a window on stage. Whoever is not part of a window sees its card, with Open App and
 * no Fork, until they press Open App (observed-window.mjs); its opener has the app, and Fork, at once.
 */
export async function openObservedApp(win: Locator): Promise<void> {
  const open = win.locator('[data-action="open-observed"]:visible');
  const fork = win.locator('.wm-titlebar [data-action=fork]:not([hidden]):enabled');
  await open.or(fork).first().waitFor({ timeout: 60_000 });
  if (await open.isVisible().catch(() => false)) await open.click();
  await fork.waitFor({ timeout: 60_000 });
}

async function closeDialog(dialog: Locator): Promise<void> {
  if (await dialog.count() === 0) return;
  const button = dialog.locator('.os-panel-foot .os-btn', { hasText: 'Close' });
  if (await button.count() > 0) await button.click();
  else await dialog.page().keyboard.press('Escape');
}

/** The text of `locator` as a person reads it (innerText: layout line breaks, hidden text left out), whitespace collapsed. */
export const renderedText = async (locator: Locator): Promise<string> => (await locator.innerText()).replace(/\s+/gu, ' ').trim();

/**
 * Waits until `target` shows the text `source` shows, both read as rendered text. A comparison
 * reads both sides the same way: innerText (what is rendered) differs from textContent (what the
 * markup holds) by every layout line break, so the same text read one way on each side differs.
 */
export async function expectSameRenderedText(
  source: Locator,
  target: Locator,
  { timeout = 30_000 }: { timeout?: number } = {},
): Promise<void> {
  const expected = await renderedText(source);
  await expect.poll(() => renderedText(target), { timeout }).toBe(expected);
}
