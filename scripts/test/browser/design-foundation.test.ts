// The design foundation (@tendriller/kit/ui/design) in real Chromium, driven through its living
// gallery (docs/tutorial/shared/ui/showcase.html) with an in-memory session and simulated agent.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import type { AddressInfo } from 'node:net';
import { chromium, type Page } from '@playwright/test';
import { parseSuggestionReply } from '../../../docs/tutorial/shared/ui/design.ts';
import { rewriteRelativeToMjs } from '../../lib/package-types.ts';
import type { Fake } from '../helpers/fake.ts';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's. */
type FakeRuntime = Fake<NonNullable<Window['tendril']>>;

interface DesignFoundationWindow extends Window {
  sheetFailures?: { error: string; context: string }[];
  navigationMarker?: string;
  gallery?: { requests: { channel: string; room: string; to: unknown[]; data: string }[] };
}

const root = new URL('../../../docs/tutorial/shared/', import.meta.url);

test('suggestions are read from every reply shape an agent may send', () => {
  // Every reply shape an agent may send.
  assert.deepEqual(parseSuggestionReply({ data: '{"suggestions":[{"value":"Fridge","why":"cold"}]}' }), [{ value: 'Fridge', why: 'cold' }]);
  assert.deepEqual(parseSuggestionReply({ text: 'Sure!\n```json\n{"suggestions":["Fridge","Pantry"]}\n```' }).map(s => s.value), ['Fridge', 'Pantry']);
  assert.deepEqual(parseSuggestionReply({ text: 'Here: {"suggestions":[{"value":["a","b"]}]} hope that helps' }).map(s => s.value), ['a, b']);
  assert.deepEqual(parseSuggestionReply({ text: '- Fridge\n- “Pantry”' }).map(s => s.value), ['Fridge', 'Pantry']);
  assert.deepEqual(parseSuggestionReply({ text: 'no idea' }), []);
  assert.deepEqual(parseSuggestionReply({ data: 'not json', text: '' }), []);
});

test('gallery: sheets, collection, suggestions in Chromium', { timeout: 120_000 }, async t => {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://fixture').pathname;
    if (!/^\/(ui|helpers)\/[a-z-]+\.(mjs|html)$/.test(path)) {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      if (path.endsWith('.mjs')) {
        const source = await readFile(new URL('.' + path.replace(/\.mjs$/u, '.ts'), root), 'utf8');
        response.setHeader('Content-Type', 'text/javascript');
        response.end(rewriteRelativeToMjs(stripTypeScriptTypes(source)));
        return;
      }
      const body = await readFile(new URL('.' + path, root));
      response.setHeader('Content-Type', 'text/html');
      response.end(body);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}/ui/showcase.html`;
  const open = async (t2: TestContext, { url = base }: { url?: string } = {}): Promise<Page> => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    t2.after(async () => {
      assert.deepEqual(errors, []);
      await context.close();
    });
    await page.goto(url);
    await page.locator('.ds-appbar').waitFor();
    return page;
  };
  const sheetOpen = (page: Page): Promise<boolean> => page.evaluate(() => document.querySelector('dialog.ds-sheet[open]') !== null);

  await t.test('a deep-linked sheet closes with Escape onto its parent route', async t2 => {
    const page = await open(t2, { url: base + '#/pantry/oat-milk' });
    await page.getByRole('heading', { name: 'Oat milk', level: 2 }).waitFor();
    assert.equal(await sheetOpen(page), true);
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.matches('dialog h2'))), true);
    await page.keyboard.press('Escape');
    await page.waitForURL(base + '#/');
    assert.equal(await sheetOpen(page), false);
  });

  await t.test('a throwing boot deep link stays recoverable and does not interrupt the app', async t2 => {
    const page = await open(t2, { url: base + '#/broken/devices' });
    await page.evaluate(async () => {
      const { mountSheet, el } = await import(('/ui/design.mjs')) as {
        mountSheet: (config: {
          path: string;
          title: string;
          render: (id: string, body: HTMLElement, sheet: { footer: HTMLElement }) => void;
        }) => void;
        el: (tag: string, text: string) => HTMLElement;
      };
      const failures: { error: string; context: string }[] = [];
      const runtime: FakeRuntime = {
        errors: {
          report: (error, context) => {
            failures.push({ error: (error as Error).message, context: context ?? '' });
            return {};
          },
        },
      };
      window.tendril = runtime as NonNullable<Window['tendril']>;
      (window as DesignFoundationWindow).sheetFailures = failures;
      let first = true;
      mountSheet({
        path: '/broken',
        title: 'Devices & access',
        render(id, body, sheet) {
          if (first) {
            first = false;
            body.append(el('p', 'Unfinished content'));
            sheet.footer.append(el('button', 'Unfinished action'));
            (id as unknown as { append: (node: HTMLElement) => void }).append(el('p', 'Wrong argument'));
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
    const [diagnostic] = await page.evaluate(() => (window as DesignFoundationWindow).sheetFailures!);
    assert.match(diagnostic.error, /id.append is not a function/);
    assert.match(diagnostic.context, /render\(id, body, sheet\).*string id first/);
    await error.getByRole('button', { name: 'Try again' }).click();
    await page.getByText('Recovered panel for devices').waitFor();
    assert.equal(await error.count(), 0);
    await page.keyboard.press('Escape');
    assert.equal(await sheetOpen(page), false);
  });

  await t.test('cards click through to a sheet; Back closes it and restores focus', async t2 => {
    const page = await open(t2);
    const card = page.getByRole('link', { name: /Basmati rice/ });
    await card.focus();
    await page.keyboard.press('Enter');
    await page.waitForURL(/#\/pantry\/basmati$/);
    await page.waitForFunction(() => document.querySelector('dialog.ds-sheet[open]'));
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.matches('dialog h2'))), true);
    // Focus stays inside the open sheet.
    for (let i = 0; i < 8; i++) await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('dialog[open]')?.contains(document.activeElement))), true);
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
    assert.match((await page.getByRole('link', { name: /Maple syrup/ }).getAttribute('href')) ?? '', /^#~review\/pantry\/maple$/);
    await page.getByRole('link', { name: /Maple syrup/ }).click();
    await page.waitForURL(/#~review\/pantry\/maple$/);
    await page.goBack();
    await page.waitForURL(base + '#~review/');
    await page.waitForFunction(() => !document.querySelector('dialog.ds-sheet[open]'));
  });

  await t.test('sheet links stay in the document when the assets live elsewhere', async t2 => {
    const page = await open(t2, { url: base + '?view=notes#~review/' });
    await page.evaluate(() => {
      (window as DesignFoundationWindow).navigationMarker = 'retained';
      const node = document.createElement('base');
      node.href = 'https://assets.example/release/';
      document.head.prepend(node);
    });
    await page.getByRole('searchbox', { name: 'Search items' }).fill('rice');
    await page.getByRole('link', { name: /Basmati rice/ }).click();
    await page.getByRole('heading', { name: 'Basmati rice', level: 2 }).waitFor();
    assert.equal(await page.evaluate(() => (window as DesignFoundationWindow).navigationMarker), 'retained');
    assert.equal(new URL(page.url()).pathname, '/ui/showcase.html');
    assert.equal(new URL(page.url()).search, '?view=notes');
    await page.keyboard.press('Escape');
    await page.waitForURL(/#~review\/$/);
    assert.equal(await page.evaluate(() => (window as DesignFoundationWindow).navigationMarker), 'retained');
  });

  await t.test('collection search, filters, keyboard and empty results', async t2 => {
    const page = await open(t2);
    const search = page.getByRole('searchbox', { name: 'Search items' });
    await page.keyboard.press('/');
    assert.equal(await search.evaluate(node => document.activeElement === node), true);
    await page.keyboard.type('paprika');
    assert.equal(await page.locator('a.ds-item').count(), 1);
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.dsItem), 'paprika');
    await search.fill('zzz');
    assert.equal(await page.getByRole('heading', { name: 'Nothing matches “zzz”' }).isVisible(), true);
    await page.getByRole('button', { name: 'Show everything' }).click();
    assert.equal(await page.locator('a.ds-item').count(), 7);
    await page.getByRole('button', { name: /^Freezer/ }).click();
    assert.equal(await page.locator('a.ds-item').count(), 1);
    await page.getByRole('button', { name: /^Everything/ }).click();
    await page.locator('a.ds-item').first().focus();
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.evaluate(() => Boolean(document.activeElement?.matches('a.ds-item'))), true);
    assert.notEqual(
      await page.evaluate(() => (document.activeElement as HTMLElement).dataset.dsItem),
      await page.locator('a.ds-item').first().getAttribute('data-ds-item'),
    );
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
    const request = await page.evaluate(() => (window as DesignFoundationWindow).gallery!.requests.at(-1)!);
    assert.equal(request.channel, 'chat');
    assert.equal(request.room, 'suggest');
    assert.equal(request.to.length, 1);
    const intent = JSON.parse(request.data) as { suggest: { field: string; context: { values: { name: string } } } };
    assert.equal(intent.suggest.field, 'note');
    assert.equal(intent.suggest.context.values.name, 'Oat milk');
    await suggestion.first().click();
    assert.match(await notes.inputValue(), /Keeps 7–10 days/);
    // Second reply path (durable inReplyTo message) for the tags field.
    const tags = page.locator('.ds-field', { has: page.getByRole('combobox', { name: 'Tags optional' }) });
    await tags.getByRole('button', { name: 'Suggest' }).click();
    await tags.locator('.ds-chip.suggest', { hasText: 'dairy-free' }).click();
    assert.equal(await tags.locator('.ds-tags .ds-chip', { hasText: 'dairy-free' }).count(), 1);
    // The helper goes offline: every ✨ affordance disappears; typing still suggests locally.
    await page.getByRole('switch', { name: 'Helper online' }).uncheck();
    await page.waitForFunction(() => [...document.querySelectorAll('.ds-suggest-btn')].every(b => (b as HTMLElement).hidden));
    const name = page.getByRole('combobox', { name: 'What is it?' });
    await name.fill('Sm');
    await page.keyboard.press('Tab');
    assert.equal(await name.inputValue(), 'Smoked paprika');
  });

  await t.test('no agent at start: no suggest affordances, nothing sent', async t2 => {
    const page = await open(t2, { url: base + '?agent=off' });
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.ds-suggest-btn:visible').count(), 0);
    assert.equal(await page.evaluate(() => (window as DesignFoundationWindow).gallery!.requests.length), 0);
  });
});
