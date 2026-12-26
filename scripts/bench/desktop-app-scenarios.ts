import type { Page } from '@playwright/test';

export interface AppScenarioContext {
  page: Page;
  url: string;
  navigate: (targetUrl?: string) => Promise<unknown>;
  mark: (name: string) => Promise<number>;
  time: (fn: () => Promise<void>) => Promise<number>;
  id?: string;
}

// Browser workflows for desktop-interactions.ts. A completed launch is distinct
// from a visible, unlocked app. Use a disposable local workspace for shared apps.
function route(url: string, path: string): string {
  const target = new URL(url);
  target.hash = '/' + path;
  return target.href;
}

async function replay({ page, url, navigate, mark, time }: AppScenarioContext) {
  await navigate(route(url, 'fifteen=9.13.11'));
  const readyMs = await mark('desktop.app-ready');
  const board = page.locator('.wm-window.local:has(.local-history)').first();
  const history = board.locator('.local-history input[type=range][max="3"]:enabled');
  await history.waitFor();
  const playableMs = await page.evaluate(() => performance.now());
  const fork = board.locator('[data-action=fork]:enabled').filter({ hasText: 'Fork step 3' });
  const rewindMs = await time(async () => {
    await history.press('ArrowLeft');
    await fork.waitFor();
  });
  const forkMs = await time(async () => {
    await fork.click();
    // The fork opens as a second private window with its own history (its Save shows only when needed)
    await page.locator('.wm-window.local .local-history').nth(1).waitFor({ state: 'attached' });
  });
  return { readyMs, playableMs, rewindMs, forkMs };
}

async function app({ page, url, navigate, id }: AppScenarioContext) {
  if (!id || !/^[\w.-]+$/.test(id)) throw Error('Expected an app id');
  await navigate(route(url, 'app/' + id));
  const win = page.locator('.wm-window[data-app-name="' + id + '"]:visible').first();
  await win.waitFor();
  const windowMs = await page.evaluate(() => performance.now());
  // A generic window can be a summary. Only report an app-ready mark for this app.
  const readyMs = await page.evaluate(
    (appId: string) =>
      performance.getEntriesByName('desktop.app-ready').find((e) => (e as PerformanceMark).detail?.id === appId)?.startTime ?? null,
    id,
  );
  return { windowMs, readyMs };
}

async function game({ page, url, navigate, time }: AppScenarioContext) {
  await navigate(route(url, 'app/freedoom'));
  const view = page.locator('.wm-window:visible .sim-view').first();
  const canvas = view.locator('canvas.sim-live');
  await canvas.waitFor();
  const sceneMs = await page.evaluate(() => performance.now());
  // Opening the window already made this player one (the log picks a free place); the match then waits
  // behind the overlay's Play. Its label changes with the state, so find it by its data attribute, and
  // only once it is enabled: it is disabled while the automatic join is still under way
  const play = view.locator('[data-sim="play"]:enabled');
  await play.waitFor();
  const active = view.locator('canvas.sim-live[data-input=on]');
  try {
    const joinMs = await time(async () => {
      await play.click();
      await active.waitFor();
    });
    const autoFocus = await active.evaluate((el) => el === document.activeElement);
    const firstTickMs = await time(async () => {
      const initial = await view.getAttribute('data-tick');
      await page.waitForFunction((init: string | null) => {
        const g = document.querySelector('.sim-live[data-input=on]')?.closest('.sim-view') as HTMLElement | null;
        return Number(g?.dataset.tick) > Number(init);
      }, initial);
    });
    await active.click();
    const samples: number[] = [];
    for (let i = 0; i < 3; i++) {
      // Measure the local player's angle, not an arbitrary frame or another player's motion.
      await active.evaluate((canvasEl) => {
        const win = window as typeof window & { turnResult?: Promise<number> };
        const g = canvasEl.closest('.sim-view') as HTMLElement;
        // Desktop shortcuts consume game keys during window capture.
        // Observe the same dispatch, and require this exact focused canvas.
        window.addEventListener(
          'keydown',
          (event) => {
            if (event.target !== canvasEl || event.code !== 'ArrowRight') return;
            const seat = g.dataset.seat ?? '';
            const angle = (): unknown => (JSON.parse(g.dataset.players ?? '{}') as Record<string, { angle?: unknown }>)[seat]?.angle;
            const start = performance.now();
            const before = angle();
            win.turnResult = new Promise<number>((resolve, reject) => {
              const watch = new MutationObserver(() => {
                if (angle() === before) return;
                clearTimeout(timer);
                watch.disconnect();
                requestAnimationFrame(() => resolve(performance.now() - start));
              });
              const timer = setTimeout(() => {
                watch.disconnect();
                reject(Error('No visible turn in 10 s'));
              }, 10_000);
              watch.observe(g, { attributes: true, attributeFilter: ['data-tick'] });
            });
          },
          { once: true, capture: true },
        );
      });
      await page.keyboard.press('ArrowRight', { delay: 80 });
      samples.push(
        await page.evaluate(() => {
          const win = window as typeof window & { turnResult?: Promise<number> };
          if (!win.turnResult) throw Error('Game did not receive keydown');
          return win.turnResult;
        }),
      );
      await page.waitForTimeout(350);
      await page.evaluate(() => {
        delete (window as typeof window & { turnResult?: Promise<number> }).turnResult;
      });
    }
    return { sceneMs, joinMs, autoFocus, firstTickMs, turnMs: samples };
  } finally {
    // Stop playing sits behind the bar's ⋯ (More options), which toggles; it frees this player's place
    const more = view.getByRole('button', { name: 'More options', exact: true });
    if ((await more.getAttribute('aria-expanded')) === 'false') await more.click();
    const stop = view.locator('[data-sim="stop"]');
    if (await stop.isVisible()) {
      await stop.click();
      const handle = await view.elementHandle();
      if (handle) {
        await page.waitForFunction((el) => (el as HTMLElement).dataset.role === 'spectator', handle);
      }
    }
  }
}

export const appScenarios = { replay, app, game };
