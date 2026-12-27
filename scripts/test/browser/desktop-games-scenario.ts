// The games that run live are processes of the OS: the desktop lists them, a signal from a terminal ends
// them, a reload goes on with them and a closed window leaves nothing running. And they are played: Freedoom at its 35 steps a
// second. What was measured is printed as `MEASURED <what> <json>` lines, with the machine's load beside it.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';
import { join } from 'node:path';
import { expect, type Browser, type Locator, type Page } from '@playwright/test';
import { runInTerminal, screenTail } from './desktop-terminal.ts';
import { showWindow } from './desktop-windows.ts';

interface Probe {
  /** Every picture put on a game's canvas, by the clock both browsers share; `changed`: it is not the last one. */
  paints: [at: number, changed: boolean][];
  ticks: [at: number, tick: number][];
  /** The player's angles (Freedoom) or the cells alive (Life), whenever a shown picture has others. */
  states: [at: number, state: string][];
  /** Keys and clicks, by the time the browser gives them. */
  inputs: number[];
  /** Whether requestAnimationFrame was late, and how much. */
  frames: number[];
}
type ProbeWindow = Window & { gameProbe?: Probe; gameProbed?: string };

const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const quantile = (values: readonly number[], at: number): number | null => {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted.length === 0 ? null : Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * at))] ?? 0) * 10) / 10;
};
const spread = (values: readonly number[]) => ({ n: values.length, median: quantile(values, .5), p95: quantile(values, .95), max: quantile(values, 1) });
const gaps = (at: readonly number[]) => at.slice(1).map((t, i) => t - (at[i] ?? t));
const load = () => `${loadavg()[0]?.toFixed(1)} of ${cpus().length} cores`;
const said = (what: string, values: Record<string, unknown>) => console.log(`MEASURED ${what} ${JSON.stringify({ ...values, load: load() })}`);

/** From now on notes what `app` shows on a page, and when. */
async function probe(page: Page, app: string): Promise<void> {
  await page.evaluate(name => {
    const w = window as ProbeWindow;
    w.gameProbed = name;
    const seen: Probe = w.gameProbe ??= { paints: [], ticks: [], states: [], inputs: [], frames: [] };
    const watches = seen.frames.length > 0;
    for (const list of Object.values(seen)) list.length = 0;
    if (watches) return;
    const now = () => performance.timeOrigin + performance.now();
    const put = CanvasRenderingContext2D.prototype.putImageData as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
    let before = 0;
    CanvasRenderingContext2D.prototype.putImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
      put.apply(this, args);
      if (!this.canvas.matches('.sim-live')) return;
      const { data } = args[0] as ImageData, words = new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2);
      let sum = 0;
      for (let i = 0; i < words.length; i += 7) sum = (Math.imul(sum, 31) + (words[i] ?? 0)) | 0;
      seen.paints.push([now(), sum !== before]);
      before = sum;
    } as typeof CanvasRenderingContext2D.prototype.putImageData;
    let state = '';
    new MutationObserver(list => {
      for (const { target, attributeName } of list) {
        const view = target as HTMLElement;
        if (!view.matches(`.wm-window[data-app-name="${w.gameProbed}"] .sim-view`)) continue;
        if (attributeName === 'data-tick') seen.ticks.push([now(), Number(view.dataset.tick)]);
        if (attributeName === 'data-players') {
          const next = (JSON.parse(view.dataset.players ?? '[]') as { angle?: number; alive?: unknown }[]).map(p => p.angle ?? p.alive).join();
          if (next !== state) seen.states.push([now(), state = next]);
        }
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-tick', 'data-players'] });
    for (const type of ['keydown', 'pointerdown']) {
      window.addEventListener(type, e => { if (!(e as KeyboardEvent).repeat) seen.inputs.push(performance.timeOrigin + e.timeStamp); }, true);
    }
    const frame = () => { seen.frames.push(now()); requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  }, app);
}
const probed = (page: Page): Promise<Probe> => page.evaluate(() => (window as ProbeWindow).gameProbe as Probe);
/** What a probe noted from `from` to `to`. */
const within = ({ paints, ticks, states, inputs, frames }: Probe, from: number, to: number): Probe => {
  const inside = (at: number) => at >= from && at < to;
  return { paints: paints.filter(p => inside(p[0])), ticks: ticks.filter(t => inside(t[0])), states: states.filter(s => inside(s[0])), inputs: inputs.filter(inside), frames: frames.filter(inside) };
};

// ─────────────────────────────── the browser's processes, as the kernel counts them
interface Process { readonly pid: number; readonly type: string; readonly threads: ReadonlyMap<string, { readonly name: string; readonly ms: number }>; readonly mb: number }
async function processes(browser: Browser): Promise<Process[]> {
  if (process.platform !== 'linux') return [];
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    return processInfo.flatMap(({ id, type }) => {
      try {
        const threads = new Map(readdirSync(`/proc/${id}/task`).flatMap(tid => {
          try {
            // The name is in parentheses; user and system time are the 14th and 15th field, in 1/100 s
            const stat = readFileSync(`/proc/${id}/task/${tid}/stat`, 'utf8'), fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            return [[tid, { name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')), ms: (Number(fields[11]) + Number(fields[12])) * 10 }] as const];
          } catch { return []; }
        }));
        const pss = /^Pss:\s+(\d+)/mu.exec(readFileSync(`/proc/${id}/smaps_rollup`, 'utf8'))?.[1];
        return [{ pid: id, type, threads, mb: Math.round(Number(pss) / 1024) }];
      } catch { return []; }
    });
  } finally { await cdp.detach(); }
}
/** The share of a core that each busy thread took between two counts, the busiest first. */
function shares(before: readonly Process[], after: readonly Process[], ms: number) {
  return after.map(p => {
    const was = before.find(q => q.pid === p.pid)?.threads;
    const busy = [...p.threads].map(([tid, t]) => ({ name: Number(tid) === p.pid ? 'main' : t.name, tid, percent: Math.round((t.ms - (was?.get(tid)?.ms ?? 0)) / ms * 1000) / 10 }));
    return {
      type: p.type, pid: p.pid, mb: p.mb, workers: [...p.threads.values()].filter(t => /Worker/u.test(t.name)).length,
      percent: Math.round(busy.reduce((sum, t) => sum + t.percent, 0) * 10) / 10,
      threads: busy.filter(t => t.percent >= 1).sort((x, y) => y.percent - x.percent).slice(0, 8).map(t => `${t.name}:${t.tid} ${t.percent}`),
    };
  }).filter(p => p.percent >= 1 || p.type === 'renderer');
}
/** What the browser's threads do while `run` goes on. */
async function watched<T>(browser: Browser, run: () => Promise<T>): Promise<{ value: T; cpu: ReturnType<typeof shares> }> {
  const before = await processes(browser), start = Date.now();
  const value = await run();
  const ms = Date.now() - start;
  return { value, cpu: shares(before, await processes(browser), ms) };
}

export interface GamesScenario {
  readonly browser: Browser;
  readonly ada: Page;
  /** A second person, who may write. */
  readonly openBob: () => Promise<Page>;
  readonly launch: (page: Page, selector: string) => Promise<void>;
  readonly mark: (name: string) => void;
  /** Where screenshots go. */
  readonly shots: string | null;
  /** The games are processes of the OS (they weren't always). */
  readonly areProcesses?: boolean;
  readonly seconds?: number;
  readonly game: 'freedoom' | 'life';
}

const viewAt = (app: string) => `.wm-window[data-app-name="${app}"] .sim-view`;
const viewOf = (page: Page, app: string): Locator => page.locator(viewAt(app)).first();
const data = (page: Page, app: string): Promise<Record<string, string | undefined>> => viewOf(page, app).evaluate(v => ({ ...(v as HTMLElement).dataset }));
const ticksPast = (page: Page, app: string, tick: number, timeout = 60_000) =>
  page.waitForFunction(([at, t]) => Number((document.querySelector(at as string) as HTMLElement | null)?.dataset.tick) > (t as number), [viewAt(app), tick], { timeout });

/** How a game goes for `seconds`, as `page` shows it: steps and pictures in a second, and the longest waits. */
async function pace(page: Page, app: string, seconds: number, meanwhile: () => Promise<unknown> = () => sleep(seconds * 1000)) {
  const from = Date.now();
  await Promise.all([meanwhile(), sleep(seconds * 1000)]);
  const to = Date.now(), { paints, ticks, frames } = within(await probed(page), from, to), [first, last] = [ticks[0], ticks.at(-1)];
  return {
    stepsPerSecond: first && last && last[0] > first[0] ? Math.round((last[1] - first[1]) / (last[0] - first[0]) * 1e5) / 100 : 0,
    picturesPerSecond: Math.round(paints.length / (to - from) * 1e5) / 100,
    differentPerSecond: Math.round(paints.filter(p => p[1]).length / (to - from) * 1e5) / 100,
    betweenPictures: spread(gaps(paints.map(p => p[0]))), betweenScreenFrames: spread(gaps(frames)),
    rollback: (await data(page, app)).rollback ?? null, sealed: Number((await data(page, app)).sealed), tick: Number((await data(page, app)).tick),
  };
}

/** From each key press of `who` until a picture shows what it did: there, and on `others`' screens. */
async function delays(who: Page, others: readonly Page[], times: number, act: (n: number) => Promise<void>) {
  const from = Date.now();
  for (let n = 0; n < times; n++) {
    await act(n);
    await sleep(500 + Math.random() * 100);
  }
  const { inputs } = within(await probed(who), from, Date.now());
  const until = async (page: Page) => {
    const { states } = await probed(page);
    return spread(inputs.flatMap(at => { const next = states.find(s => s[0] > at); return next && next[0] - at < 2000 ? [next[0] - at] : []; }));
  };
  return { pressed: inputs.length, own: await until(who), others: await Promise.all(others.map(until)) };
}
const turn = (page: Page) => async (n: number) => {
  const key = n % 2 ? 'ArrowRight' : 'ArrowLeft';
  await page.keyboard.down(key);
  await sleep(80);
  await page.keyboard.up(key);
};
/** Walks and turns until `ms` are over, as somebody who plays. */
async function wander(page: Page, ms: number): Promise<void> {
  const end = Date.now() + ms, keys = ['KeyW', 'ArrowLeft', 'KeyW', 'KeyF', 'ArrowRight', 'KeyS', 'KeyD', 'Space'];
  for (let n = 0; Date.now() < end; n++) {
    const key = keys[n % keys.length] ?? 'KeyW';
    await page.keyboard.down(key);
    await sleep(Math.min(700, Math.max(0, end - Date.now())));
    await page.keyboard.up(key);
  }
}

const terminal = (page: Page) => page.locator('.wm-window[data-win-kind="terminal"]').first();
/** Runs `command` in the page's shared terminal and gives what it wrote. */
async function run(page: Page, command: string): Promise<string> {
  const done = `done-${Math.random().toString(36).slice(2, 8)}`, half = done.length >> 1;
  // The mark isn't in the line that is typed
  await runInTerminal(page, terminal(page), `${command}; echo ${done.slice(0, half)}''${done.slice(half)}`, done, { timeout: 90_000 });
  const text = await terminal(page).locator('.cterm-screen').first().textContent() ?? '';
  return text.slice(text.lastIndexOf(command) + command.length);
}

export async function checkGames({ browser, ada, openBob, launch, mark, shots, game, areProcesses = true, seconds = 60 }: GamesScenario): Promise<void> {
  const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
  const control = (page: Page, app: string, name: string) => viewOf(page, app).locator(`[data-sim="${name}"]`).first();
  const canvas = (page: Page, app: string) => viewOf(page, app).locator('canvas.sim-live');
  const open = async (app: string) => {
    await probe(ada, app);
    const at = Date.now();
    await ada.locator(`#open-${app}`).evaluate(el => { (el as HTMLElement).click(); });
    await expect(canvas(ada, app)).toBeVisible({ timeout: 120_000 });
    const { paints } = await probed(ada);
    return { from: at, shown: Math.round((paints.find(p => p[0] >= at)?.[0] ?? NaN) - at) };
  };
  const close = (page: Page, app: string) => page.locator(`.wm-window[data-app-name="${app}"] [data-action="close"]`).first().evaluate(b => { (b as HTMLElement).click(); });

  mark('the desktop alone');
  await sleep(5000);
  said('idle desktop', { cpu: (await watched(browser, () => sleep(10_000))).cpu });

  if (game === 'freedoom') {
    mark('Freedoom opens');
    const app = 'freedoom', first = await open(app);
    await expect(control(ada, app, 'play')).toBeVisible({ timeout: 90_000 });
    const pressed = Date.now();
    await control(ada, app, 'play').click();
    await ticksPast(ada, app, 1, 120_000);
    const playing = (await probed(ada)).ticks.find(t => t[0] >= pressed && t[1] > 0);
    said('Freedoom starts', { clickToPictureMs: first.shown, playToFirstStepMs: Math.round((playing?.[0] ?? NaN) - pressed) });
    await expect(canvas(ada, app)).toHaveAttribute('data-input', 'on', { timeout: 30_000 });
    await canvas(ada, app).click();
    await sleep(3000);

    mark('Freedoom alone');
    const alone = await watched(browser, () => pace(ada, app, seconds, () => wander(ada, seconds * 1000)));
    await shot(ada, 'freedoom');
    said('Freedoom, one player', { ...alone.value, cpu: alone.cpu });
    said('Freedoom, key to picture', await delays(ada, [], 40, turn(ada)));
    assert.ok(alone.value.stepsPerSecond > 34 && alone.value.stepsPerSecond < 36, `Freedoom runs at ${alone.value.stepsPerSecond} steps a second, not 35`);

    mark('a second window');
    const bob = await openBob();
    await probe(bob, app);
    const id = await ada.locator(`.wm-window[data-app-name="${app}"]`).first().getAttribute('data-win-id');
    await showWindow(bob, id, 'Freedoom');
    await expect(control(bob, app, 'play')).toBeVisible({ timeout: 60_000 });
    const joins = Date.now();
    await control(bob, app, 'play').click();
    await expect.poll(async () => Number((await data(bob, app)).seat), { timeout: 60_000 }).toBeGreaterThanOrEqual(0);
    await ticksPast(bob, app, 0);
    said('Freedoom, joining', { playToFirstStepMs: Math.round(((await probed(bob)).ticks.find(t => t[0] >= joins)?.[0] ?? NaN) - joins) });
    await canvas(ada, app).click();
    await sleep(2000);
    const both = await watched(browser, () => Promise.all([pace(ada, app, seconds, () => wander(ada, seconds * 1000)), pace(bob, app, seconds, () => wander(bob, seconds * 1000))]));
    said('Freedoom, two players', { ada: both.value[0], bob: both.value[1], cpu: both.cpu });
    said('Freedoom, key to both pictures', await delays(ada, [bob], 40, turn(ada)));
    await shot(bob, 'freedoom-second-player');
    for (const result of both.value) assert.ok(result.stepsPerSecond > 34 && result.stepsPerSecond < 36, `with two players Freedoom runs at ${result.stepsPerSecond} steps a second, not 35`);
    await control(bob, app, 'stop').evaluate(b => { (b as HTMLElement).click(); });
    await expect.poll(async () => (await data(bob, app)).seat, { timeout: 30_000 }).toBe('-1');
    await sleep(1500);
    said('Freedoom, key to a watcher', await delays(ada, [bob], 30, turn(ada)));

    mark('a reload goes on with it');
    const before = Number((await data(ada, app)).tick), reloaded = Date.now();
    await ada.reload();
    await expect(viewOf(ada, app)).toBeVisible({ timeout: 90_000 });
    await probe(ada, app);
    await showWindow(ada, id, 'Freedoom');
    await expect(control(ada, app, 'play')).toBeVisible({ timeout: 60_000 });
    const shownAgain = Date.now() - reloaded, resumed = Date.now();
    await control(ada, app, 'play').click();
    await ticksPast(ada, app, 1);
    const after = (await probed(ada)).ticks[0];
    said('Freedoom, reload', { tickBefore: before, tickAfter: after?.[1], reloadToPictureMs: shownAgain, playToFirstStepMs: Math.round((after?.[0] ?? NaN) - resumed) });
    assert.ok((after?.[1] ?? 0) > 0 && before - (after?.[1] ?? 0) < 1200, `the game goes on from the log: at ${after?.[1]} after ${before}`);

    if (areProcesses) {
      mark('ps and kill');
      await launch(ada, '#open-local-shell');
      await terminal(ada).locator('.xterm').first().waitFor({ timeout: 90_000 });
      const listed = await run(ada, 'ps -e'), pid = new RegExp(`^\\s*(\\S+)\\s.*\\b${app}\\b`, 'mu').exec(listed)?.[1];
      assert.ok(pid, `ps lists the game: ${screenTail(listed, 20)}`);
      await run(ada, `kill ${pid}`);
      await expect.poll(async () => viewOf(ada, app).locator('.sim-overlay-sub').textContent(), { timeout: 60_000, message: 'the window says that the game has ended' }).toMatch(/ended/u);
      assert.doesNotMatch(await run(ada, 'ps -e'), new RegExp(`\\b${app}\\b`, 'u'), 'ps lists it no more');
      await close(ada, 'freedoom');
    } else await close(ada, app);
    for (const page of [ada, bob]) await page.locator(`.wm-window[data-app-name="${app}"]`).waitFor({ state: 'detached', timeout: 60_000 });
    await sleep(5000);
    said('after Freedoom', { cpu: (await watched(browser, () => sleep(10_000))).cpu });
    return;
  }

  const bob = await openBob();
  mark('Life');
  await probe(bob, 'life');
  const life = await open('life');
  await ticksPast(ada, 'life', 1);
  said('Life starts', { clickToPictureMs: life.shown, clickToFirstStepMs: Math.round(((await probed(ada)).ticks.find(t => t[0] >= life.from && t[1] > 0)?.[0] ?? NaN) - life.from) });
  const lifeId = await ada.locator('.wm-window[data-app-name="life"]').first().getAttribute('data-win-id');
  await showWindow(bob, lifeId, 'Game of Life');
  await expect(canvas(bob, 'life')).toBeVisible({ timeout: 60_000 });
  await viewOf(ada, 'life').locator('[data-tool="soup"]').click();
  await canvas(ada, 'life').click();
  await ticksPast(bob, 'life', 1);
  const board = await watched(browser, () => Promise.all([pace(ada, 'life', seconds / 3), pace(bob, 'life', seconds / 3)]));
  await shot(ada, 'life');
  said('Life, two windows', { ada: board.value[0], bob: board.value[1], cpu: board.cpu });
  await control(ada, 'life', 'pause').click();
  for (const page of [ada, bob]) await expect.poll(async () => (await data(page, 'life')).paused, { timeout: 20_000 }).toBe('true');
  await viewOf(ada, 'life').locator('[data-tool="draw"]').click();
  const box = await canvas(ada, 'life').boundingBox();
  assert.ok(box);
  said('Life, click to both pictures', await delays(ada, [bob], 20, async n => { await ada.mouse.click(box.x + box.width * (0.05 + 0.04 * n), box.y + box.height * 0.04); }));
  const generation = async (page: Page) => (JSON.parse((await data(page, 'life')).players ?? '[{}]') as { generation?: number; alive?: number }[])[0];
  await sleep(1500);
  const board0 = await generation(ada);
  await ada.reload();
  await expect(canvas(ada, 'life')).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => generation(ada), { timeout: 60_000, message: 'a paused board is as it was after a reload' }).toEqual(board0);
  await close(ada, 'life');
  for (const page of [ada, bob]) await page.locator('.wm-window[data-app-name="life"]').waitFor({ state: 'detached', timeout: 60_000 });
  await sleep(5000);
  said('after Life', { cpu: (await watched(browser, () => sleep(10_000))).cpu });
}
