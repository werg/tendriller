// Terminal helpers the desktop browser scenarios share (docs/DESKTOP_PEERS.md has the checklist).
//
// A terminal's screen holds the typed command as well as the program's output, so a wait for text
// the command itself contains ("waiting", "done", a file name) is met by the input line, before
// the program has run, and the next step acts on a program that is not there yet. The helpers
// here match a whole output row, never part of one: the input row starts with the prompt and
// keeps its command on the same row, so it can never be the whole of the wanted line.
import type { Locator, Page } from '@playwright/test';

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/**
 * A pattern for `.cterm-screen` text that holds `line` as a whole row of its own: a string is the
 * row's text exactly, a RegExp must match the whole row. Rows are split by "\n" (a "\r" before it
 * is ignored, and so is trailing space). Flags other than i, s and u are dropped (no g or y: a
 * pattern is tested many times; no m: its anchors mean the text's).
 */
export function outputLinePattern(line: string | RegExp): RegExp {
  const source = typeof line === 'string' ? escape(line) : line?.source;
  if (typeof source !== 'string' || source === '') {
    throw new TypeError(`An output line is a non-empty string or a RegExp, not ${String(line)}`);
  }
  const flags = typeof line === 'string' ? '' : [...line.flags].filter(flag => 'isu'.includes(flag)).join('');
  return new RegExp(`(?:^|\\n)(?:${source})[ \\t]*\\r?(?:\\n|$)`, flags);
}

/** Whether `text` (a screen's text) holds `line` as a whole row. */
export const hasOutputLine = (text: string, line: string | RegExp): boolean => outputLinePattern(line).test(text);

/** The last `count` rows of a screen's text, for a failure to show what the terminal held. */
export const screenTail = (text: string, count = 12): string => text.split(/\r?\n/u).slice(-count).join('\n');

/**
 * Waits until `screen` (a locator of a `.cterm-screen`) holds `line` as a whole output row. On a
 * timeout the failure names the line and shows the screen's last rows.
 */
export async function waitForOutputLine(
  screen: Locator,
  line: string | RegExp,
  { timeout = 60_000 }: { timeout?: number } = {},
): Promise<void> {
  const wanted = screen.filter({ hasText: outputLinePattern(line) }).first();
  try {
    await wanted.waitFor({ state: 'attached', timeout });
  } catch (error) {
    const held = await screen.first().textContent({ timeout: 2_000 }).catch(() => null);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `No output row ${String(line)} within ${timeout} ms; the screen's last rows:\n${held === null ? '(the screen is not there)' : screenTail(held)}\n${message}`,
      { cause: error },
    );
  }
}

/** Clicks the terminal's input, types `command` and presses Enter, as a person at the keyboard does. */
export async function typeCommand(page: Page, xterm: Locator, command: string): Promise<void> {
  await xterm.click();
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
}

/**
 * Types `command` into the terminal window `win` (a locator of its `.wm-window`) and waits for the
 * output row `done`, which the command must print on a row of its own and which it must not
 * itself contain as a whole row (`echo ready-0 && …` prints `ready-0`; the typed line is longer).
 */
export async function runInTerminal(
  page: Page,
  win: Locator,
  command: string,
  done: string | RegExp,
  { timeout = 60_000 }: { timeout?: number } = {},
): Promise<void> {
  await typeCommand(page, win.locator('.xterm:visible').first(), command);
  await waitForOutputLine(win.locator('.cterm-screen'), done, { timeout });
}
