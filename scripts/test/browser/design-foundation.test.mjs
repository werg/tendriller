// The design foundation (@tendriller/kit/ui/design) in real Chromium, driven through its living
// gallery (docs/tutorial/shared/ui/showcase.html) with an in-memory session and simulated agent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { build } from '../../lib/esbuild.mjs';
import { chromium } from '@playwright/test';
import {
  accentPalette, contrastRatio, parseSuggestionReply, suggestionRequest, syncPillState, SUGGEST_PROTOCOL,
} from '../../../docs/tutorial/shared/ui/design.mjs';
import { SURFACES } from '../../../docs/tutorial/shared/ui/foundation.mjs';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's.
 * @typedef {import('../helpers/fake.mjs').Fake<NonNullable<Window['tendril']>>} FakeRuntime */

const root = new URL('../../../docs/tutorial/shared/', import.meta.url);

test('pure helpers: suggestion convention, sync wording, accent contrast', () => {
  const request = suggestionRequest({ field: 'place', label: 'Where does it live?', context: { name: 'Oat milk' }, partial: 'Fr', want: 2, to: ['ab'.repeat(32)], toHandles: ['pantry-helper'] });
  assert.equal(request.channel, 'chat'); assert.equal(request.room, 'suggest'); assert.equal(request.expectReply, true);
  assert.deepEqual(request.toHandles, ['pantry-helper']);
  const { suggest } = JSON.parse(request.data);
  assert.equal(suggest.protocol, SUGGEST_PROTOCOL); assert.equal(suggest.want, 2); assert.equal(suggest.partial, 'Fr');
  assert.match(request.text, /Suggest 2 values for “Where does it live\?” \(name “Oat milk”\)/);
  // Every reply shape an agent may send.
  assert.deepEqual(parseSuggestionReply({ data: '{"suggestions":[{"value":"Fridge","why":"cold"}]}' }), [{ value: 'Fridge', why: 'cold' }]);
  assert.deepEqual(parseSuggestionReply({ text: 'Sure!\n```json\n{"suggestions":["Fridge","Pantry"]}\n```' }).map(s => s.value), ['Fridge', 'Pantry']);
  assert.deepEqual(parseSuggestionReply({ text: 'Here: {"suggestions":[{"value":["a","b"]}]} hope that helps' }).map(s => s.value), ['a, b']);
  assert.deepEqual(parseSuggestionReply({ text: '- Fridge\n- “Pantry”' }).map(s => s.value), ['Fridge', 'Pantry']);
  assert.deepEqual(parseSuggestionReply({ text: 'no idea' }), []);
  assert.deepEqual(parseSuggestionReply({ data: 'not json', text: '' }), []);
  // Plain-language sync states.
  assert.equal(syncPillState({ extensions: { history: 'current' }, pendingOperations: 0 }, { online: true }).label, 'Up to date');
  assert.equal(syncPillState({ extensions: { history: 'current' }, pendingOperations: 2 }, { online: true }).label, 'Syncing…');
  assert.equal(syncPillState({ extensions: { history: 'current' } }, { online: false }).label, 'Offline · changes kept');
  assert.equal(syncPillState({ extensions: { history: 'current' } }, { online: true, stale: true }).label, 'Saved on this device');
  assert.equal(syncPillState({ extensions: { history: 'awaiting-admission' } }, { online: true }).kind, 'joining');
  // Any themeColor yields legible light and dark accents with legible text on them.
  for (const color of ['#165c43', '#4f46e5', '#7c3aed', '#fde047', '#0ea5e9', '#9a3412', '#111111', '#ffffff']) {
    const p = accentPalette(color);
    assert.ok(contrastRatio(p.light, SURFACES.light) >= 4.5, `${color} light accent`);
    assert.ok(contrastRatio(p.dark, SURFACES.dark) >= 4.5, `${color} dark accent`);
    assert.ok(contrastRatio(p.onLight, p.light) >= 4.5 && contrastRatio(p.onDark, p.dark) >= 4.5, `${color} on-accent`);
  }
});

test('design.mjs bundles standalone and tree-shakes unused primitives', async () => {
  const bundle = async contents => (await build({ stdin: { contents, resolveDir: new URL('ui/', root).pathname }, bundle: true, write: false, format: 'esm', minify: true })).outputFiles[0].text;
  const small = await bundle("import { badge } from './design.mjs'; window.x = badge;");
  const full = await bundle("import * as d from './design.mjs'; window.x = d;");
  assert.ok(small.length < full.length / 3, `badge alone ${small.length} vs full ${full.length}`);
  assert.ok(!/innerHTML/.test(full), 'design.mjs never uses innerHTML');
});

test('gallery: sheets, collection, suggestions and values in Chromium', { timeout: 120_000 }, async t => {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (!/^\/(ui|helpers)\/[a-z-]+\.(mjs|html)$/.test(path)) { response.writeHead(404); response.end(); return; }
    try {
      const body = await readFile(new URL('.' + path, root));
      response.setHeader('Content-Type', path.endsWith('.mjs') ? 'text/javascript' : 'text/html'); response.end(body);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}/ui/showcase.html`;
  const open = async (t2, /** @type {{ width?: number, colorScheme?: 'light' | 'dark', url?: string }} */ { width = 1280, colorScheme = 'light', url = base } = {}) => {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(5000); page.on('pageerror', (/** @type {Error & { code?: string }} */ error) => errors.push(error.message));
    t2.after(async () => { assert.deepEqual(errors, []); await context.close(); });
    await page.goto(url); await page.locator('.ds-appbar').waitFor();
    return page;
  };
  const sheetOpen = page => page.evaluate(() => document.querySelector('dialog.ds-sheet[open]') !== null);

  await t.test('a deep-linked sheet closes with Escape onto its parent route', async t2 => {
    const page = await open(t2, { url: base + '#/pantry/oat-milk' });
    await page.getByRole('heading', { name: 'Oat milk', level: 2 }).waitFor();
    assert.equal(await sheetOpen(page), true);
    assert.equal(await page.evaluate(() => document.activeElement.matches('dialog h2')), true);
    await page.keyboard.press('Escape');
    await page.waitForURL(base + '#/');
    assert.equal(await sheetOpen(page), false);
  });

  await t.test('a throwing boot deep link stays recoverable and does not interrupt the app', async t2 => {
    const page = await open(t2, { url: base + '#/broken/devices' });
    await page.evaluate(async () => {
      const { mountSheet, el } = await import(('/ui/design.mjs'));
      const failures = [];
      /** @type {FakeRuntime} */
      const runtime = { errors: { report: (error, context) => { failures.push({ error: /** @type {Error} */ (error).message, context }); return {}; } } };
      window.tendril = /** @type {NonNullable<Window['tendril']>} */ (runtime);
      window.sheetFailures = failures;
      let first = true;
      mountSheet({
        path: '/broken',
        title: 'Devices & access',
        render(id, body, sheet) {
          if (first) {
            first = false;
            body.append(el('p', 'Unfinished content'));
            sheet.footer.append(el('button', 'Unfinished action'));
            id.append(el('p', 'Wrong argument'));
          }
          body.append(el('p', `Recovered panel for ${id}`));
        },
      });
      queueMicrotask(() => { document.body.dataset.connectionStarted = 'yes'; });
    });
    const error = page.getByRole('alert').filter({ hasText: 'This panel could not open' });
    await error.waitFor();
    assert.equal(await page.locator('body').getAttribute('data-connection-started'), 'yes');
    assert.equal(await page.getByText('Unfinished content').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Unfinished action' }).count(), 0);
    assert.equal(await page.getByText('id.append is not a function').count(), 0);
    const [diagnostic] = await page.evaluate(() => window.sheetFailures);
    assert.match(diagnostic.error, /id.append is not a function/);
    assert.match(diagnostic.context, /render\(id, body, sheet\).*string id first/);
    await error.getByRole('button', { name: 'Try again' }).click();
    await page.getByText('Recovered panel for devices').waitFor();
    assert.equal(await error.count(), 0);
    await page.keyboard.press('Escape');
    assert.equal(await sheetOpen(page), false);
  });

  await t.test('when updating an open sheet throws, focus stays inside the error panel', async t2 => {
    const page = await open(t2, { url: base + '#/update-failure/detail' });
    await page.evaluate(async () => {
      const { mountSheet, el } = await import(('/ui/design.mjs'));
      /** @type {FakeRuntime} */
      const runtime = { errors: { report: () => ({}) } };
      window.tendril = /** @type {NonNullable<Window['tendril']>} */ (runtime);
      window.updateSheet = mountSheet({
        path: '/update-failure', title: 'Update detail',
        render(_id, _body, sheet) {
          sheet.footer.append(el('button', 'Focused action'));
          return { update() { throw Error('Fixture update failed'); } };
        },
      });
    });
    const control = page.getByRole('button', { name: 'Focused action' });
    await control.focus();
    await page.evaluate(() => window.updateSheet.refresh());
    assert.equal(await control.count(), 0);
    await page.getByRole('alert').filter({ hasText: 'This panel could not open' }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.matches('dialog h2')), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('dialog[open]'))), true);
  });

  await t.test('cards click through to a sheet; Back closes it and restores focus', async t2 => {
    const page = await open(t2);
    const card = page.getByRole('link', { name: /Basmati rice/ });
    await card.focus(); await page.keyboard.press('Enter');
    await page.waitForURL(/#\/pantry\/basmati$/);
    await page.waitForFunction(() => document.querySelector('dialog.ds-sheet[open]'));
    assert.equal(await page.evaluate(() => document.activeElement.matches('dialog h2')), true);
    // Focus stays inside the open sheet.
    for (let i = 0; i < 8; i++) await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.querySelector('dialog[open]').contains(document.activeElement)), true);
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('dialog.ds-sheet[open]'));
    assert.equal(await card.evaluate(node => document.activeElement === node), true);
    await page.goForward();
    await page.waitForFunction(() => document.querySelector('dialog.ds-sheet[open]'));
    await page.getByRole('button', { name: 'Close' }).click();
    // The dialog closes before the browser finishes traversing history.
    await page.waitForURL(base);
    await page.waitForFunction(() => !document.querySelector('dialog.ds-sheet[open]'));
  });

  await t.test('confidential branch prefixes survive opening and closing sheets', async t2 => {
    const page = await open(t2, { url: base + '#~review/pantry/eggs' });
    await page.getByRole('heading', { name: 'Free-range eggs', level: 2 }).waitFor();
    // Chromium can dispatch the dialog's cancel event after the input call resolves.
    await page.keyboard.press('Escape');
    await page.waitForURL(base + '#~review/');
    assert.equal(await sheetOpen(page), false);
    assert.match(await page.getByRole('link', { name: /Maple syrup/ }).getAttribute('href'), /^#~review\/pantry\/maple$/);
    await page.getByRole('link', { name: /Maple syrup/ }).click();
    await page.waitForURL(/#~review\/pantry\/maple$/);
    await page.goBack();
    await page.waitForURL(base + '#~review/');
    await page.waitForFunction(() => !document.querySelector('dialog.ds-sheet[open]'));
  });

  for (const assetBase of ['/immutable/release/', 'https://assets.example/release/', '?assets=1']) {
    await t.test(`sheet links remain in the document with asset base ${assetBase}`, async t2 => {
      const page = await open(t2, { url: base + '?view=notes#~review/' });
      await page.evaluate(href => {
        window.navigationMarker = 'retained';
        const node = document.createElement('base'); node.href = href; document.head.prepend(node);
      }, assetBase);
      await page.getByRole('searchbox', { name: 'Search items' }).fill('rice');
      await page.getByRole('link', { name: /Basmati rice/ }).click();
      await page.getByRole('heading', { name: 'Basmati rice', level: 2 }).waitFor();
      assert.equal(await page.evaluate(() => window.navigationMarker), 'retained');
      assert.equal(new URL(page.url()).pathname, '/ui/showcase.html');
      assert.equal(new URL(page.url()).search, '?view=notes');
      await page.keyboard.press('Escape');
      await page.waitForURL(/#~review\/$/);
      assert.equal(await page.evaluate(() => window.navigationMarker), 'retained');
    });
  }

  await t.test('collection search, filters, keyboard and empty results', async t2 => {
    const page = await open(t2);
    const search = page.getByRole('searchbox', { name: 'Search items' });
    await page.keyboard.press('/');
    assert.equal(await search.evaluate(node => document.activeElement === node), true);
    await page.keyboard.type('paprika');
    assert.equal(await page.locator('a.ds-item').count(), 1);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => (/** @type {HTMLElement} */ (document.activeElement)).dataset.dsItem), 'paprika');
    await search.fill('zzz');
    assert.equal(await page.getByRole('heading', { name: 'Nothing matches “zzz”' }).isVisible(), true);
    await page.getByRole('button', { name: 'Show everything' }).click();
    assert.equal(await page.locator('a.ds-item').count(), 7);
    await page.getByRole('button', { name: /^Freezer/ }).click();
    assert.equal(await page.locator('a.ds-item').count(), 1);
    await page.getByRole('button', { name: /^Everything/ }).click();
    await page.locator('a.ds-item').first().focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => document.activeElement.matches('a.ds-item')), true);
    assert.notEqual(await page.evaluate(() => (/** @type {HTMLElement} */ (document.activeElement)).dataset.dsItem), await page.locator('a.ds-item').first().getAttribute('data-ds-item'));
    await page.getByRole('radio', { name: 'Empty' }).check();
    assert.equal(await page.getByRole('heading', { name: 'The pantry is empty' }).isVisible(), true);
    assert.equal(await page.getByRole('button', { name: 'Eggs' }).isVisible(), true);
    await page.getByRole('radio', { name: 'Loading' }).check();
    assert.equal(await page.locator('.ds-collection[aria-busy=true] .ds-skel-card').count(), 6);
  });

  await t.test('agent suggestions are offered only when online and applied only on acceptance', async t2 => {
    const page = await open(t2);
    await page.getByRole('combobox', { name: 'What is it?' }).fill('Oat milk');
    const notes = page.getByLabel('Notes optional');
    const field = page.locator('.ds-field', { has: notes });
    await field.getByRole('button', { name: 'Suggest' }).click();
    const suggestion = field.locator('.ds-chip.suggest');
    await suggestion.first().waitFor();
    assert.equal(await field.getByText('Suggested by @pantry-helper').isVisible(), true);
    assert.equal(await notes.inputValue(), '', 'a suggestion is never applied without the person accepting it');
    const request = await page.evaluate(() => window.gallery.requests.at(-1));
    assert.equal(request.channel, 'chat'); assert.equal(request.room, 'suggest'); assert.equal(request.to.length, 1);
    const intent = JSON.parse(request.data).suggest;
    assert.equal(intent.field, 'note'); assert.equal(intent.context.values.name, 'Oat milk');
    await suggestion.first().click();
    assert.match(await notes.inputValue(), /Keeps 7–10 days/);
    // Second reply path (durable inReplyTo message) for the tags field.
    const tags = page.locator('.ds-field', { has: page.getByRole('combobox', { name: 'Tags optional' }) });
    await tags.getByRole('button', { name: 'Suggest' }).click();
    await tags.locator('.ds-chip.suggest', { hasText: 'dairy-free' }).click();
    assert.equal(await tags.locator('.ds-tags .ds-chip', { hasText: 'dairy-free' }).count(), 1);
    // The helper goes offline: every ✨ affordance disappears; typing still suggests locally.
    await page.getByRole('switch', { name: 'Helper online' }).uncheck();
    await page.waitForFunction(() => [...document.querySelectorAll('.ds-suggest-btn')].every(b => b.hidden));
    const name = page.getByRole('combobox', { name: 'What is it?' });
    await name.fill('Sm'); await page.keyboard.press('Tab');
    assert.equal(await name.inputValue(), 'Smoked paprika');
  });

  await t.test('no agent at start: no suggest affordances, nothing sent', async t2 => {
    const page = await open(t2, { url: base + '?agent=off' });
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.ds-suggest-btn:visible').count(), 0);
    assert.equal(await page.evaluate(() => window.gallery.requests.length), 0);
  });

  await t.test('renderValue keeps raw data inside the Developer details disclosure', async t2 => {
    const page = await open(t2);
    const result = await page.evaluate(async () => {
      const { renderValue } = await import(('./design.mjs'));
      const node = renderValue({ title: 'Restock', placedAt: new Date().toISOString(), author: 'ab'.repeat(32), receipt: 'cd'.repeat(20), nested: { deep: { deeper: { deepest: 1 } } },
        list: [{ a: 1 }, { b: '{"x":1}' }], operationId: 'op-123', $revision: 4, flags: [true, false] });
      document.body.append(node);
      const outside = node.cloneNode(true); outside.querySelector('details.ds-dev').remove();
      const details = node.querySelector('details.ds-dev');
      const before = details.querySelector('pre').textContent;
      details.open = true; await new Promise(r => setTimeout(r, 50));
      return { outside: outside.textContent, pres: node.querySelectorAll('pre').length, before, after: details.querySelector('pre').textContent };
    });
    assert.doesNotMatch(result.outside, /operationId|op-123|\$revision|"title"|\{"deep/);
    assert.doesNotMatch(result.outside, /abababab|cdcdcdcdcdcd/, 'long keys are shortened outside the disclosure');
    assert.equal(result.pres, 1); assert.equal(result.before, '');
    assert.match(result.after, /"operationId": "op-123"/);
  });

  for (const [width, colorScheme] of /** @type {[number, 'light' | 'dark'][]} */ ([[390, 'light'], [390, 'dark'], [1280, 'dark']])) {
    await t.test(`${width}px ${colorScheme}: no horizontal overflow, readable text`, async t2 => {
      const page = await open(t2, { width, colorScheme });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      const low = await page.evaluate(() => {
        const rgb = s => { const m = s.match(/[\d.]+/g).map(Number), scale = s.startsWith('color(') ? 255 : 1; return { c: m.slice(0, 3).map(v => v * scale), a: m[3] ?? 1 }; };
        const lum = c => c.map(v => v / 255).map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
        const bgOf = node => {
          const layers = [];
          for (let n = node; n; n = n.parentElement) { const b = rgb(getComputedStyle(n).backgroundColor); if (b.a > 0) { layers.push(b); if (b.a >= 1) break; } }
          let c = rgb(getComputedStyle(document.documentElement).backgroundColor).c;
          for (const l of layers.reverse()) c = c.map((v, i) => v * (1 - l.a) + l.c[i] * l.a);
          return c;
        };
        const out = [];
        for (const node of document.querySelectorAll('.ds-main *')) {
          if (!node.offsetParent || ![...node.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) continue;
          if (node.closest('.ds-skel,input,textarea,[aria-hidden=true],[disabled]')) continue;
          const s = getComputedStyle(node), fg = rgb(s.color);
          const bg = bgOf(node), fgc = fg.c.map((v, i) => v * fg.a + bg[i] * (1 - fg.a));
          const [x, y] = [lum(fgc), lum(bg)], ratio = (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
          if (ratio < 4.5) out.push(`${node.className || node.tagName} “${node.textContent.trim().slice(0, 30)}” ${ratio.toFixed(2)}`);
        }
        return out;
      });
      assert.deepEqual(low, []);
    });
  }
});
