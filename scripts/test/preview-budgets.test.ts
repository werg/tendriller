// Previews, on a public page that writes to its fork family (Chronolog 52cdc103 and later: the
// picture rides in a log-targeted companion fact signed in the write's batch).
// Ada writes with a signed 12 KiB picture; Bob folds the write and lists it without fetching,
// a hidden summary reads nothing, and a shown one reads exactly its one node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { countingFetch, lazyCounters } from '../../docs/tutorial/shared/helpers/lazy-counters.ts';
import { previewOfWrite, sessionPreviews, showPreview } from '../../docs/tutorial/shared/helpers/previews.ts';
import { PREVIEW_BUDGETS, overBudget, spent } from './lazy-budgets.ts';
import { pageLogHost } from './page-log-fixture.ts';

interface FakeImg {
  hidden: boolean;
  _src?: string;
  removeAttribute(): void;
  src: string | undefined;
}

test('a peer\'s signed picture costs a hidden visitor nothing and a shown one exactly one node', { timeout: 120_000 }, async t => {
  const { definition, imports, topics } = await import('../../docs/tutorial/templates/session/domain.ts');
  const host = pageLogHost();
  try {
    // A preview is readable by anyone, so only a public domain's writes carry one
    const actorPage = await host.open({ imports, topics, definition, privateLog: false });
    let logFetch: ReturnType<typeof countingFetch> | null = null;
    const visitorPage = await host.open({
      account: 'acct:bob',
      imports,
      topics,
      definition,
      privateLog: false,
      wrapFetch: f => (logFetch = countingFetch(f)),
    });
    await host.syncAll();
    const counters = lazyCounters(visitorPage.app, { fetch: logFetch });
    const start = await counters.measure();

    const picture = new Uint8Array(12 * 1024).map((_, i) => (i * 13 + 5) & 0xff);
    const op = await actorPage.app.submit({
      updates: [{ topic: 'session', input: { command: 'setStatus', arguments: { text: 'Drawing', phase: 'working' } } }],
      preview: { bytes: picture, mediaType: 'image/webp' },
    });
    const done = await op.materialized({ signal: AbortSignal.timeout(60_000) });
    assert.equal(done.outcome, 'accepted');
    await host.syncAll();

    const previews = sessionPreviews(visitorPage.app);
    const found = await previewOfWrite(previews, 'session', op.id);
    assert.ok(found, 'the visitor lists the picture signed into the write');
    assert.equal(found.bytes, picture.byteLength);
    const img: FakeImg = {
      hidden: true,
      removeAttribute() {},
      set src(v: string | undefined) { this._src = v; },
      get src() { return this._src; },
    };
    let shown = false;
    const view = showPreview(img as unknown as HTMLImageElement, found, { read: previews.read, shown: () => shown });
    const hidden = spent(start, await counters.measure());
    t.diagnostic(`preview hidden ${JSON.stringify(hidden)}`);
    assert.equal(overBudget(hidden, PREVIEW_BUDGETS.hidden), null, 'folding, listing and a hidden summary fetch nothing');

    const before = await counters.measure();
    shown = true;
    view.refresh();
    await new Promise(r => setTimeout(r, 200));
    for (let i = 0; i < 50 && img.hidden; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(img.hidden, false, 'the shown summary has its picture');
    view.refresh();
    const used = spent(before, await counters.measure());
    t.diagnostic(`preview shown ${JSON.stringify(used)}`);
    assert.equal(overBudget(used, PREVIEW_BUDGETS.shown), null, 'one node, within 16 KiB');
    assert.ok((used.fetches ?? 0) >= PREVIEW_BUDGETS.shownAtLeast.fetches && (used.nodes ?? 0) >= PREVIEW_BUDGETS.shownAtLeast.nodes, 'and it was fetched');
    view.stop();
  } finally {
    await host.close();
  }
});
