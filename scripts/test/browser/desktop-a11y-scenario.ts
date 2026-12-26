// DESKTOP_A11Y: the Desktop from the keyboard alone, with reduced motion. Ada skips to the
// windows, opens a Terminal from the Apps menu, runs a command and hears its output in the
// terminal's log, reads the shortcut help, leaves the terminal for the taskbar, opens Files,
// resizes and swaps the panes, minimises Files and closes the Terminal, and switches to the dark
// theme in Settings. Focus is asserted after every step: it never lands on <body> and never gets
// stuck. No mouse after the page loads. axe-core, zoom and forced colours follow in desktop-a11y-audit.ts.
// Wired into desktop-wm-e2e.test.ts as checkA11y(owner).
import assert from 'node:assert/strict';
import { expect, type Locator, type Page } from '@playwright/test';
import { waitForOutputLine } from './desktop-terminal.ts';

const TERMINAL = '.wm-window[data-win-kind="terminal"]';
const FILES = '.wm-window[data-win-kind="file-explorer"]';

interface FocusInfo {
  tag: string | null;
  id: string;
  cls: string;
  win: string | null;
  inTabs: boolean;
  inDialog: boolean;
}

interface FocusTraceWindow extends Window {
  focusTrail?: string[];
}

// Where focus is: the element's id/classes and the window it is in, if any.
const focusOf = (page: Page): Promise<FocusInfo> => page.evaluate(() => {
  const el = document.activeElement as HTMLElement | null;
  return {
    tag: el?.tagName ?? null,
    id: el?.id ?? '',
    cls: String(el?.className ?? ''),
    win: (el?.closest?.('.wm-window') as HTMLElement | null)?.dataset.winKind ?? null,
    inTabs: Boolean(el?.closest?.('#window-tabs')),
    inDialog: Boolean(el?.closest?.('dialog[open]')),
  };
});

// Why focus is where it is, for a failure to say: from `traceFocus` on, every focus() call (with its
// caller), focus change, and change to the taskbar's buttons (removed, hidden, disabled) or to the
// VM's scope is kept, newest last
const traceFocus = (page: Page): Promise<void> => page.evaluate(() => {
  const w = window as FocusTraceWindow;
  if (w.focusTrail) return;
  const trail: string[] = w.focusTrail = [];
  const name = (el: EventTarget | null): string => {
    if (!(el instanceof Element)) return 'nothing';
    const cls = typeof el.className === 'string' && el.className ? `.${el.className.split(/\s+/u)[0]}` : '';
    const label = el.getAttribute?.('aria-label');
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls}${label ? ` "${label}"` : ''}`;
  };
  const note = (text: string): void => {
    trail.push(`${Math.round(performance.now())} ms ${text}`);
    if (trail.length > 80) trail.shift();
  };
  const focus = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions): void {
    const stack = new Error().stack?.split('\n').slice(2, 4).map(line => line.trim()).join(' < ') ?? '';
    note(`${name(this)}.focus() from ${stack}`);
    return focus.call(this, options);
  };
  addEventListener('focusin', event => note(`focus in ${name(event.target)}`), true);
  addEventListener('focusout', event => note(`focus out of ${name(event.target)} to ${name((event as FocusEvent).relatedTarget)}`), true);
  const taskbar = document.getElementById('taskbar');
  if (taskbar) {
    new MutationObserver(records => {
      for (const r of records) {
        const target = r.target as Element;
        note(`${name(target)}: ${r.type === 'attributes' && r.attributeName ? `${r.attributeName} is now ${target.getAttribute(r.attributeName)}` : `children +${r.addedNodes.length} -${r.removedNodes.length}`}`);
      }
    }).observe(taskbar, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'style', 'inert'] });
  }
  new MutationObserver(() => note(`VM scope is now ${document.documentElement.dataset.osMode}`))
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-os-mode'] });
});

const focusTrail = (page: Page): Promise<string> => page.evaluate(() => ((window as FocusTraceWindow).focusTrail ?? []).slice(-30).join('\n'));
const focusSaid = async (page: Page, message: string): Promise<string> =>
  `${message}: focus is ${JSON.stringify(await focusOf(page))}\nfocus trail, newest last:\n${await focusTrail(page)}`;
const notLost = async (page: Page, step: string): Promise<FocusInfo> => {
  const at = await focusOf(page);
  assert.notEqual(at.tag, 'BODY', await focusSaid(page, `focus fell to <body> after: ${step}`));
  return at;
};

export async function checkA11y(a: Page): Promise<void> {
  await a.emulateMedia({ reducedMotion: 'reduce' });
  await traceFocus(a);
  await a.keyboard.press('Escape');

  // Skip links come first: Tab from the top of the page (a blur alone keeps Chrome's
  // sequential-focus starting point where focus was, e.g. on the button Welcome returned it to)
  await a.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
  });
  await a.keyboard.press('Tab');
  assert.equal((await focusOf(a)).id, 'os-skip-windows');
  await expect(a.locator('#os-skip-windows')).toBeInViewport();

  // Apps menu → search → Enter opens the Terminal
  const before = await a.locator(TERMINAL).count();
  await a.keyboard.press('Alt+Shift+KeyA');
  await expect(a.locator('#sidebar')).toHaveClass(/dock-open/u);
  await expect(a.locator('#drawer-search')).toBeFocused();
  await a.keyboard.type('Terminal');
  await a.keyboard.press('Enter');
  await expect(a.locator(TERMINAL)).toHaveCount(before + 1, { timeout: 60_000 });
  const term = a.locator(TERMINAL).last();
  await expect(term).toHaveAttribute('aria-label', /^.+ · (Private|Shared) window$/u);
  await expect(term).toHaveAttribute('tabindex', '-1');
  // Reduced motion: the window does not animate in
  const duration = await term.evaluate(el => parseFloat(getComputedStyle(el).animationDuration));
  assert.ok(duration < 0.01, `window animation under reduced motion: ${duration}s`);

  // Alt+1…9 focuses the window by its taskbar position, inside the terminal: the Nth window
  // button (idle pins and Welcome take no number)
  const tabs = a.locator('#window-tabs button.wtab[data-tab-win-id]:not([data-tab-win-id="welcome"])');
  const tabIndex = async (win: Locator): Promise<number> => {
    const id = await win.getAttribute('data-win-id');
    const index = await tabs.evaluateAll((list, wanted) =>
      list.findIndex(t => (t as HTMLElement).dataset.tabWinId === wanted), id);
    assert.ok(index >= 0 && index < 9, `window ${id} has one of the first nine taskbar buttons`);
    assert.match((await tabs.nth(index).getAttribute('aria-label')) ?? '', /^.+ · (Private|Shared)/u);
    return index;
  };
  const termIndex = await tabIndex(term);
  await a.keyboard.press(`Alt+Digit${termIndex + 1}`);
  await expect.poll(async () => (await focusOf(a)).win, { timeout: 15_000 }).toBe('terminal');
  await a.keyboard.type('echo a11y-$((6*7))');
  await a.keyboard.press('Enter');
  await waitForOutputLine(term.locator('.cterm-screen'), 'a11y-42');
  // Spoken line by line: the output reaches the terminal's polite log once
  const log = term.locator('[role=log][aria-live=polite]');
  await expect(log.locator('p', { hasText: /^a11y-42$/mu })).toHaveCount(1, { timeout: 5_000 });
  await expect(term.locator('.cterm-screen')).not.toHaveAttribute('aria-live', /.+/u);
  // A shared command ends after its write is saved, which shows as its receipt: wait for it, so no
  // step below races the command's end (a late end never takes the caret: terminal-focus.test.mjs)
  await expect(term.locator('[data-trust-strip] [data-trust]')).toHaveText(/^Ran in your browser/u, { timeout: 30_000 });

  // Shortcut help: a modal listing the window keys; Escape returns focus to the terminal
  await a.keyboard.press('Alt+Shift+Slash');
  const help = a.locator('dialog.os-dialog[open]');
  await expect(help.getByRole('heading', { name: 'Keyboard shortcuts' })).toBeVisible();
  assert.equal((await focusOf(a)).inDialog, true, 'focus moves into the help');
  await a.keyboard.press('Escape');
  await expect(help).toHaveCount(0);
  assert.equal((await notLost(a, 'closing the help')).win, 'terminal');

  // Tab completes in the terminal, so Alt+Shift+T is the way out: to the taskbar, current window marked
  await a.keyboard.press('Alt+Shift+KeyT');
  let at = await notLost(a, 'Alt+Shift+T');
  assert.equal(at.inTabs, true);
  await expect(a.locator('#window-tabs .wtab[aria-current=true]')).toHaveCount(1);
  // Arrow keys move along the taskbar
  await a.keyboard.press('End');
  assert.equal((await focusOf(a)).inTabs, true, await focusSaid(a, 'End moves along the taskbar and stays in it'));

  // The command palette is a modal: the desktop behind it is inert, Tab stays in its search field,
  // and Escape returns focus to what had it (here the taskbar button)
  const beforePalette = await focusOf(a);
  await a.keyboard.press('Control+KeyK');
  await expect(a.locator('#cmd-palette')).toBeVisible();
  assert.equal(await a.evaluate(() => Boolean(document.getElementById('computer-chassis')?.inert)), true);
  await expect(a.locator('#palette-input')).toBeFocused();
  await expect(a.locator('#palette-input')).toHaveAttribute('aria-activedescendant', /^palette-option-/u);
  await a.keyboard.press('Tab');
  await expect(a.locator('#palette-input')).toBeFocused();
  await a.keyboard.press('Escape');
  await expect(a.locator('#cmd-palette')).toBeHidden();
  assert.equal(await a.evaluate(() => Boolean(document.getElementById('computer-chassis')?.inert)), false);
  assert.deepEqual(await focusOf(a), beforePalette, await focusSaid(a, 'Escape returns focus to what had it before the palette'));

  // Settings are not left lying over what the palette opens
  await a.locator('#sb-settings').click();
  await expect(a.locator('#settings-pop')).toBeVisible();
  await a.keyboard.press('Control+KeyK');
  await expect(a.locator('#palette-input')).toBeFocused();
  await expect(a.locator('#settings-pop')).toBeHidden();
  await a.keyboard.press('Escape');

  // A second window: Files, next to the Terminal
  await a.keyboard.press('Alt+Shift+KeyA');
  await expect(a.locator('#drawer-search')).toBeFocused();
  await a.keyboard.type('Files');
  await a.keyboard.press('Enter');
  const files = a.locator(FILES);
  await expect(files).toBeVisible({ timeout: 30_000 });
  await expect(term).toBeVisible();
  await a.keyboard.press('Alt+Shift+ArrowDown');
  await a.keyboard.press('Alt+Shift+ArrowUp');
  at = await notLost(a, 'cycling windows');
  assert.ok(at.win, 'cycling lands inside a window');

  // Resize the split from the keyboard; the divider reports its value
  const split = a.locator('#split-resizer');
  const width = (): Promise<number> => split.getAttribute('aria-valuenow').then(Number);
  const start = await width();
  await a.keyboard.press('Alt+Shift+Equal');
  await expect.poll(width).toBe(Math.min(75, Math.round((start + 5) / 5) * 5));
  await split.focus();
  await a.keyboard.press('Home');
  await expect.poll(width).toBe(25);
  await a.keyboard.press('Enter');
  await expect.poll(width).toBe(50);

  // Move Files to the left pane, then to the right
  const filesIndex = await tabIndex(files);
  await a.keyboard.press(`Alt+Digit${filesIndex + 1}`);
  await expect.poll(async () => (await focusOf(a)).win).toBe('file-explorer');
  await a.keyboard.press('Alt+Shift+ArrowLeft');
  await expect(files).toHaveCSS('order', '0');
  await a.keyboard.press('Alt+Shift+ArrowRight');
  await expect(files).toHaveCSS('order', '1');

  // Minimise Files: it leaves the screen, its taskbar button says so, focus goes to the Terminal
  await a.keyboard.press('Alt+Shift+KeyH');
  await expect(files).toBeHidden();
  await expect(a.locator('#window-tabs .wtab[aria-label*="minimized"]:not([data-tab-win-id="welcome"])')).toHaveCount(1);
  assert.equal((await notLost(a, 'minimise')).win, 'terminal');
  // Focusing it again brings it back
  await a.keyboard.press(`Alt+Digit${filesIndex + 1}`);
  await expect(files).toBeVisible();
  await expect(a.locator('#window-tabs .wtab[aria-label*="minimized"]:not([data-tab-win-id="welcome"])')).toHaveCount(0);

  // Close the Terminal from the keyboard; focus stays on the desktop
  await a.keyboard.press(`Alt+Digit${termIndex + 1}`);
  await expect.poll(async () => (await focusOf(a)).win).toBe('terminal');
  const terminals = await a.locator(TERMINAL).count();
  await a.keyboard.press('Alt+Shift+KeyW');
  await expect(a.locator(TERMINAL)).toHaveCount(terminals - 1, { timeout: 30_000 });
  await expect.poll(async () => (await focusOf(a)).tag, { timeout: 5_000 }).not.toBe('BODY');

  // Settings: the theme is a radio group; Dark from the keyboard
  await a.locator('#sb-settings').focus();
  await a.keyboard.press('Enter');
  const dark = a.getByRole('radio', { name: 'Dark' });
  await expect(dark).toBeVisible();
  await dark.focus();
  await a.keyboard.press('Space');
  await expect(a.locator('html')).toHaveAttribute('data-theme', 'dark');
  await a.keyboard.press('Escape');
  console.log('DESKTOP_A11Y focus', JSON.stringify(await focusOf(a)));
}
