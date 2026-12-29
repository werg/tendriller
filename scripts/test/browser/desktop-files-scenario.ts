// DESKTOP_FILES: files that a program writes from a terminal are saved, whoever steps it. Python
// computes, writes a file and computes on, over several steps: in the Shared Terminal's own view,
// after "Back to shell" (the page steps it on), and in a private terminal, whose file stays private.
// Wired into desktop-wm-e2e.test.ts as checkFiles(owner, visitor, {launch, launchPrivately}).
import assert from 'node:assert/strict';
import { expect, type Locator, type Page } from '@playwright/test';
import { runInTerminal, typeCommand } from './desktop-terminal.ts';
import { exitedWithStatus } from './job-exit.ts';

interface FilesFixtureWindow extends Window {
  fixtureFile: (path: string) => Promise<{ text?: string } | null>;
  fixtureProcTopic: (id: string) => string | null;
  fixtureProcRecord: (topic: string | null, id: string) => Promise<{ steps: number }>;
}

interface FilesScenarioOptions {
  launch: (page: Page, selector: string) => Promise<void>;
  launchPrivately: (page: Page, selector: string) => Promise<void>;
}

const work = 'any(i < 0 for i in range(6000000))';
const program = (name: string): string => `python3 -c '${work}; open("/mnt/shared/${name}", "w").write("text of ${name}"); ${work}'`;
const saved = (page: Page, name: string): Promise<string | null> =>
  page.evaluate(path => (window as unknown as FilesFixtureWindow).fixtureFile(path).then(file => file?.text ?? null, () => null), `/shared/${name}`);

export async function checkFiles(a: Page, b: Page, { launch, launchPrivately }: FilesScenarioOptions): Promise<void> {
  const shared = a.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  const type = (win: Locator, command: string): Promise<void> => typeCommand(a, win.locator('.xterm:visible').first(), command);
  const ended = (win: Locator, count: number): Promise<void> => expect(async () => {
    const text = await win.locator('.cterm-screen').first().textContent() ?? '';
    assert.equal(text.match(new RegExp(exitedWithStatus('python3', 0).source, 'gu'))?.length, count);
  }).toPass({ timeout: 240_000 });
  await launch(a, '#open-local-shell');
  await shared.locator('.xterm').first().waitFor({ timeout: 60_000 });

  await type(shared, program('watched.txt'));
  await ended(shared, 1);
  const pid = (await shared.locator('.cterm-screen').first().textContent())?.match(/\[(python3-[\w-]+)\] exited/u)?.[1] ?? '';
  const { steps } = await a.evaluate(async id => {
    const w = window as unknown as FilesFixtureWindow;
    return await w.fixtureProcRecord(w.fixtureProcTopic(id), id);
  }, pid);
  assert.ok(steps > 1, `the program ran for ${steps} steps`);
  for (const page of [a, b]) await expect.poll(() => saved(page, 'watched.txt'), { timeout: 60_000 }).toBe('text of watched.txt');

  await type(shared, program('left.txt'));
  await shared.getByRole('button', { name: 'Back to shell' }).click({ timeout: 120_000 });
  await expect.poll(() => saved(a, 'left.txt'), { timeout: 240_000 }).toBe('text of left.txt');

  await launchPrivately(a, '#open-local-shell');
  const mine = a.locator('.wm-window:not(.shared)[data-win-kind="terminal"]').first();
  await mine.locator('.xterm').first().waitFor({ timeout: 60_000 });
  await type(mine, program('mine.txt'));
  await ended(mine, 1);
  await runInTerminal(a, mine, 'cat /mnt/shared/mine.txt; echo', 'text of mine.txt');
  assert.equal(await saved(a, 'mine.txt'), null, 'a private window writes nothing shared');
  // A line that begins with `cd` is the shell's: it runs what follows, and a directory that is not there is refused
  await runInTerminal(a, mine, 'cd /mnt && echo "now in $PWD"', 'now in /mnt');
  await runInTerminal(a, mine, 'cd /no-such-directory || echo "still in $PWD"', 'still in /mnt');
}
