// DESKTOP_FILES, first part: what a program in a terminal is given, and how long it runs. A text far
// longer than a process takes at once is pasted into a command and into Python and arrives whole; a
// program that computes for long without output pauses, says what it took, and one press keeps it running.
// Wired into desktop-wm-e2e.test.ts as checkPrograms(owner, {launch, launchPrivately}).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { expect, type Locator, type Page } from '@playwright/test';
import { runInTerminal, typeCommand, waitForOutputLine } from './desktop-terminal.ts';
import { exitedWithStatus } from './job-exit.ts';

interface ProgramsFixtureWindow extends Window {
  fixtureFile: (path: string) => Promise<unknown>;
}

interface ProgramsScenarioOptions {
  launch: (page: Page, selector: string) => Promise<void>;
  launchPrivately: (page: Page, selector: string) => Promise<void>;
}

const TURN = 240_000;
/** The steps without output after which this page pauses a program, once it is set (desktop-wm-e2e.test.ts reads it). */
export const SILENT_STEPS_KEY = 'fixture-silent-steps';

const paste = async (page: Page, win: Locator, text: string): Promise<void> => {
  await win.locator('.xterm:visible').first().click();
  await page.evaluate(value => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
};
const ends = (win: Locator, program: string, status: number): Promise<void> =>
  expect(win.locator('.cterm-screen').first()).toContainText(exitedWithStatus(program, status), { timeout: TURN });

export async function checkPrograms(page: Page, { launch, launchPrivately }: ProgramsScenarioOptions): Promise<void> {
  const shared = page.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  await launch(page, '#open-local-shell');
  await shared.locator('.xterm').first().waitFor({ timeout: 60_000 });

  // Into a command that reads its input: 130 KB, of which a process takes about 48 KB at once
  const lines = Array.from({ length: 2000 }, (_, i) => `${String(i).padStart(4, '0')} ${'pasted text '.repeat(5)}`.trimEnd());
  const text = `${lines.join('\n')}\n`;
  await typeCommand(page, shared.locator('.xterm:visible').first(), 'python3 -c \'import sys; t = sys.stdin.read(); open("/mnt/shared/pasted.txt", "w").write(t)\'');
  await expect(shared.getByRole('button', { name: 'Back to shell' })).toBeVisible({ timeout: TURN });
  await paste(page, shared, text);
  await page.keyboard.press('Control+D');
  await ends(shared, 'python3', 0);
  await runInTerminal(page, shared, 'sha256sum /mnt/shared/pasted.txt', new RegExp(`${createHash('sha256').update(text).digest('hex')}\\s.*`, 'u'));

  // Into Python: every line runs once, in order. The answer starts a row of its own, after the prompts
  // (`[>]{3}`: Playwright reads two `>` in a row as its own)
  await runInTerminal(page, shared, 'python3', /[>]{3} ?/u, { timeout: TURN });
  const adds = Array.from({ length: 1000 }, (_, i) => `n = n * 31 % 1000003 + ${i}  # ${'a long line '.repeat(5)}`);
  await paste(page, shared, `n = 1\n${adds.join('\n')}\nprint("\\nn is", n)\n`);
  const n = adds.reduce((value, _, i) => value * 31 % 1000003 + i, 1);
  await waitForOutputLine(shared.locator('.cterm-screen'), `n is ${n}`, { timeout: TURN });
  await typeCommand(page, shared.locator('.xterm:visible').first(), 'exit(3)');
  await ends(shared, 'python3', 3);

  // The page asks after one step instead of 2,000. In a local window nobody else steps the program. A step
  // grows with the device's speed, so only the first one has a known size: a program longer than that is
  // asked about on any device
  await page.evaluate(key => localStorage.setItem(key, '1'), SILENT_STEPS_KEY);
  await page.reload();
  await page.waitForFunction(() => typeof (window as unknown as ProgramsFixtureWindow).fixtureFile === 'function');
  await launchPrivately(page, '#open-local-shell');
  const mine = page.locator('.wm-window:not(.shared)[data-win-kind="terminal"]').first();
  await mine.locator('.xterm').first().waitFor({ timeout: 60_000 });
  const notice = mine.locator('.silent-program');
  /** A loop without end, which the window's Stop ends, wherever its process tree is */
  const stopLoop = async (win: Locator): Promise<void> => {
    const asks = win.locator('.silent-program');
    await typeCommand(page, win.locator('.xterm:visible').first(), 'python3 -c \'while True: pass\'');
    await expect(asks).toBeVisible({ timeout: TURN });
    await asks.getByRole('button', { name: 'Stop' }).click();
    await expect(asks).toBeHidden({ timeout: 60_000 });
    await runInTerminal(page, win, 'echo back-$((40 + 2))', 'back-42');
  };
  await typeCommand(page, mine.locator('.xterm:visible').first(), 'python3 -c \'print("total", sum(i % 7 for i in range(40000000)))\'');
  const total = mine.locator('.cterm-screen').filter({ hasText: /(?:^|\n)total 119999995\s/u });
  let pauses = 0;
  let counted = 0;
  for (;;) {
    await expect(notice.filter({ visible: true }).or(total).first()).toBeVisible({ timeout: TURN });
    if (!await notice.isVisible()) break;
    pauses++;
    // A step already on its way when the limit is reached still runs and is counted
    const steps = Number(/without any output\. So far it took ([\d,]+) steps/u.exec(await notice.innerText())?.[1].replaceAll(',', ''));
    assert.ok(steps >= counted + 1 && steps <= counted + 2, `it asks one step on: ${counted}, then ${steps}`);
    counted = steps;
    await notice.getByRole('button', { name: 'Keep running' }).click();
    await expect(notice).toBeHidden({ timeout: 5_000 });
  }
  assert.ok(pauses > 0, 'the program paused');
  await ends(mine, 'python3', 0);

  await stopLoop(mine);
  await stopLoop(shared);
  await page.evaluate(key => localStorage.removeItem(key), SILENT_STEPS_KEY);
  await page.reload();
  await page.waitForFunction(() => typeof (window as unknown as ProgramsFixtureWindow).fixtureFile === 'function');
}
