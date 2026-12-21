// DESKTOP_MODERATION=1: Ada, the page's owner, moderates an anonymous guest on a write-anonymous
// Desktop through "Who can do what" (docs/tutorial/templates/desktop/moderation.mjs). Each step
// checks both browsers: what the guest's panel says it may do, and what the shared desktop shows.
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';

/** A visitor without an account, in a browser context of its own. */
export async function openGuest(browser, url, { contextOptions = {}, contexts, logs }) {
  const ctx = await browser.newContext({ ...contextOptions, viewport: { width: 1280, height: 860 } });
  contexts.push(ctx);
  ctx.on('page', p => {
    p.on('crash', () => logs.push('[guest:pageerror] renderer crashed'));
    p.on('pageerror', e => logs.push(`[guest:pageerror] ${e.message}`));
    p.on('console', m => { if (m.type() === 'error') logs.push(`[guest:console] ${m.text()}`); });
  });
  const tab = await ctx.newPage();
  await tab.goto(url);
  await tab.locator('#status a', { hasText: 'Sign in' }).waitFor({ timeout: 60_000 });
  // Anyone may write here, so the guest is in the Shared VM: new windows open shared
  await tab.waitForFunction(() => document.documentElement.dataset.osMode === 'shared', null, { timeout: 90_000 });
  return tab;
}

// Open "Who can do what" from the People menu; resolves once it has read the page's rules
async function whoCan(tab) {
  await tab.evaluate(() => { const pop = document.getElementById('people-pop'); if (!pop.matches(':popover-open')) pop.showPopover(); });
  await tab.locator('#who-can').click();
  const dialog = tab.locator('dialog.os-dialog[open]').first();
  await dialog.locator('.mod-rights').waitFor({ timeout: 30_000 });
  return dialog;
}
const closeDialog = dialog => dialog.locator('.os-panel-foot .os-btn', { hasText: 'Close' }).click();
// What each wanted right's mark says (`data-yes`), read at once: a right the visitor's role does not list
// reads 'missing' (a Banned visitor sees only two rights), never a 30 s wait for a row that is not there.
// Matches like hasText: whitespace-normalized, case-insensitive substring of the row's text.
const marksOf = (dialog, wanted) => dialog.locator('.mod-rights').evaluate((list, wanted) => {
  const norm = text => text.replace(/\s+/gu, ' ').toLowerCase();
  return wanted.map(what => [...list.children].find(li => norm(li.textContent).includes(norm(what)))
    ?.querySelector('.mod-mark')?.getAttribute('data-yes') ?? 'missing');
}, wanted);

async function expectRole(tab, label, rights = {}) {
  // The rules change as the owner acts (the guest learns of a ban or an unban a moment later): open the panel,
  // read it, and close it on every try, so each try reads the rules afresh and a stale dialog never stays open
  await expect.poll(async () => {
    const dialog = await whoCan(tab);
    try {
      const seen = [await dialog.locator('p .os-badge').first().textContent(), ...await marksOf(dialog, Object.keys(rights))];
      return seen.map(s => String(s).trim().replace(/\s*\(.*$/u, ''));
    } finally {
      await closeDialog(dialog);
    }
  }, { timeout: 60_000, intervals: [1000, 2000, 4000] }).toEqual([label, ...Object.values(rights).map(String)]);
}

export async function checkModeration(owner, open, { publicUrl }) {
  const guest = await open(publicUrl);
  // The visitor's name lives in the session popover (the status bar keeps only Sign in)
  const youAre = /you are ([A-Z][a-z]+ [A-Z][a-z]+ [0-9a-f]{2})$/u;
  await expect(guest.locator('#session-pop-sub')).toHaveText(youAre, { timeout: 30_000 });
  const name = (await guest.locator('#session-pop-sub').textContent()).match(youAre)[1];
  const lifeLink = new URL('/#/app/life', publicUrl).href;
  const life = '.wm-window.shared[data-app-name="life"]';

  // 1. The guest's panel: what it may do and why; no root, no moderation, no guest list
  await expectRole(guest, 'Guest', { 'Type in shared terminals': true, 'Run a command as root': false, 'Kick, ban': false });
  {
    const dialog = await whoCan(guest);
    await expect(dialog).toContainText('Clearing this browser makes a new guest');
    await expect(dialog.locator('.mod-guests')).toHaveCount(0);
    await closeDialog(dialog);
  }

  // 2. Ada administers the page and sees the guest by the name its key gives
  await expectRole(owner, 'Administrator', { 'Kick, ban': true });
  await expect.poll(async () => {
    const dialog = await whoCan(owner);
    const listed = await dialog.locator('.mod-guest', { hasText: name }).count();
    await closeDialog(dialog);
    return listed;
  }, { timeout: 60_000, intervals: [1000, 2000, 4000] }).toBe(1);

  // Ada sees the guest's presence (live signals, not facts)
  await expect(owner.locator('#presence-list')).toContainText(name, { timeout: 60_000 });

  // 3. Terminals for members only: the guest's panel says so
  {
    const dialog = await whoCan(owner);
    const terminals = dialog.locator('#mod-terminals');
    await expect(terminals).toBeChecked();
    await terminals.uncheck();
    await expect(owner.locator('.os-toast', { hasText: 'Guests now watch terminals' })).toBeVisible({ timeout: 30_000 });
    await closeDialog(dialog);
  }
  await expectRole(guest, 'Guest', { 'Type in shared terminals': false, 'Open shared windows': true });

  // 4. The guest opens a shared Game of Life; Ada kicks it and the window closes on both screens
  await guest.goto(lifeLink);
  await guest.locator(life + ' .sim-view').first().waitFor({ timeout: 90_000 });
  await owner.locator(life + ' .sim-view').first().waitFor({ timeout: 60_000 });
  {
    const dialog = await whoCan(owner);
    const row = dialog.locator('.mod-guest', { hasText: name });
    await expect(row).toContainText('1 window');
    await row.locator('.os-btn', { hasText: 'Kick' }).click();
    await expect(owner.locator('.os-toast', { hasText: `${name}'s windows are closed` })).toBeVisible({ timeout: 30_000 });
    await closeDialog(dialog);
  }
  for (const tab of [owner, guest]) await expect(tab.locator(life)).toHaveCount(0, { timeout: 60_000 });

  // 5. It comes back; Ada bans it and undoes its last 10 minutes
  await guest.goto('about:blank');
  await guest.goto(lifeLink);
  await owner.locator(life + ' .sim-view').first().waitFor({ timeout: 90_000 });
  {
    const dialog = await whoCan(owner);
    await dialog.locator('.mod-guest', { hasText: name }).locator('.os-btn', { hasText: 'Ban…' }).click();
    const confirm = owner.locator('dialog.os-dialog[open]', { hasText: `Ban ${name}?` });
    await expect(confirm.locator('select')).toHaveValue('600000');
    await confirm.locator('.os-panel-foot .os-btn', { hasText: /^Ban$/u }).click();
    await expect(owner.locator('.os-toast', { hasText: `${name} is banned and` })).toBeVisible({ timeout: 60_000 });
    await expect(dialog.locator('.mod-guest', { hasText: name }).locator('.os-badge', { hasText: 'Banned' })).toBeVisible({ timeout: 30_000 });
    await closeDialog(dialog);
  }
  for (const tab of [owner, guest]) await expect(tab.locator(life)).toHaveCount(0, { timeout: 60_000 });
  await expectRole(guest, 'Banned', { 'Change anything shared': false });
  // Every device refuses a banned key's live signals too: its presence ages out and does not come back
  await expect(owner.locator('#presence-list')).not.toContainText(name, { timeout: 150_000 });

  // 6. A banned guest's window never reaches the shared desktop
  await guest.goto('about:blank');
  await guest.goto(lifeLink);
  await guest.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length === 1, null, { timeout: 90_000 });
  await owner.waitForTimeout(10_000);
  await expect(owner.locator(life)).toHaveCount(0);
  await expect(owner.locator('#presence-list')).not.toContainText(name);

  // 7. Unban: the guest may use the page again
  {
    const dialog = await whoCan(owner);
    await dialog.locator('.mod-guest', { hasText: name }).locator('.os-btn', { hasText: 'Unban' }).click();
    await expect(owner.locator('.os-toast', { hasText: `${name} may use the page again` })).toBeVisible({ timeout: 30_000 });
    await closeDialog(dialog);
  }
  await expectRole(guest, 'Guest', { 'Open shared windows': true });
}
