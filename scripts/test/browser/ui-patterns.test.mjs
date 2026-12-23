import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';

const root = new URL('../../../', import.meta.url);
const files = new Map([
  // The list/detail + inline review specimen (patterns.mjs) lives beside this test; the
  // design gallery (showcase.html) is covered by design-foundation.test.mjs.
  ['/ui/patterns-specimen.html', 'scripts/test/browser/fixtures/patterns-specimen.html'],
  ['/ui/patterns-specimen.mjs', 'scripts/test/browser/fixtures/patterns-specimen.mjs'],
  ['/ui/patterns.mjs', 'docs/tutorial/shared/ui/patterns.mjs'],
  ['/ui/foundation.mjs', 'docs/tutorial/shared/ui/foundation.mjs'],
  ['/connect-view.mjs', 'docs/tutorial/shared/connect-view.mjs'],
]);

// Real Chromium, fresh contexts, synthetic domain data. No connection,
// persistence, native participant, mobile hardware or agent-acceptance claim.
test('domain patterns support search, deep links, keyboard, review, undo and honest states', { timeout:60000 }, async t => {
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://fixture').pathname;
    if (!files.has(path)) { response.writeHead(404); response.end(); return; }
    response.setHeader('Content-Type', path.endsWith('.mjs') ? 'text/javascript' : 'text/html');
    response.end(await readFile(new URL(files.get(path), root)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ headless:true, executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/ui/patterns-specimen.html';
  const viewport = { width:390, height:844 };
  await t.test('search, deep link, review, save and undo', async () => {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(base);
      const search = page.getByLabel('Search episodes');
      await search.fill('calendar');
      assert.equal(await page.locator('.tp-items a').count(), 1);
      assert.match(page.url(), /item-search=calendar/);
      await search.fill('not present');
      assert.equal(await page.getByText('No matching records', { exact:true }).isVisible(), true);
      await page.getByRole('button', { name:'Clear filters' }).click();
      await page.getByLabel('Status', { exact:true }).selectOption('reviewed');
      assert.equal(await page.locator('.tp-items a').count(), 1);
      await page.getByLabel('Status', { exact:true }).selectOption('');
      const episode = page.getByRole('link', { name:'The missing delivery', exact:false });
      await episode.focus(); await page.keyboard.press('Enter');
      await page.waitForURL(/item=episode-17/);
      assert.equal(await page.getByRole('heading', { name:'The missing delivery', exact:true }).isVisible(), true);
      assert.equal(await page.locator('details.context').evaluate((/** @type {HTMLDetailsElement} */ element) => element.open), false);
      assert.equal(await page.getByRole('link', { name:'Customer support training run' }).isVisible(), true);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.equal(await page.locator('h2').evaluate(element => document.activeElement === element), true);
      // Browser history must restore focus in both directions, including
      // detail -> list on the narrow layout where the list was hidden.
      await page.goBack();
      await page.waitForFunction(() => document.querySelector('.tp-workspace').dataset.selected === 'false');
      assert.equal(await episode.isVisible(), true);
      assert.equal(await episode.evaluate(element => document.activeElement === element), true);
      await page.goForward();
      await page.waitForFunction(() => document.querySelector('.tp-workspace').dataset.selected === 'true');
      assert.equal(await page.locator('h2').evaluate(element => document.activeElement === element), true);
      const editor = page.getByLabel('Reviewer summary');
      const original = await editor.inputValue();
      const revised = 'Verified the order and prepared a carrier message for review.';
      const summary = page.locator('.episode-summary');
      assert.equal(await summary.textContent(), original);
      await editor.fill(revised);
      await page.getByRole('button', { name:'Review changes', exact:true }).click();
      assert.equal(await page.getByRole('group', { name:'Review changes' }).isVisible(), true);
      assert.equal(await page.locator('.tp-compare del').textContent(), original);
      await page.getByRole('button', { name:'Save reviewed change' }).click();
      assert.equal(await page.getByText('Change saved.', { exact:true }).isVisible(), true);
      assert.equal(await summary.textContent(), revised);
      assert.equal(await page.getByRole('button', { name:'Undo saved change' }).isEnabled(), true);
      await page.getByRole('button', { name:'Undo saved change' }).click();
      assert.equal(await editor.inputValue(), original);
      assert.equal(await summary.textContent(), original);
      // Reopening a detail uses the edited record, while the live editor above
      // retained its own undo state rather than being remounted after save.
      await editor.fill(revised);
      await page.getByRole('button', { name:'Review changes', exact:true }).click();
      await page.getByRole('button', { name:'Save reviewed change' }).click();
      await page.getByRole('button', { name:'Back to list' }).click();
      assert.equal(new URL(page.url()).searchParams.has('item'), false);
      await page.goBack();
      await page.getByRole('heading', { name:'The missing delivery', exact:true }).waitFor();
      assert.equal(await summary.textContent(), revised);
      assert.equal(await editor.inputValue(), revised);
      await page.reload();
      await page.getByRole('heading', { name:'The missing delivery', exact:true }).waitFor();
      // Unknown deep links offer recovery rather than an empty inspector.
      await page.goto(base + '?item=missing');
      await page.getByRole('heading', { name:'Record unavailable' }).waitFor();
      await page.getByRole('button', { name:'Back to list' }).click();
      assert.equal(await search.isVisible(), true);
      await page.goto(base + '?states=1');
      await page.getByText('Setting up this browser…', { exact:true }).waitFor();
      assert.equal(await page.locator('#connection-card').getByRole('button').count(), 0);
      assert.equal(await page.getByRole('alert').getByText('Episodes could not be loaded').isVisible(), true);
      assert.equal(await page.locator('[aria-busy=true]').count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
  await t.test('a failed connection offers its action, and a connected one hides', async () => {
    const page = await browser.newPage(); page.setDefaultTimeout(5000);
    try {
      await page.goto(base + '?states=1');
      const card = page.locator('#connection-card');
      await card.waitFor();
      await page.evaluate(async () => {
        const { mountConnectionView } = await import(('../connect-view.mjs'));
        const old = document.querySelector('#connection-card'), container = old.parentElement;
        old.remove(); window.connectionView = mountConnectionView(container);
        window.connectionActions = 0;
        window.connectionView.render({ phase:'failed', title:'Connection needs attention', detail:'Your draft is safe.',
          action:{ label:'Try again', run() { window.connectionActions++; } } });
      });
      await card.getByRole('button', { name:'Try again' }).click();
      assert.equal(await page.evaluate(() => window.connectionActions), 1);
      await page.evaluate(() => window.connectionView.render({ phase:'connected', title:'Connected' }));
      assert.equal(await card.isHidden(), true);
    } finally { await page.close(); }
  });

  await t.test('authored text stays text', async () => {
    const page = await browser.newPage();
    try {
      await page.goto(base);
      await page.evaluate(async () => {
        const { mountComparison } = /** @type {typeof import('../../../docs/tutorial/shared/ui/patterns.mjs')} */ (await import(/** @type {string} */ ('./patterns.mjs')));
        document.querySelector('#workspace').replaceChildren();
        mountComparison(document.querySelector('#workspace'), {
          label:'Literal input', before:'<img src=x onerror=alert(1)>', after:'<script>throw 1</script>',
        });
      });
      assert.equal(await page.locator('.tp-compare del').textContent(), '<img src=x onerror=alert(1)>');
      assert.equal(await page.locator('.tp-compare img,.tp-compare script').count(), 0);
    } finally { await page.close(); }
  });

  await t.test('immutable snapshots preserve edits, confirmations and owned focus', async () => {
    const context = await browser.newContext({ viewport }), page = await context.newPage(), errors = [];
    page.setDefaultTimeout(5000); page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(base + '?states=1&item=first&unrelated=kept');
      await page.evaluate(async () => {
        const { mountListDetail, mountInlineReview } = /** @type {typeof import('../../../docs/tutorial/shared/ui/patterns.mjs')} */ (await import(/** @type {string} */ ('./patterns.mjs')));
        const root = document.querySelector('#workspace'); root.replaceChildren(); root.className = '';
        window.records = [
          { id:'first', title:'A very long record heading that must wrap while Back to list remains legible on a narrow phone screen',
            summary:'original', subtitle:'Initial metadata' },
          { id:'second', title:'Second record', summary:'another', subtitle:'Other metadata' },
        ];
        window.mounts = []; window.disposals = []; window.calls = [];
        window.collection = mountListDetail(root, {
          records:window.records,
          renderDetail(/** @type {import('../../../docs/tutorial/shared/ui/patterns.mjs').ListRecord & { summary?: string }} */ record, container) {
            window.mounts.push(record.id);
            const summary = document.createElement('p'), metadata = document.createElement('p');
            summary.className = 'live-summary'; metadata.className = 'live-metadata';
            summary.textContent = record.summary; metadata.textContent = record.subtitle;
            container.append(summary, metadata);
            const dispatch = change => {
              // The application, not the renderer, retains this exact guard/ID.
              window.calls.push({ ...change, operationId:'operation-' + (window.calls.length + 1) });
              return new Promise((resolve, reject) => { window.pending = { resolve, reject }; });
            };
            const editor = mountInlineReview(container, {
              label:'Live summary', value:record.summary, onSave:dispatch, onUndo:dispatch,
            });
            window.editor = editor;
            return {
              update(next) {
                record = next; summary.textContent = next.summary; metadata.textContent = next.subtitle;
                editor.observe(next.summary);
              },
              close() { window.disposals.push(record.id); editor.close(); },
            };
          },
        });
        window.snapshot = updates => {
          window.records = window.records.map(record => ({ ...record, ...(record.id === 'first' ? updates : {}) }));
          window.collection.setRecords(window.records);
        };
      });
      const input = page.getByLabel('Live summary');
      const review = page.getByRole('button', { name:'Review changes', exact:true });
      const save = page.getByRole('button', { name:'Save reviewed change' });
      const undo = page.getByRole('button', { name:'Undo saved change' });
      const discard = page.getByRole('button', { name:'Discard draft' });
      const back = page.getByRole('button', { name:'Back to list' });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await input.fill('my draft');
      await input.evaluate((/** @type {HTMLInputElement} */ field) => field.setSelectionRange(2, 5));
      await page.evaluate(() => window.snapshot({ subtitle:'Fresh metadata' }));
      assert.equal(await input.inputValue(), 'my draft');
      assert.equal(await input.evaluate(field => document.activeElement === field), true);
      assert.deepEqual(await input.evaluate((/** @type {HTMLInputElement} */ field) => [field.selectionStart, field.selectionEnd]), [2, 5]);
      assert.equal(await page.locator('.live-metadata').textContent(), 'Fresh metadata');
      await review.click();
      await page.evaluate(() => window.snapshot({ subtitle:'Another coherent snapshot' }));
      assert.equal(await page.locator('.tp-compare ins').textContent(), 'my draft');

      // The accepted value reaches the live query before the callback resolves.
      await save.click();
      await page.evaluate(() => window.snapshot({ summary:'my draft' }));
      assert.equal(await input.isDisabled(), true);
      assert.deepEqual(await page.evaluate(() => window.calls), [
        { before:'original', after:'my draft', operationId:'operation-1' },
      ]);
      await page.evaluate(() => window.pending.resolve({ confirmed:true, value:'my draft' }));
      await page.getByText('Change saved.', { exact:true }).waitFor();
      assert.equal(await undo.isEnabled(), true);
      await page.evaluate(() => window.snapshot({ subtitle:'After confirmation' }));
      assert.equal(await page.getByText('Change saved.', { exact:true }).isVisible(), true);
      assert.equal(await undo.isEnabled(), true);
      assert.deepEqual(await page.evaluate(() => window.mounts), ['first']);
      assert.deepEqual(await page.evaluate(() => window.disposals), []);

      // Undo keeps the confirmed old value, and its later query snapshot agrees.
      await undo.click();
      await page.evaluate(() => window.pending.resolve({ confirmed:true, value:'original' }));
      await page.getByText('Saved change undone.', { exact:true }).waitFor();
      await page.evaluate(() => window.snapshot({ summary:'original' }));
      assert.equal(await input.inputValue(), 'original');

      // Also cover a save confirmation arriving before its query snapshot.
      await input.fill('second edit'); await review.click(); await save.click();
      await page.evaluate(() => window.pending.resolve({ confirmed:true, value:'second edit' }));
      await page.getByText('Change saved.', { exact:true }).waitFor();
      assert.equal(await undo.isEnabled(), true);
      await page.evaluate(() => window.snapshot({ summary:'second edit' }));
      assert.equal(await input.inputValue(), 'second edit');
      assert.equal(await page.getByText('Change saved.', { exact:true }).isVisible(), true);
      assert.equal(await undo.isEnabled(), true);

      // Remote changes never silently rebase a dirty/reviewed draft.
      await input.fill('next local draft'); await review.click();
      await page.evaluate(() => window.snapshot({ summary:'remote edit' }));
      assert.equal(await input.inputValue(), 'next local draft');
      assert.equal(await page.locator('.live-summary').textContent(), 'remote edit');
      assert.equal(await save.isVisible(), false);
      assert.equal(await undo.isDisabled(), true);
      assert.equal(await page.getByText('The saved value changed. Review your draft against the latest value or discard it.', { exact:true }).isVisible(), true);
      await review.click();
      assert.equal(await page.locator('.tp-compare del').textContent(), 'remote edit');
      assert.equal(await page.locator('.tp-compare ins').textContent(), 'next local draft');
      assert.equal(await page.evaluate(() => window.calls.length), 3);
      await discard.click();
      assert.equal(await input.inputValue(), 'remote edit');

      // A foreign value can follow our accepted write before its callback.
      await input.fill('accepted local edit'); await review.click(); await save.click();
      await page.evaluate(() => window.snapshot({ summary:'later remote edit' }));
      assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), {
        before:'remote edit', after:'accepted local edit', operationId:'operation-4',
      });
      await page.evaluate(() => window.pending.resolve({ confirmed:true, value:'accepted local edit' }));
      await page.getByText('Change saved.', { exact:true }).waitFor();
      assert.equal(await input.inputValue(), 'accepted local edit');
      assert.equal(await undo.isDisabled(), true);
      assert.equal(await page.locator('.live-summary').textContent(), 'later remote edit');
      await discard.click();
      assert.equal(await input.inputValue(), 'later remote edit');

      // Matching data is not proof that an uncertain operation was accepted.
      await input.fill('uncertain draft'); await review.click(); await save.click();
      await page.evaluate(() => window.snapshot({ summary:'uncertain draft' }));
      await page.evaluate(() => window.pending.reject(Error('reply lost')));
      await page.getByText('Change not confirmed. Inspect the original operation before continuing.', { exact:true }).waitFor();
      await page.evaluate(() => window.snapshot({ summary:'uncertain draft' }));
      assert.equal(await input.isDisabled(), true);
      assert.equal(await review.isDisabled(), true);
      assert.equal(await page.evaluate(() => window.calls.length), 5);
      await page.evaluate(() => window.editor.reconcile('uncertain draft'));
      assert.equal(await input.isEnabled(), true);

      // Actual navigation/removal disposes once; repeated close is harmless.
      await back.click();
      assert.deepEqual(await page.evaluate(() => window.disposals), ['first']);
      assert.equal(new URL(page.url()).searchParams.get('unrelated'), 'kept');
      await page.getByRole('link', { name:'Second record', exact:false }).click();
      await page.evaluate(() => {
        window.records = window.records.filter(record => record.id !== 'second');
        window.collection.setRecords(window.records);
        window.collection.setRecords(window.records.map(record => ({ ...record })));
      });
      assert.equal(await page.getByRole('heading', { name:'Record unavailable' }).isVisible(), true);
      assert.equal(await page.getByText('This record is no longer in the current view. Return to the list.', { exact:true }).count(), 1);
      await page.evaluate(() => { window.collection.close(); window.collection.close(); });
      assert.deepEqual(await page.evaluate(() => window.disposals), ['first', 'second']);
      assert.deepEqual(await page.evaluate(() => window.mounts), ['first', 'second']);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  await t.test('navigation is separate from record observations during save and undo', async () => {
    const context = await browser.newContext({ viewport }), page = await context.newPage(), errors = [];
    page.setDefaultTimeout(5000); page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(base + '?states=1&item=first');
      await page.evaluate(async () => {
        const { mountListDetail, mountInlineReview } = /** @type {typeof import('../../../docs/tutorial/shared/ui/patterns.mjs')} */ (await import(/** @type {string} */ ('./patterns.mjs')));
        const root = document.querySelector('#workspace'); root.replaceChildren(); root.className = '';
        window.calls = [];
        window.records = [{ id:'first', title:'First record', status:'open', summary:'original' }];
        const dispatch = change => {
          window.calls.push(change);
          return new Promise(resolve => { Object.assign(window, { confirm: resolve }); });
        };
        window.collection = mountListDetail(root, {
          records:window.records, filters:[['open', 'Open']],
          renderDetail(/** @type {import('../../../docs/tutorial/shared/ui/patterns.mjs').ListRecord & { summary?: string }} */ record, container) {
            const editor = mountInlineReview(container, {
              label:'Concurrent summary', value:record.summary, onSave:dispatch, onUndo:dispatch,
            });
            return { update(/** @type {import('../../../docs/tutorial/shared/ui/patterns.mjs').ListRecord & { summary?: string }} */ next) { editor.observe(next.summary); }, close() { editor.close(); } };
          },
        });
        window.snapshot = summary => {
          window.records = window.records.map(record => ({ ...record, summary }));
          window.collection.setRecords(window.records);
        };
      });
      const input = page.getByLabel('Concurrent summary');
      const review = page.getByRole('button', { name:'Review changes', exact:true });
      const save = page.getByRole('button', { name:'Save reviewed change' });
      const undo = page.getByRole('button', { name:'Undo saved change' });
      const discard = page.getByRole('button', { name:'Discard draft' });
      const conflict = page.getByText('The saved value changed. Review your draft against the latest value or discard it.', { exact:true });

      const navigateSameRecord = async (query, status) => {
        // The collection is hidden beside the selected inspector on a phone.
        // Exercise its real input/change handlers, then actual browser history.
        await page.getByLabel('Search records').evaluate((/** @type {HTMLInputElement} */ input, value) => {
          input.value = value; input.dispatchEvent(new Event('input', { bubbles:true }));
        }, query);
        await page.getByLabel('Status', { exact:true }).evaluate((/** @type {HTMLSelectElement} */ select, value) => {
          select.value = value; select.dispatchEvent(new Event('change', { bubbles:true }));
        }, status);
        await page.goBack(); await page.goForward();
        const url = new URL(page.url());
        assert.equal(url.searchParams.get('item'), 'first');
        assert.equal(url.searchParams.get('item-search'), query);
        assert.equal(url.searchParams.get('item-status'), status || null);
        assert.equal(await input.isDisabled(), true);
      };

      // Route-only renders must not turn the pre-save record into a new
      // observation, or a successful confirmation falsely conflicts with it.
      await input.fill('navigation edit'); await review.click(); await save.click();
      await navigateSameRecord('First', 'open');
      await page.evaluate(() => /** @type {(answer: { confirmed: boolean, value: string }) => void} */ (/** @type {Function} the stand-in set above takes the answer */ (window.confirm))({ confirmed:true, value:'navigation edit' }));
      await page.getByText('Change saved.', { exact:true }).waitFor();
      assert.equal(await conflict.isVisible(), false);
      assert.equal(await undo.isEnabled(), true);
      await input.fill('discard this draft'); await discard.click();
      assert.equal(await input.inputValue(), 'navigation edit');
      await page.evaluate(() => window.snapshot('navigation edit'));

      // An Undo waiting for confirmation is equally unaffected by navigation.
      await undo.click();
      await navigateSameRecord('record', '');
      await page.evaluate(() => /** @type {(answer: { confirmed: boolean, value: string }) => void} */ (/** @type {Function} the stand-in set above takes the answer */ (window.confirm))({ confirmed:true, value:'original' }));
      await page.getByText('Saved change undone.', { exact:true }).waitFor();
      assert.equal(await conflict.isVisible(), false);
      assert.equal(await input.inputValue(), 'original');
      await page.evaluate(() => window.snapshot('original'));

      // A coalesced query can observe a concurrent restoration of the old
      // value without ever observing our accepted intermediate write.
      await input.fill('saved edit'); await review.click(); await save.click();
      await page.evaluate(() => window.collection.setRecords(window.records));
      assert.equal(await input.isDisabled(), true);
      await page.evaluate(() => /** @type {(answer: { confirmed: boolean, value: string }) => void} */ (/** @type {Function} the stand-in set above takes the answer */ (window.confirm))({ confirmed:true, value:'saved edit' }));
      await page.getByText('Change saved.', { exact:true }).waitFor();
      assert.equal(await input.inputValue(), 'saved edit');
      assert.equal(await conflict.isVisible(), true);
      assert.equal(await undo.isDisabled(), true, 'Undo must not be offered against the restored stored value.');
      await discard.click();
      assert.equal(await input.inputValue(), 'original');
      assert.equal(await conflict.isVisible(), false);

      // With no observation during confirmation, retain the original behavior.
      // Idle repetitions of that confirmed value must also remain harmless.
      await input.fill('saved edit'); await review.click(); await save.click();
      await page.evaluate(() => /** @type {(answer: { confirmed: boolean, value: string }) => void} */ (/** @type {Function} the stand-in set above takes the answer */ (window.confirm))({ confirmed:true, value:'saved edit' }));
      await page.getByText('Change saved.', { exact:true }).waitFor();
      await page.evaluate(() => { window.snapshot('saved edit'); window.collection.setRecords(window.records); });
      assert.equal(await input.inputValue(), 'saved edit');
      assert.equal(await conflict.isVisible(), false);
      assert.equal(await undo.isEnabled(), true);

      // The same rule applies to Undo: a concurrent restoration of the saved
      // edit must survive an older confirmation of the undo operation.
      await undo.click();
      await page.evaluate(() => window.collection.setRecords(window.records));
      await page.evaluate(() => /** @type {(answer: { confirmed: boolean, value: string }) => void} */ (/** @type {Function} the stand-in set above takes the answer */ (window.confirm))({ confirmed:true, value:'original' }));
      await page.getByText('Saved change undone.', { exact:true }).waitFor();
      assert.equal(await input.inputValue(), 'original');
      assert.equal(await conflict.isVisible(), true);
      assert.equal(await undo.isVisible(), false);
      await discard.click();
      assert.equal(await input.inputValue(), 'saved edit');
      assert.equal(await conflict.isVisible(), false);
      assert.deepEqual(await page.evaluate(() => window.calls), [
        { before:'original', after:'navigation edit' },
        { before:'navigation edit', after:'original' },
        { before:'original', after:'saved edit' },
        { before:'original', after:'saved edit' },
        { before:'saved edit', after:'original' },
      ]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });
});
