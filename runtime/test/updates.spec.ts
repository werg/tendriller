import { test, expect, type Page, type WebSocketRoute } from '@playwright/test';
import { build } from '../../scripts/lib/esbuild.mjs';
import { MockServer } from './mock-server';

// Exercise the live update state machine in a real DOM without rebuilding shared release assets.
const compiled = await build({ stdin: {
  contents: "export * from './runtime/src/updates.ts';export {mountUtility} from './runtime/src/utility.ts';export {createTransportBinding} from './runtime/src/transport.ts';",
  resolveDir: new URL('../..', import.meta.url).pathname, loader: 'ts',
}, bundle: true,
  format: 'iife', globalName: 'UpdatePolicy', platform: 'browser', write: false });
let mock: MockServer;
test.beforeAll(async () => { mock = new MockServer(); await mock.start(); });
test.afterAll(async () => { await mock.stop(); });

async function setupUpdates(page: Page, html = '<button id="outside">Outside</button>', pinned = false, gated = false) {
  let stream!: WebSocketRoute, latest = 1;
  await page.clock.install();
  // A watch that reconnects (after time passes or the device was offline) hears the current release, as from the host
  await page.routeWebSocket('**/_tendril/publication-ready', route => {
    stream = route; route.send(JSON.stringify({ type: 'publication', version: 1, current: latest }));
  });
  await page.goto(mock.origin);
  await page.setContent(html);
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  await page.evaluate(({ origin, pinned, gated }) => {
    const w = window as any;
    w.reloads = 0; w.notices = []; w.prepares = 0;
    w.cfg = { base: origin + '/t/example/', version: 1, publication: {}, documentPath: 'index.html' };
    // Gated: saving the newer release on this device waits until the test calls `w.prepared()`
    const prepare = gated ? () => { w.prepares++; return new Promise<boolean | void>(resolve => { w.prepared = resolve; }); } : undefined;
    w.updates = w.UpdatePolicy.watchPublicationUpdates(w.cfg, { pinned, watch: true, reload: () => w.reloads++, ...(prepare ? { prepare } : {}) });
    w.updates.onUpdate((notice: unknown) => w.notices.push(notice));
  }, { origin: mock.origin, pinned, gated });
  await expect.poll(() => !!stream).toBe(true);
  return async (current: number, available = current !== 1 && current !== 0) => {
    latest = current;
    stream.send(JSON.stringify({ type: 'publication', version: 1, current }));
    await expect.poll(() => page.evaluate(() => (window as any).updates.updateAvailable)).toBe(available);
  };
}
const reloads = (page: Page) => page.evaluate(() => (window as any).reloads);

async function mountUtility(page: Page) {
  await page.evaluate(() => {
    const w = window as any, noop = () => () => {};
    w.disposeUtility = w.UpdatePolicy.mountUtility({
      transport: w.UpdatePolicy.createTransportBinding().api,
      identity: { base: w.cfg.base, version: 1, publication: null, managementUrl: w.cfg.base + '_tendril/manage' },
      publication: w.updates,
      installation: { status: () => ({ state: 'unavailable', platform: 'desktop' }), on: noop },
      sensors: { status: () => ({ active: [], pending: [] }), on: noop, stopAll: () => 0 },
    });
  });
}

test('live switches immediately when idle (focus and programmatic values never block, no card flashed)', async ({ page }) => {
  const notice = await setupUpdates(page, '<input id="search" value=""><textarea id="settings">saved</textarea><input id="slider" type="range" value="3">');
  expect(await page.evaluate(() => (window as any).updates.policy)).toBe('live');
  await mountUtility(page);
  await page.evaluate(() => {
    (document.querySelector('#settings') as HTMLTextAreaElement).value = 'loaded from app data';
    (document.querySelector('#slider') as HTMLInputElement).value = '9';
    (document.querySelector('#search') as HTMLInputElement).focus();
  });
  await notice(2);
  await expect.poll(() => reloads(page)).toBe(1);
  expect(await page.locator('tendril-utility').evaluate(host => (host.shadowRoot!.querySelector('[aria-label="Publication update"]') as HTMLElement).hidden)).toBe(true);
});

/** Opens Page options -> Agents & MCP -> Add agent, whose per-agent grant checkboxes are utility inputs. */
async function openAgentGrants(page: Page) {
  await page.route('**/t/example/_tendril/agents', route => route.request().method() === 'POST'
    ? route.fulfill({ json: { ok: true } })
    : route.fulfill({ json: { can_manage: true, dashboard: 'https://service.test/dashboard#agents', agents: [], account_agents: [
      { id: 'ag_' + 'a'.repeat(26), handle: 'builder', bio: '', granted: true },
      { id: 'ag_' + 'b'.repeat(26), handle: 'reviewer', bio: '', granted: false }] } }));
  await page.getByRole('button', { name: 'Page options', exact: true }).click();
  await page.getByRole('button', { name: /Agents & MCP/ }).click();
  await page.getByRole('tab', { name: 'Add agent', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: '@builder', exact: true })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: '@reviewer', exact: true })).not.toBeChecked();
}
const grantBoxes = (page: Page) => page.locator('tendril-utility').evaluate(host =>
  [...host.shadowRoot!.querySelectorAll('input[type=checkbox][aria-label^="@"]')].map(input => {
    const box = input as HTMLInputElement; return [box.getAttribute('aria-label'), box.checked, box.defaultChecked];
  }));

test('saved agent grants in the Agents & MCP modal do not block an idle publication switch', async ({ page }) => {
  const notice = await setupUpdates(page);
  await mountUtility(page); await openAgentGrants(page);
  // The saved grant is the checkbox's default, so it is never mistaken for an unsent edit.
  expect(await grantBoxes(page)).toEqual([['@builder', true, true], ['@reviewer', false, false]]);
  await notice(2);
  await expect.poll(() => reloads(page)).toBe(1);
});

test('a grant the owner just saved does not hold the update as an unsent draft', async ({ page }) => {
  const notice = await setupUpdates(page);
  await mountUtility(page); await openAgentGrants(page);
  // A real click is a trusted edit; once the host accepts it, the saved value becomes the default again.
  await page.getByRole('checkbox', { name: '@reviewer', exact: true }).check();
  await expect(page.getByText('@reviewer can now maintain, publish & chat on this page.', { exact: true })).toBeVisible();
  expect(await grantBoxes(page)).toEqual([['@builder', true, true], ['@reviewer', true, true]]);
  await notice(2);
  await expect.poll(() => reloads(page)).toBe(1);
});

// A deferred update surfaces a persistent, dismissible toast AND keeps Page options (dot + menu banner) in sync.
async function expectDeferredUpdateToast(page: Page, reason: string) {
  const card = page.locator('tendril-utility').locator('[aria-label="Publication update"]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('New version published');
  await expect(card).toContainText(reason);
  const options = page.getByRole('button', { name: 'Page options, new version available', exact: true });
  await expect(options).toBeVisible();
  return card;
}

test('live saves the newer release before switching, and the page keeps taking a draft and its save meanwhile', async ({ page }) => {
  // Idle: the switch waits for the release to be saved here, then reloads into it
  const notice = await setupUpdates(page, '<textarea id="composer"></textarea>', false, true);
  await notice(2);
  await expect.poll(() => page.evaluate(() => (window as any).prepares)).toBe(1);
  expect(await reloads(page)).toBe(0);
  // Typed right after the publish, while the release downloads: the composer is the same document
  await page.locator('#composer').pressSequentially('typed right after a publish');
  await page.evaluate(() => (window as any).prepared());
  // The draft defers the switch and stays as typed
  await expect.poll(() => page.evaluate(() => (window as any).notices.at(-1)?.phase)).toBe('deferred');
  expect(await reloads(page)).toBe(0);
  expect(await page.locator('#composer').inputValue()).toBe('typed right after a publish');
  // Saved (the app clears its composer): the switch goes ahead, saving the release once more
  await page.locator('#composer').fill('');
  await expect.poll(() => page.evaluate(() => (window as any).prepares)).toBe(2);
  expect(await reloads(page)).toBe(0);
  await page.evaluate(() => (window as any).prepared());
  await expect.poll(() => reloads(page)).toBe(1);
});

test('live stays on its release while the newer one cannot be saved (offline), and switches once it is back online', async ({ page }) => {
  const notice = await setupUpdates(page, '<textarea id="composer"></textarea>', false, true);
  await notice(2);
  await expect.poll(() => page.evaluate(() => (window as any).prepares)).toBe(1);
  // Not saved: no reload into a release this device could not open
  await page.evaluate(() => (window as any).prepared(false));
  await expect.poll(() => page.evaluate(() => (window as any).notices.at(-1)?.reasons)).toEqual(['Waiting to save the new version on this device']);
  expect(await reloads(page)).toBe(0);
  // The composer still takes a draft meanwhile
  await page.locator('#composer').fill('kept while offline');
  await page.locator('#composer').fill('');
  // Back online: saved this time, then the switch
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => page.evaluate(() => (window as any).prepares)).toBe(2);
  await page.evaluate(() => (window as any).prepared(true));
  await expect.poll(() => reloads(page)).toBe(1);
});

test('a save that does not answer within its bound is not a save: the page keeps its release and composer, and tries again', async ({ page }) => {
  const notice = await setupUpdates(page, '<textarea id="composer"></textarea>', false, true);
  const prepares = () => page.evaluate(() => (window as any).prepares);
  const reasons = () => page.evaluate(() => (window as any).notices.at(-1)?.reasons);
  await notice(2);
  await expect.poll(prepares).toBe(1);
  await page.evaluate(() => { const w = window as any; w.firstPrepared = w.prepared; });
  // The Service Worker is still saving (queued behind another tab's save, or stalled) after 20 s
  await page.clock.runFor(20_000);
  await expect.poll(reasons).toEqual(['Waiting to save the new version on this device']);
  expect(await reloads(page)).toBe(0);
  // Its late answer does not switch
  await page.evaluate(() => (window as any).firstPrepared(true));
  await page.clock.runFor(1_000);
  expect(await reloads(page)).toBe(0);
  expect(await prepares()).toBe(1);
  // 30 s on the page asks again; still not saved, so it stays
  await page.clock.runFor(30_000);
  await expect.poll(prepares).toBe(2);
  await page.evaluate(() => (window as any).prepared(false));
  await expect.poll(reasons).toEqual(['Waiting to save the new version on this device']);
  expect(await reloads(page)).toBe(0);
  // The composer takes a draft meanwhile; once it is cleared the switch asks again and goes ahead when saved
  await page.locator('#composer').fill('still taking a draft');
  await expect.poll(reasons).toEqual(['Unsaved text draft']);
  await page.locator('#composer').fill('');
  await expect.poll(prepares).toBe(3);
  expect(await reloads(page)).toBe(0);
  await page.evaluate(() => (window as any).prepared(true));
  await expect.poll(() => reloads(page)).toBe(1);
});

test('offline, a switch no Service Worker could save does not reload; back online it does', async ({ page }) => {
  const notice = await setupUpdates(page, '<textarea id="composer"></textarea>', false, true);
  // The device's connectivity as the page sees it (the publication watch stays as it is)
  await page.evaluate(() => { const w = window as any; w.online = true; Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => w.online }); });
  await notice(2);
  await expect.poll(() => page.evaluate(() => (window as any).prepares)).toBe(1);
  // The device goes offline while the switch runs, and nothing saved the release (no Service Worker)
  await page.evaluate(() => { (window as any).online = false; window.dispatchEvent(new Event('offline')); });
  await page.evaluate(() => (window as any).prepared());
  await expect.poll(() => page.evaluate(() => (window as any).notices.at(-1)?.reasons)).toEqual(['Waiting to save the new version on this device']);
  expect(await reloads(page)).toBe(0);
  await page.locator('#composer').fill('kept while offline');
  await page.locator('#composer').fill('');
  // Any attempt while still offline stays on the release
  await page.clock.runFor(30_000);
  if (await page.evaluate(() => (window as any).prepares) > 1) await page.evaluate(() => (window as any).prepared());
  await page.clock.runFor(1_000);
  expect(await reloads(page)).toBe(0);
  // Online again: the reload can reach the host
  const asked = await page.evaluate(() => (window as any).prepares);
  await page.evaluate(() => { (window as any).online = true; window.dispatchEvent(new Event('online')); });
  await expect.poll(() => page.evaluate(() => (window as any).prepares)).toBe(asked + 1);
  await page.evaluate(() => (window as any).prepared());
  await expect.poll(() => reloads(page)).toBe(1);
});

test('live shows a dismissible toast when a typed draft defers navigation, and auto-reloads once cleared', async ({ page }) => {
  const notice = await setupUpdates(page, '<textarea id="composer"></textarea>');
  await mountUtility(page);
  await page.locator('#composer').pressSequentially('unfinished draft');
  await notice(2);
  // Zero 300ms timer wait: deferred phase and toast are emitted immediately!
  expect(await reloads(page)).toBe(0);
  const card = await expectDeferredUpdateToast(page, 'Unsaved text draft');
  await card.getByRole('button', { name: 'Later', exact: true }).click();
  await expect(card).toBeHidden();

  // Clearing the draft lets live auto-update proceed.
  await page.locator('#composer').fill('');
  await expect.poll(() => reloads(page)).toBe(1);
});

test('standalone toggles, selects, search boxes, ephemeral inputs, hidden inputs, and xterm helper textareas never block live updates', async ({ page }) => {
  const notice = await setupUpdates(page, `
    <label><input id="toggle" type="checkbox"> Live toggle</label>
    <select id="picker"><option value="a" selected>A</option><option value="b">B</option></select>
    <input id="searchbox" type="search" placeholder="Filter…">
    <div data-tendril-ephemeral><input id="ephem" type="text" placeholder="Palette"></div>
    <div hidden><textarea id="hidden-draft"></textarea></div>
    <textarea class="xterm-helper-textarea" id="xterm"></textarea>
  `);
  await mountUtility(page);
  await page.locator('#toggle').check();
  await page.locator('#picker').selectOption('b');
  await page.locator('#searchbox').pressSequentially('find me');
  await page.locator('#ephem').pressSequentially('cmd');
  await page.evaluate(() => {
    const h = document.querySelector('#hidden-draft') as HTMLTextAreaElement;
    h.value = 'hidden text';
    h.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.locator('#xterm').focus();
  await page.keyboard.type('ls');
  await notice(2);
  await expect.poll(() => reloads(page)).toBe(1);
});

test('labeled unsaved text draft names the field in the deferred update toast', async ({ page }) => {
  const notice = await setupUpdates(page, '<label for="title-input">New page name</label><input id="title-input" type="text">');
  await mountUtility(page);
  await page.locator('#title-input').pressSequentially('My remix');
  await notice(2);
  expect(await reloads(page)).toBe(0);
  await expectDeferredUpdateToast(page, 'Unsaved draft in “New page name”');
});

test('a held update surfaces the explicit hold reason in the toast, allows Update now, and clears on rollback', async ({ page }) => {
  const notice = await setupUpdates(page, '<button>Outside</button>');
  await mountUtility(page);
  await page.evaluate(() => { (window as any).release = (window as any).updates.hold('Active voice call'); });
  await notice(2);
  await expectDeferredUpdateToast(page, 'Active voice call');

  // Rollback withdraws the notice cleanly.
  await notice(1);
  await expect(page.locator('tendril-utility').locator('[aria-label="Publication update"]')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Page options', exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).release());
  expect(await reloads(page)).toBe(0);

  // Re-hold and click Update now button explicitly.
  await page.evaluate(() => { (window as any).release2 = (window as any).updates.hold('Unsaved form'); });
  await notice(3);
  const card = await expectDeferredUpdateToast(page, 'Unsaved form');
  await card.getByRole('button', { name: 'Update now', exact: true }).click();
  expect(await reloads(page)).toBe(1);
});

test('pinned pages never auto-reload and immediately surface phase: pinned', async ({ page }) => {
  const notice = await setupUpdates(page, '<button>Outside</button>', true);
  await mountUtility(page);
  await notice(2);
  await page.clock.runFor(10_000);
  expect(await reloads(page)).toBe(0);
  expect(await page.evaluate(() => (window as any).updates.phase)).toBe('pinned');
  const card = page.locator('tendril-utility').locator('[aria-label="Publication update"]');
  await expect(card).toBeVisible();
});

test('a newer private release switches the page without a host release, and stays due when the host reverts its own', async ({ page }) => {
  const notice = await setupUpdates(page);
  await page.evaluate(() => { const w = window as any; w.done = w.updates.hold('Call in progress'); w.updates.privateRelease(true); });
  await notice(2);
  // The host is back on this document's release: the private one is still newer
  await notice(1, true);
  await expect.poll(() => page.evaluate(() => (window as any).notices.at(-1)?.version)).toBe(1);
  expect(await page.evaluate(() => ({ available: (window as any).updates.updateAvailable, phase: (window as any).updates.phase }))).toEqual({ available: true, phase: 'deferred' });
  expect(await reloads(page)).toBe(0);
  await page.evaluate(() => (window as any).done());
  await expect.poll(() => reloads(page)).toBe(1);
});

test('multiple holds are independent, and manual update overrides them', async ({ page }) => {
  const notice = await setupUpdates(page, '<textarea>saved</textarea>');
  await page.evaluate(() => { const w = window as any; w.a = w.updates.hold('A'); w.b = w.updates.hold('B'); });
  await notice(2);
  await page.evaluate(() => (window as any).a());
  expect(await reloads(page)).toBe(0);
  await page.evaluate(() => (window as any).updates.update());
  expect(await reloads(page)).toBe(1);
});

test('close fences deferred edits, timer ticks, held releases and manual update', async ({ page }) => {
  const notice = await setupUpdates(page);
  await page.evaluate(() => (window as any).release = (window as any).updates.hold());
  await notice(2);
  await page.evaluate(() => {
    const w = window as any; document.dispatchEvent(new Event('change')); w.updates.close(); w.updates.close();
    w.release(); w.updates.update(); document.dispatchEvent(new Event('focusout')); document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('pageshow'));
  });
  await page.clock.runFor(10_000);
  expect(await reloads(page)).toBe(0);
  expect(await page.evaluate(() => (window as any).updates.updateAvailable)).toBe(false);
});

test('pin detection matches only a valid immutable route relative to this page base', async ({ page }) => {
  await page.goto(mock.origin); await page.addScriptTag({ content: compiled.outputFiles[0].text });
  const result = await page.evaluate(origin => {
    const w = window as any, cfg = { base: origin + '/page/', publication: {} };
    return ['_publications/1/', '_publications/23/docs/help.html', 'docs/_publications/help.html', '_publications/0/', '_publications/01/', '_publications/not-a-version/', '_publications/9007199254740992/'].map(path => w.UpdatePolicy.explicitlyPinned(cfg, origin + '/page/' + path))
      .concat(w.UpdatePolicy.explicitlyPinned(cfg, origin + '/other/_publications/1/'));
  }, mock.origin);
  expect(result).toEqual([true, true, false, false, false, false, false, false]);
});

test('live protects active typing inside a same-origin srcdoc iframe (nested contenteditable)', async ({ page }) => {
  const notice = await setupUpdates(page, '<iframe id="frame"></iframe><button id="outside">Outside</button>');
  await page.evaluate(() => {
    const f = document.querySelector('#frame') as HTMLIFrameElement;
    f.srcdoc = '<!doctype html><html><body><div id="rich" contenteditable="true"><p><span id="inner">hello</span></p></div></body></html>';
  });
  const frame = page.frameLocator('#frame');
  await expect(frame.locator('#inner')).toBeVisible();
  await frame.locator('#inner').click();
  await page.keyboard.type(' world');
  await notice(2);
  await page.clock.runFor(5000);
  expect(await reloads(page)).toBe(0);

  await page.locator('#outside').click();
  await expect.poll(() => reloads(page)).toBe(1);
});

test('live defers reload during active IME composition and active pointer gestures, then switches once finished', async ({ page }) => {
  const notice = await setupUpdates(page, '<div id="canvas" style="width:120px;height:120px"></div><input id="ime" />');
  await page.evaluate(() => {
    document.querySelector('#ime')!.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  });
  await notice(2);
  await page.clock.runFor(5000);
  expect(await reloads(page)).toBe(0);

  await page.mouse.move(40, 40);
  await page.mouse.down();
  await page.evaluate(() => {
    document.querySelector('#ime')!.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
  await page.clock.runFor(500);
  expect(await reloads(page)).toBe(0);

  await page.mouse.up();
  await expect.poll(() => reloads(page)).toBe(1);
});

test('live protects a user-selected file input until cleared', async ({ page }) => {
  const notice = await setupUpdates(page, '<input id="upload" type="file">');
  await page.locator('#upload').setInputFiles({ name: 'photo.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  await notice(2);
  await page.clock.runFor(5000);
  expect(await reloads(page)).toBe(0);

  await page.locator('#upload').setInputFiles([]);
  await expect.poll(() => reloads(page)).toBe(1);
});

test('onBeforeReload flushes async drafts and transitions applying -> deferred when vetoed', async ({ page }) => {
  const notice = await setupUpdates(page, '<button id="outside">Outside</button>');
  await mountUtility(page);
  await page.evaluate(() => {
    const w = window as any;
    w.flushed = 0;
    w.allowReload = false;
    w.updates.onBeforeReload(async () => {
      w.flushed += 1;
      await Promise.resolve();
      return w.allowReload;
    });
  });
  await notice(2);
  await expect.poll(() => page.evaluate(() => (window as any).flushed)).toBe(1);
  expect(await reloads(page)).toBe(0);
  expect(await page.evaluate(() => (window as any).updates.phase)).toBe('deferred');
  // Persistent dismissible toast appears when onBeforeReload vetoes auto-reload.
  await expect(page.locator('tendril-utility').locator('[aria-label="Publication update"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Page options, new version available', exact: true })).toBeVisible();

  await page.evaluate(() => {
    const w = window as any;
    w.allowReload = true;
    const release = w.updates.hold('flush');
    release();
  });
  await expect.poll(() => reloads(page)).toBe(1);
  expect(await page.evaluate(() => (window as any).flushed)).toBe(2);
});
