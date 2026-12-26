// DESKTOP_CHAOS: two people use one Shared VM for a while, badly. A seed decides what each does next: run commands
// that write files, open, close, minimise and drag windows, press Ctrl-C, reload, lose the network, close the tab
// while a command runs, turn the screen to a phone's width, while the host restarts now and then. Every few steps
// everybody comes back online, and the promises of the Desktop are checked:
//   · a write the terminal confirmed is there exactly once, in order, on both devices
//   · a write whose tab was closed before it answered is there once or not at all, and both devices agree which
//   · every window has its taskbar button, no control is cut off or covered, nothing threw
// DESKTOP_CHAOS_SEED repeats a run, DESKTOP_CHAOS_STEPS sets its length (default 40), DESKTOP_CHAOS_ENTRIES takes the
// JSON list a failed run printed, or a part of it, and plays exactly that.
// Wired into desktop-wm-e2e.test.ts as checkChaos({ ada, bob }, { host, launch }).
import assert from 'node:assert/strict';
import { expect, type Locator, type Page } from '@playwright/test';
import { createRng, parseSeed, randomSeed, type Rng } from '../../../test/chaos/prng.ts';
import { layoutProblems, settle } from './desktop-a11y-audit.ts';
import { typeCommand, waitForOutputLine } from './desktop-terminal.ts';

const HEAL_EVERY = 10;
const DIR = '/shared/chaos';
const TERMINALS = '.wm-window.shared[data-win-kind="terminal"]';
const APPS = ['#open-files', '#open-local-shell', '#open-life'] as const;
const VIEWPORTS = [
  { width: 1280, height: 860 },
  { width: 1024, height: 640 },
  { width: 390, height: 780 },
] as const;

type PersonName = 'ada' | 'bob';

interface PersonState {
  name: PersonName;
  page: Page;
  url: string;
  online: boolean;
  terminal: string | null;
  files: Map<string, string[]>;
  maybe: Set<string>;
  gone: Set<string>;
}

interface ChaosEntry {
  do: string;
  who?: PersonName;
  n: number | string;
  app?: number;
  nth?: number;
  dx?: number;
  dy?: number;
  text?: string;
  theme?: string;
  size?: number;
}

interface ActionSpec {
  weight: number;
  when?: (person: PersonState) => boolean;
  args?: (rng: Rng) => Partial<ChaosEntry>;
}

interface ChaosFixtureWindow extends Window {
  fixtureAdmit: (key: string) => unknown;
  fixtureKey: string;
  fixtureReader: () => boolean;
  fixtureFile: (path: string) => Promise<{ text?: string } | null>;
}

interface ChaosOptions {
  host: { restart: () => Promise<void> };
  launch: (page: Page, selector: string, options?: Record<string, unknown>) => Promise<void>;
}

const confirmedPaths = (person: PersonState): string[] =>
  [...person.files.entries()].filter(([, tokens]) => tokens.length > 0).map(([path]) => path);

/** What a step may be, how often, and what has to hold for it. `who` is the person it happens to. */
const ACTIONS: Record<string, ActionSpec> = {
  write: { weight: 10 },
  move: { weight: 2, when: person => confirmedPaths(person).length > 0 },
  remove: { weight: 1, when: person => confirmedPaths(person).length > 1 },
  burst: { weight: 2 },
  interrupt: { weight: 2 },
  bcJob: { weight: 2 },
  open: { weight: 3, args: rng => ({ app: rng.int(0, APPS.length - 1) }) },
  close: { weight: 3, args: rng => ({ nth: rng.int(0, 9) }) },
  minimise: { weight: 2, args: rng => ({ nth: rng.int(0, 9) }) },
  drag: { weight: 2, args: rng => ({ nth: rng.int(0, 9), dx: rng.int(-900, 900), dy: rng.int(-600, 600) }) },
  palette: { weight: 2, args: rng => ({ text: rng.pick(['', 'term', 'dark', 'zzz', 'share']) }) },
  theme: { weight: 1, args: rng => ({ theme: rng.pick(['Dark', 'Light']) }) },
  resize: { weight: 2, args: rng => ({ size: rng.int(0, VIEWPORTS.length - 1) }) },
  offline: { weight: 3, when: person => person.online },
  online: { weight: 5, when: person => !person.online },
  reload: { weight: 3, when: person => person.online },
  killTab: { weight: 2, when: person => person.online },
  restartHost: { weight: 1 },
};

export async function checkChaos(
  { ada, bob }: { ada: Page; bob: Page },
  { host, launch }: ChaosOptions,
): Promise<void> {
  const seed = parseSeed(process.env.DESKTOP_CHAOS_SEED) ?? randomSeed();
  const steps = Number(process.env.DESKTOP_CHAOS_STEPS ?? 40);
  const given: ChaosEntry[] | null = process.env.DESKTOP_CHAOS_ENTRIES
    ? JSON.parse(process.env.DESKTOP_CHAOS_ENTRIES) as ChaosEntry[]
    : null;
  const rng = createRng(seed);
  const played: ChaosEntry[] = [];
  const errors: string[] = [];
  const times: [string, number][] = [];
  console.log(`DESKTOP_CHAOS seed ${seed}, ${given ? `${given.length} given entries` : `${steps} steps`}`);

  const watch = (name: PersonName, page: Page): void => {
    page.on('pageerror', error => errors.push(`${name}: ${error.stack || error.message}`));
    page.on('crash', () => errors.push(`${name}: the tab crashed`));
  };
  /** `files`: path → the tokens it must hold, in order; `maybe`: tokens of writes whose tab was closed before they answered. */
  const person = (name: PersonName, page: Page): PersonState => ({
    name, page, url: page.url(), online: true, terminal: null, files: new Map(), maybe: new Set(), gone: new Set(),
  });
  const people: Record<PersonName, PersonState> = { ada: person('ada', ada), bob: person('bob', bob) };
  for (const { name, page } of Object.values(people)) watch(name, page);
  await ada.evaluate(key => (window as unknown as ChaosFixtureWindow).fixtureAdmit(key), await bob.evaluate(() => (window as unknown as ChaosFixtureWindow).fixtureKey));
  await bob.waitForFunction(() => (window as unknown as ChaosFixtureWindow).fixtureReader());

  const ready = (page: Page): Promise<unknown> =>
    page.waitForFunction(() => typeof (window as unknown as ChaosFixtureWindow).fixtureFile === 'function' && document.documentElement.dataset.osMode === 'shared', null, { timeout: 90_000 });
  /** Nothing open over the windows: palette, menu, popover, dialog. */
  const calm = async (page: Page): Promise<void> => {
    for (let n = 0; n < 4 && await page.evaluate(() => Boolean(document.querySelector('dialog[open], [popover]:popover-open, .wm-menu') || document.getElementById('cmd-palette')?.checkVisibility())); n++) {
      await page.keyboard.press('Escape');
    }
    if (await page.locator('#welcome').isVisible()) await page.locator('.welcome-enter').click();
  };
  /** The terminal this person types in: their own, opened again when it was closed. */
  const terminalOf = async (who: PersonState): Promise<Locator> => {
    const { page } = who;
    await calm(page);
    if (who.terminal && await page.locator(`.wm-window[data-win-id="${who.terminal}"]`).count()) {
      const win = page.locator(`.wm-window[data-win-id="${who.terminal}"]`);
      if (!await win.isVisible()) {
        // Several terminals share a button, which lists them
        const several = page.locator('#window-tabs [data-stack="terminal"]');
        if (await several.count()) {
          await several.click();
          await page.locator(`#window-stack [data-tab-win-id="${who.terminal}"]`).click();
        } else {
          await page.locator(`#window-tabs [data-tab-win-id="${who.terminal}"]`).click();
        }
      }
      await expect(win).toBeVisible();
      return win;
    }
    const ids = (): Promise<(string | undefined)[]> =>
      page.locator(TERMINALS).evaluateAll(list => list.map(el => (el as HTMLElement).dataset.winId));
    const before = await ids();
    await launch(page, '#open-local-shell', { modifiers: [] });
    // The other person's new terminal may arrive meanwhile; the one opened here has the focus
    const opened = async (): Promise<string | null> => {
      const id = await page.locator('.wm-window.focused').first().getAttribute('data-win-id', { timeout: 1000 }).catch(() => null);
      return id && !before.includes(id) && (await ids()).includes(id) ? id : null;
    };
    await expect.poll(async () => (who.terminal = await opened()), { timeout: 60_000, message: 'a new Shared Terminal opens' }).not.toBeNull();
    return page.locator(`.wm-window[data-win-id="${who.terminal}"]`);
  };
  const type = async (who: PersonState, command: string): Promise<Locator> => {
    const win = await terminalOf(who);
    await typeCommand(who.page, win.locator('.xterm:visible').first(), command);
    return win;
  };
  /** Runs `command` and waits until the terminal says that it is done. */
  const run = async (who: PersonState, command: string, n: number | string): Promise<void> => {
    const win = await type(who, `${command} && echo ok-${n}`);
    await waitForOutputLine(win.locator('.cterm-screen'), `ok-${n}`, { timeout: 90_000 });
  };
  const windowAt = async (page: Page, nth: number): Promise<Locator | null> => {
    const windows = page.locator('.wm-window:visible:not([data-win-id="welcome"])');
    const count = await windows.count();
    return count ? windows.nth(nth % count) : null;
  };
  const append = (path: string, token: string): string => `mkdir -p /mnt${DIR} && echo ${token} >> /mnt${path}`;
  const pathOf = (who: PersonState, n: number): string => {
    const own = [...who.files.keys()];
    return own.length && n % 3 ? own[n % own.length] : `${DIR}/${who.name}-${n}.txt`;
  };

  const act: Record<string, (who: PersonState, n: number, entry: ChaosEntry) => Promise<void>> = {
    async write(who, n) {
      const path = pathOf(who, n);
      const token = `${who.name}.${n}`;
      await run(who, append(path, token), n);
      who.files.set(path, [...(who.files.get(path) ?? []), token]);
    },
    async move(who, n) {
      const own = confirmedPaths(who);
      const from = own[n % own.length];
      const to = `${DIR}/${who.name}-moved-${n}.txt`;
      await run(who, `mv /mnt${from} /mnt${to}`, n);
      who.files.set(to, who.files.get(from) ?? []);
      who.files.delete(from);
      who.gone.add(from);
    },
    async remove(who, n) {
      const own = confirmedPaths(who);
      const path = own[n % own.length];
      await run(who, `rm /mnt${path}`, n);
      who.files.delete(path);
      who.gone.add(path);
    },
    // Typed faster than they run
    async burst(who, n) {
      const path = `${DIR}/${who.name}-burst-${n}.txt`;
      const tokens = [0, 1, 2, 3].map(i => `${who.name}.${n}.${i}`);
      for (const token of tokens) await type(who, append(path, token));
      await run(who, 'true', n);
      who.files.set(path, tokens);
    },
    async interrupt(who, n) {
      await type(who, 'sleep 30');
      await who.page.waitForTimeout(400);
      await who.page.keyboard.press('Control+c');
      await run(who, 'true', n);
    },
    // Launch a real interactive foreground job (bc), evaluate an expression, and quit cleanly under chaos
    async bcJob(who, n) {
      const win = await type(who, 'bc');
      const quickbar = win.locator('.shell-quickbar', { hasText: 'is running' });
      const pill = win.locator('.wm-sync-pill');
      if (await quickbar.waitFor({ state: 'visible', timeout: 25_000 }).then(() => true, () => false)) {
        await pill.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
        await win.locator('.xterm:visible').last().click();
        await who.page.keyboard.type(`${n}+100`);
        await who.page.keyboard.press('Enter');
        await expect(win.locator('.xterm:visible').last()).toContainText(String(n + 100), { timeout: 20_000 }).catch(() => {});
        await pill.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
        await win.locator('.xterm:visible').last().click();
        await who.page.keyboard.type('quit');
        await who.page.keyboard.press('Enter');
        const exited = await quickbar.waitFor({ state: 'hidden', timeout: 15_000 }).then(() => true, () => false);
        if (!exited) {
          const stopBtn = quickbar.getByRole('button', { name: 'Stop' });
          if (await stopBtn.isVisible().catch(() => false)) await stopBtn.click().catch(() => {});
          else await who.page.keyboard.press('Control+c');
          await quickbar.waitFor({ state: 'hidden', timeout: 20_000 }).catch(() => {});
        }
      }
      await run(who, 'true', n);
    },
    async open(who, _n, { app = 0 }) {
      await calm(who.page);
      const windows = (): Promise<(string | undefined)[]> =>
        who.page.locator('.wm-window[data-win-id]:not([data-win-id="welcome"])').evaluateAll(list => list.map(el => (el as HTMLElement).dataset.winId));
      const before = await windows();
      await launch(who.page, APPS[app]);
      // Files & Life are single shared windows; a terminal is a new one, which then takes the stage
      if (app === 0) await expect(who.page.locator('.wm-window[data-win-kind="file-explorer"]'), 'Files is open').toBeVisible({ timeout: 30_000 });
      else if (app === 2) {
        const life = who.page.locator('.wm-window.shared[data-app-name="life"]').first();
        if (await life.waitFor({ state: 'visible', timeout: 25_000 }).then(() => true, () => false)) {
          const canvas = life.locator('canvas').first();
          const box = await canvas.boundingBox().catch(() => null);
          if (box && box.width > 20 && box.height > 20) {
            await who.page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.4);
          }
        }
      } else {
        await expect.poll(async () => (await windows()).some(id => !before.includes(id)), { timeout: 60_000, message: 'the new terminal is there' }).toBe(true);
      }
    },
    async close(who, _n, { nth = 0 }) {
      await calm(who.page);
      const chosen = await windowAt(who.page, nth);
      const id = await chosen?.getAttribute('data-win-id');
      // Someone else's window closes for an administrator (ada) only; bob's own close for bob
      const own = !id || who.name === 'ada' || id === who.terminal || await chosen!.evaluate(el => !el.matches('.shared'));
      if (!id || (!own && await chosen!.locator('[data-action="close"]').first().isDisabled())) return;
      const win = who.page.locator(`.wm-window[data-win-id="${id}"]`);
      await win.locator('.wm-titlebar [data-action="close"]').first().click();
      await expect(win, 'a closed window goes').toHaveCount(0);
    },
    async minimise(who, _n, { nth = 0 }) {
      await calm(who.page);
      const button = (await windowAt(who.page, nth))?.locator('.wm-titlebar [data-action="minimize"]').first();
      if (button && await button.isVisible()) await button.click();
    },
    async drag(who, _n, { nth = 0, dx = 0, dy = 0 }) {
      await calm(who.page);
      const box = await (await windowAt(who.page, nth))?.locator('.wm-titlebar').first().boundingBox();
      if (!box) return;
      const x = box.x + box.width / 3;
      const y = box.y + box.height / 2;
      const { width, height } = who.page.viewportSize()!;
      await who.page.mouse.move(x, y);
      await who.page.mouse.down();
      await who.page.mouse.move(Math.min(width - 2, Math.max(1, x + dx)), Math.min(height - 2, Math.max(1, y + dy)), { steps: 5 });
      await who.page.mouse.up();
    },
    async palette(who, _n, { text = '' }) {
      await calm(who.page);
      await who.page.keyboard.press('Control+KeyK');
      await expect(who.page.locator('#cmd-palette')).toBeVisible();
      await who.page.keyboard.type(text);
    },
    async theme(who, _n, { theme = 'Dark' }) {
      await calm(who.page);
      await who.page.locator('#sb-settings').click();
      await who.page.locator('#tab-customize').click();
      await who.page.getByRole('radio', { name: theme }).check();
    },
    async resize(who, _n, { size = 0 }) {
      await who.page.setViewportSize(VIEWPORTS[size]);
      // The windows are laid out again in the frame after the resize; one that no longer fits is hidden then
      await who.page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    },
    async offline(who) {
      await who.page.context().setOffline(true);
      who.online = false;
    },
    async online(who) {
      await who.page.context().setOffline(false);
      who.online = true;
    },
    async reload(who) {
      await who.page.reload();
      await ready(who.page);
    },
    // The tab goes while a write runs; the same browser opens the page again
    async killTab(who, n) {
      const token = `${who.name}.${n}`;
      const path = pathOf(who, 0);
      await type(who, append(path, token));
      who.maybe.add(token);
      who.gone.delete(path);
      if (!who.files.has(path)) who.files.set(path, []);
      await who.page.waitForTimeout(rng.int(0, 600));
      const context = who.page.context();
      const next = await context.newPage();
      watch(who.name, next);
      await who.page.close();
      who.page = next;
      await next.setViewportSize(VIEWPORTS[0]);
      await next.goto(who.url);
      await ready(next);
    },
    async restartHost() {
      await host.restart();
    },
  };

  const fileOn = (page: Page, path: string): Promise<string | null> =>
    page.evaluate(at => (window as unknown as ChaosFixtureWindow).fixtureFile(at).then(file => file?.text ?? null, () => null), path);
  const heal = async (): Promise<void> => {
    for (const who of Object.values(people)) {
      if (!who.online) await act.online(who, 0, { do: 'online', n: 0 });
      await who.page.setViewportSize(VIEWPORTS[0]);
      await calm(who.page);
    }
    for (const who of Object.values(people)) {
      const { page, name } = who;
      for (const owner of Object.values(people)) {
        for (const [path, tokens] of owner.files) {
          const held = async (): Promise<{ sure: string[]; twice: string[]; strange: string[] }> => {
            const lines = ((await fileOn(page, path)) ?? '').split('\n').filter(Boolean);
            const sure = lines.filter(line => !owner.maybe.has(line));
            return { sure, twice: lines.filter((line, i) => lines.indexOf(line) !== i), strange: sure.filter(line => !tokens.includes(line)) };
          };
          await expect.poll(held, { timeout: 90_000, message: `${name} holds what ${owner.name} wrote to ${path}` }).toEqual({ sure: tokens, twice: [], strange: [] });
        }
        for (const path of owner.gone) {
          await expect.poll(() => fileOn(page, path), { timeout: 30_000, message: `${path} is gone for ${name}` }).toBeNull();
        }
      }
      await settle(page);
      await expect.poll(() => page.evaluate(() => {
        const windows = [...document.querySelectorAll('.wm-window[data-win-id]')] as HTMLElement[];
        // Several terminals share a button, which counts them
        const several = document.querySelector('#window-tabs [data-stack="terminal"] .wtab-count');
        const terminals = windows.filter(el => el.dataset.winKind === 'terminal');
        if (several && Number(several.textContent) !== terminals.length) return [`${several.textContent} of ${terminals.length} terminals`];
        return windows.filter(el => !several || !terminals.includes(el)).map(el => el.dataset.winId ?? '')
          .filter(id => !document.querySelector(`#window-tabs [data-tab-win-id="${CSS.escape(id)}"]`));
      }), { timeout: 10_000, message: `${name}: every window has its taskbar button` }).toEqual([]);
      await expect.poll(() => layoutProblems(page), { timeout: 10_000, message: `${name}: no control cut off or covered` }).toEqual([]);
      assert.equal(await page.locator('#sb-stopped').isVisible(), false, `${name}: the page did not stop`);
      assert.equal(await page.locator('#sb-refused').isVisible(), false, `${name}: no change was refused`);
    }
    for (const owner of Object.values(people)) {
      for (const path of owner.files.keys()) {
        await expect.poll(async () => await fileOn(people.ada.page, path) === await fileOn(people.bob.page, path), { timeout: 60_000, message: `both devices hold the same ${path}` }).toBe(true);
      }
    }
  };

  const next = (n: number): ChaosEntry => {
    if (n % HEAL_EVERY === 0) return { do: 'heal', n };
    const name = rng.pick<PersonName>(['ada', 'bob']);
    const who = people[name];
    const action = rng.weighted(Object.keys(ACTIONS).filter(key => ACTIONS[key].when?.(who) ?? true), key => ACTIONS[key].weight);
    return { do: action, who: name, n, ...ACTIONS[action].args?.(rng) };
  };
  try {
    // Both have used a terminal once: a device that never loaded the shell cannot run it without a network
    for (const who of Object.values(people)) await run(who, 'true', `warm-${who.name}`);
    for (let i = 0; i < (given?.length ?? steps); i++) {
      const entry = given ? given[i] : next(i + 1);
      const started = performance.now();
      played.push(entry);
      if (entry.do === 'heal') await heal();
      else if (entry.who && (ACTIONS[entry.do].when?.(people[entry.who]) ?? true)) {
        await act[entry.do](people[entry.who], Number(entry.n), entry);
      }
      times.push([entry.do, Math.round(performance.now() - started)]);
      console.log('DESKTOP_CHAOS', times.at(-1)![1], 'ms', JSON.stringify(entry));
      assert.deepEqual(errors, [], 'nothing threw');
    }
    await heal();
    assert.deepEqual(errors, [], 'nothing threw');
  } catch (error) {
    console.log(`DESKTOP_CHAOS failed. Again: DESKTOP_CHAOS_SEED=${seed}, or a part of DESKTOP_CHAOS_ENTRIES='${JSON.stringify(played)}'`);
    throw error;
  } finally {
    const kinds = [...new Set(times.map(([kind]) => kind))].map(kind => {
      const all = times.filter(t => t[0] === kind).map(t => t[1]).sort((a, b) => a - b);
      const p95 = all[Math.min(all.length - 1, Math.floor(all.length * 0.95))];
      return `${kind} ${all.length}× p50 ${all[all.length >> 1]} ms, p95 ${p95} ms, max ${all.at(-1)} ms`;
    });
    console.log(`DESKTOP_CHAOS times\n  ${kinds.join('\n  ')}`);
  }
}
