import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from '../lib/esbuild.ts';
import { createLiveView } from '@chronolog/peer-session';
import { NODE_PREVIEW_PLUGINS, renderEditableSitePages, type BundleFn } from '../copy-editor-app/site-preview.ts';
import { definition, deriveCopyState, imports, topics, type CopyEditorState } from '../copy-editor-app/domain.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';
import { present } from './helpers/present.ts';
import {
  computeCopyEditorFingerprint,
  createDebouncedRepublisher,
} from '../copy-editor-app/source-watch.ts';

interface ProdSiteExports {
  landingPage(origin: string): string;
  renderPricingPageHtml(): string;
  renderSelfHostPageHtml(origin: string): string;
  renderStatusPageHtml(): string;
  renderReportPageHtml(): string;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SITE_COPY = JSON.parse(readFileSync(join(ROOT, 'server/src/site-copy.json'), 'utf8')) as {
  home: { pillars: { lead: string } };
  pricing: { hero: { lead: string } };
  [key: string]: unknown;
};

function getByPath(obj: unknown, dotPath: string): unknown {
  const parts = dotPath.split('.');
  let cur: unknown = obj;
  for (const part of parts) {
    const k = /^\d+$/.test(part) ? Number(part) : part;
    if (cur == null || typeof cur !== 'object' || !(k in cur)) return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[k];
  }
  return cur;
}

const previewPlugins = NODE_PREVIEW_PLUGINS as unknown as NonNullable<Parameters<typeof esbuild>[0]['plugins']>;
const bundleSite: BundleFn = (options) =>
  esbuild({
    ...options,
    plugins: options.plugins as unknown as NonNullable<Parameters<typeof esbuild>[0]['plugins']>,
  }) as unknown as ReturnType<BundleFn>;

test('copy-editor renders all site pages with valid site-copy.json keys and zero leaks in production mode', async () => {
  const result = await renderEditableSitePages({
    repoRoot: ROOT,
    displayOrigin: 'https://tendriller.dev',
    bundle: bundleSite,
  });

  const allKeys = new Set<string>();
  for (const page of result.pages) {
    const matches = [...page.html.matchAll(/data-copy="([^"]+)"\s+data-copy-raw="/g)].map((m) => m[1]);
    assert.ok(matches.length > 0, `Page ${page.path} should have at least one editable copy slot`);
    for (const key of matches) {
      allKeys.add(key);
      const val = getByPath(SITE_COPY, key);
      assert.equal(typeof val, 'string', `Copy key "${key}" on ${page.path} must map to a string in server/src/site-copy.json`);
    }
  }

  // Verify non-editable production renders emit zero `data-copy` hooks.
  const prodBundle = await esbuild({
    stdin: {
      contents: `
        export { landingPage } from "./server/src/landing.ts";
        export { renderPricingPageHtml, renderSelfHostPageHtml } from "./server/src/billing/routes.ts";
        export { renderStatusPageHtml } from "./server/src/router.ts";
        export { renderReportPageHtml } from "./server/src/abuse/report.ts";
      `,
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: previewPlugins,
  });
  const prod = (await import('data:text/javascript;base64,' + Buffer.from(present(prodBundle.outputFiles)[0].text).toString('base64'))) as ProdSiteExports;
  const pages: [string, string][] = [
    ['landing', prod.landingPage('https://tendriller.dev')],
    ['pricing', prod.renderPricingPageHtml()],
    ['self-host', prod.renderSelfHostPageHtml('https://tendriller.dev')],
    ['status', prod.renderStatusPageHtml()],
    ['report', prod.renderReportPageHtml()],
  ];
  for (const [name, html] of pages) {
    assert.equal(html.includes('data-copy='), false, `Production ${name} HTML must not emit data-copy attributes`);
  }
  // Cleared optional lead strings (e.g. home.pillars.lead, pricing.hero.lead) must not leave empty <p> tags in production.
  if (!SITE_COPY.home.pillars.lead.trim()) {
    assert.equal(prod.landingPage('https://tendriller.dev').includes('<p></p>'), false, 'Production landing HTML must omit empty pillars.lead <p>');
  }
  if (!SITE_COPY.pricing.hero.lead.trim()) {
    assert.equal(prod.renderPricingPageHtml().includes('<p class="lead"></p>'), false, 'Production pricing HTML must omit empty hero.lead <p>');
  }
});

test('copy-editor page log handles putEdit, undoEdit, submitBatch, and markApplied', { timeout: 30_000 }, async (t: TestContext) => {
  const host = pageLogHost();
  t.after(() => host.close());
  const session = pageClient(await host.open({ imports, topics, definition }), definition);
  {
    const op1 = await session.command('putEdit', {
      key: 'home.hero.title',
      before: 'A face for your agent',
      after: 'A live face for your agent',
    }, { operationId: 'op-1' });
    assert.equal((await op1.materialized()).outcome, 'accepted');

    const op2 = await session.command('putEdit', {
      key: 'pricing.hero.title',
      before: 'Grow with your agent',
      after: 'Scale with your agent',
    }, { operationId: 'op-2' });
    assert.equal((await op2.materialized()).outcome, 'accepted');

    const op3 = await session.command('undoEdit', {
      key: 'pricing.hero.title',
    }, { operationId: 'op-3' });
    assert.equal((await op3.materialized()).outcome, 'accepted');

    let snap = (await session.query('state', null)).value as CopyEditorState;
    assert.equal(snap.edits.length, 1);
    assert.equal(snap.edits[0].key, 'home.hero.title');
    assert.equal(snap.edits[0].after, 'A live face for your agent');

    const live = createLiveView(session, view => deriveCopyState(view as unknown as Parameters<typeof deriveCopyState>[0]));
    try {
      const lvSnap = await live.ready();
      assert.equal((lvSnap.value as CopyEditorState).edits.length, 1);
    } finally {
      live.close();
    }

    const op4 = await session.command('submitBatch', {
      batchId: 'batch_1',
      page: '/',
      note: 'Tighten hero',
      edits: [{ key: 'home.hero.title', before: 'A face for your agent', after: 'A live face for your agent' }],
    }, { operationId: 'op-4' });
    assert.equal((await op4.materialized()).outcome, 'accepted');

    snap = (await session.query('state', null)).value as CopyEditorState;
    assert.equal(snap.edits.length, 0);
    assert.equal(snap.submitted.length, 1);
    assert.equal(snap.batches.length, 1);
    assert.equal(snap.batches[0].batchId, 'batch_1');

    const op5 = await session.command('markApplied', {
      batchId: 'batch_1',
      keys: ['home.hero.title'],
    }, { operationId: 'op-5' });
    assert.equal((await op5.materialized()).outcome, 'accepted');

    snap = (await session.query('state', null)).value as CopyEditorState;
    assert.equal(snap.submitted.length, 0);
    assert.equal(snap.batches.length, 1);
  }
});

test('copy-editor source watcher filters files, computes stable fingerprint, and gates republish on passing validation', async () => {
  const fp1 = await computeCopyEditorFingerprint({ repoRoot: ROOT, bundle: bundleSite });
  const fp2 = await computeCopyEditorFingerprint({ repoRoot: ROOT, bundle: bundleSite });
  assert.match(fp1, /^[a-f0-9]{64}$/);
  assert.equal(fp1, fp2);

  // 1. Coalesces rapid bursts and publishes once when validation passes.
  let currentFp = 'hash-v2';
  let publishedFp = 'hash-v1';
  let verifyCalls = 0;
  let publishCalls = 0;
  let shouldFailVerify = false;
  let shouldFailBundle = false;
  const logs: string[] = [];

  const ctrl = createDebouncedRepublisher({
    debounceMs: 40,
    computeFingerprint: async () => {
      if (shouldFailBundle) throw new Error('syntax error in keys.ts');
      return currentFp;
    },
    readPublishedFingerprint: () => publishedFp,
    writePublishedFingerprint: (h: string) => { publishedFp = h; },
    verify: async () => {
      verifyCalls += 1;
      if (shouldFailVerify) throw new Error('copy-editor test failed');
    },
    publish: async () => {
      publishCalls += 1;
      return { receipt: { version: publishCalls + 1, publicationId: `pub-${publishCalls}` } };
    },
    log: (m: string) => logs.push(m),
  });

  try {
    ctrl.notify('server/src/accounts/keys.ts');
    ctrl.notify('server/src/accounts/keys.ts');
    ctrl.notify('server/src/site-copy.json');
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(verifyCalls, 1);
    assert.equal(publishCalls, 1);
    assert.equal(publishedFp, 'hash-v2');

    // 2. Unchanged fingerprint (e.g. external --apply --republish or unrelated edit) skips verify & publish.
    ctrl.notify('server/src/unrelated.ts');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(verifyCalls, 1);
    assert.equal(publishCalls, 1);

    // 3. Failing bundle or failing validation never publishes; subsequent fix publishes cleanly.
    currentFp = 'hash-v3-broken';
    shouldFailBundle = true;
    ctrl.notify('server/src/accounts/keys.ts');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(verifyCalls, 1);
    assert.equal(publishCalls, 1);
    assert.equal(publishedFp, 'hash-v2');

    shouldFailBundle = false;
    shouldFailVerify = true;
    ctrl.notify('server/src/accounts/keys.ts');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(verifyCalls, 2);
    assert.equal(publishCalls, 1);
    assert.equal(publishedFp, 'hash-v2');

    // Same broken hash again doesn't re-spam verify.
    ctrl.notify('server/src/accounts/keys.ts');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(verifyCalls, 2);
    assert.equal(publishCalls, 1);

    // Fix the code -> new hash passes verify and publishes!
    currentFp = 'hash-v3-fixed';
    shouldFailVerify = false;
    ctrl.notify('server/src/accounts/keys.ts');
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(verifyCalls, 3);
    assert.equal(publishCalls, 2);
    assert.equal(publishedFp, 'hash-v3-fixed');
  } finally {
    ctrl.close();
  }

  // 4. Mid-publish change triggers a single trailing pass after the in-flight publish completes.
  let releaseFirstPublish!: () => void;
  const firstPublishStarted = new Promise<void>((resolveStart) => {
    releaseFirstPublish = resolveStart;
  });
  let finishFirstPublish!: () => void;
  const firstPublishBlocker = new Promise<void>((resolveFinish) => {
    finishFirstPublish = resolveFinish;
  });
  let trailingFp = 'hash-a';
  let trailingPublished = 'hash-0';
  let trailingPublishes = 0;

  const ctrl2 = createDebouncedRepublisher({
    debounceMs: 30,
    computeFingerprint: async () => trailingFp,
    readPublishedFingerprint: () => trailingPublished,
    writePublishedFingerprint: (h: string) => { trailingPublished = h; },
    verify: async () => {},
    publish: async () => {
      trailingPublishes += 1;
      if (trailingPublishes === 1) {
        releaseFirstPublish();
        await firstPublishBlocker;
      }
      return { receipt: { version: trailingPublishes } };
    },
  });

  try {
    ctrl2.notify('first');
    await firstPublishStarted;
    trailingFp = 'hash-b';
    ctrl2.notify('second-during-publish');
    finishFirstPublish();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(trailingPublishes, 2);
    assert.equal(trailingPublished, 'hash-b');
  } finally {
    ctrl2.close();
  }
});
