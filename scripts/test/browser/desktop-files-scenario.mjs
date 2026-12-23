// DESKTOP_FILES: files that a program writes from a terminal are saved, whoever steps it. Python
// computes, writes a file and computes on, over several steps: in the Shared Terminal's own view,
// after "Back to shell" (the page steps it on), and in a private terminal, whose file stays private.
// Wired into desktop-wm-e2e.test.mjs as checkFiles(owner, visitor, {launch, launchPrivately}).
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { runInTerminal, typeCommand } from './desktop-terminal.mjs';
import { exitedWithStatus } from './job-exit.mjs';

const work = 'any(i < 0 for i in range(6000000))';
const program = name => `python3 -c '${work}; open("/mnt/shared/${name}", "w").write("text of ${name}"); ${work}'`;
const saved = (page, name) => page.evaluate(path => window.fixtureFile(path).then(file => file?.text ?? null, () => null), `/shared/${name}`);

export async function checkFiles(a, b, { launch, launchPrivately }) {
  const shared = a.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  const type = (win, command) => typeCommand(a, win.locator('.xterm:visible').first(), command);
  const ended = (win, count) => expect(async () => {
    const text = await win.locator('.cterm-screen').first().textContent() ?? '';
    assert.equal(text.match(new RegExp(exitedWithStatus('python3', 0).source, 'gu'))?.length, count);
  }).toPass({ timeout: 240_000 });
  await launch(a, '#open-local-shell');
  await shared.locator('.xterm').first().waitFor({ timeout: 60_000 });

  await type(shared, program('watched.txt'));
  await ended(shared, 1);
  const pid = (await shared.locator('.cterm-screen').first().textContent())?.match(/\[(python3-[\w-]+)\] exited/u)?.[1];
  const { steps } = await a.evaluate(async id => await window.fixtureProcRecord(window.fixtureProcTopic(id), id), pid);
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
}
