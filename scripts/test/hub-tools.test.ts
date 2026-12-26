// Composable Repo Tools on a private Hub page log (`hub-tools.ts` + `project-hub.ts` tools
// catalog + `.tendriller/tools/copy-editor/reducer.ts`):
// - The tool's reducer on `tool/copy-editor`, a topic of the page's encrypted group (a page log
//   fixes its topics when it is created, so the Hub declares the tool topic then)
// - Deduplicated encrypted CAS asset trees (`publishAssetTree` / `mountAssetTree`) + SHA-256 guard
// - Atomic multi-topic `submitAndNotify` (`tool/copy-editor` + `agent/message`) + selective `@handle` wakeup
// - A second device (an agent) reads `hub`, `tool/copy-editor`, `agent/message` and the encrypted CAS trees.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineApplication } from '@chronolog/peer-session';
import { shouldAgentRespond } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import {
  createToolSessionBridge,
  loadToolModule,
  mountAssetTree,
  publishAssetTree,
} from '../../docs/tutorial/shared/helpers/hub-tools.ts';
import { actions as copyEditorActions } from '../../.tendriller/tools/copy-editor/actions.ts';
import {
  createProjectHub,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
} from '../../docs/tutorial/shared/helpers/project-hub.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const definition = defineApplication({
  id: 'project-hub-tools-test',
  version: '1',
  commands: projectHubCommands,
  queries: projectHubQueries,
});

interface PendingOp {
  materialized(options?: { signal?: AbortSignal }): Promise<{ outcome: string; rejectionCode?: string }>;
}

/** The copy-editor reducer's state, as far as this test reads it. */
interface CopyEditorToolState {
  batches: Array<{ batchId: string; applied?: boolean; edits: Array<{ after: string }> }>;
  edits: unknown[];
  submitted: Array<{ key: string; batchId: string }>;
  preview: { manifestRef: string; treeId: string; pages: Array<{ id: string; path: string }> };
}

const settle = async (submitted: unknown) => {
  const op = submitted as PendingOp;
  const res = await op.materialized({ signal: AbortSignal.timeout(15_000) });
  assert.equal(res.outcome, 'accepted', `expected accepted op, got ${res.outcome} (${res.rejectionCode ?? 'ok'})`);
  return res;
};

test('a private Hub page log runs the copy-editor tool reducer, CAS asset trees, atomic submitAndNotify, and a second device reads it all', { timeout: 120_000 }, async t => {
  // 1. The Hub's page log, with `tool/copy-editor` bound to `.tendriller/tools/copy-editor/reducer.ts`
  // in the page's encrypted group, beside the Hub's own topics
  const reducerSource = stripTypeScriptTypes(
    await readFile(join(REPO_ROOT, '.tendriller/tools/copy-editor/reducer.ts'), 'utf8'),
    { mode: 'strip' },
  );
  const imports = { ...projectHubImports, 'app/tool/copy-editor': reducerSource };
  const topics = { ...projectHubTopics, 'tool/copy-editor': { module: 'app/tool/copy-editor' } };
  const host = pageLogHost();
  t.after(() => host.close());
  const pageA = await host.open({ imports, topics, definition });
  const sessA = pageClient(pageA, definition);
  const hubA = createProjectHub(sessA);
  assert.equal(pageA.app.groupOfTopic('tool/copy-editor'), pageA.app.groupOfTopic('hub'), 'the tool topic is under the page key');
  assert.ok(pageA.app.groupOfTopic('tool/copy-editor'));

  // 2. Publish a deduplicated encrypted preview asset tree to CAS and mount/verify it.
  const htmlHome = '<!doctype html><html><body><h1 data-copy="hero.title">Build local-first apps</h1></body></html>';
  const htmlPricing = '<!doctype html><html><body><h1 data-copy="pricing.title">Simple plans</h1></body></html>';
  const uploaded = await publishAssetTree(sessA, [
    { path: 'pages/home.html', bytes: htmlHome, type: 'text/html; charset=utf-8' },
    { path: 'pages/pricing.html', bytes: htmlPricing, type: 'text/html; charset=utf-8' },
    { path: 'pages/brand/logo.svg', bytes: '<svg xmlns="http://www.w3.org/2000/svg"></svg>', type: 'image/svg+xml' },
  ]);
  assert.equal(uploaded.fileCount, 3);
  assert.match(uploaded.treeId, /^[0-9a-f]{64}$/);

  const mountedA = await mountAssetTree(sessA, uploaded.manifestRef);
  assert.equal(await mountedA.readText('pages/home.html'), htmlHome);
  assert.equal(await mountedA.readText('pages/pricing.html'), htmlPricing);
  assert.equal(mountedA.list().length, 3);
  await mountedA.unmount();

  // 3. Register the tool in Hub SQLite catalog + pin to a session + verify FTS5 consistency.
  await settle(await hubA.sessions.upsert('s-copy', {
    handle: 'copy-pilot', harness: 'claude-code', title: 'Landing copy refresh', state: 'active',
  }));
  await settle(await hubA.tools.upsert('copy-editor', {
    title: 'Site Copy Editor',
    description: 'Live inline site copy editing over encrypted CAS previews.',
    icon: '✏️',
    kind: 'editor',
    topic: 'tool/copy-editor',
    previewRef: uploaded.manifestRef,
    previewMeta: { treeId: uploaded.treeId, pageCount: 2, gitSha: 'abc1234' },
    sessionId: 's-copy',
    status: 'ready',
  }));

  const viewA = await hubA.view();
  assert.equal(viewA.tools.length, 1);
  assert.equal(viewA.tools[0].id, 'copy-editor');
  assert.equal(viewA.tools[0].sessionId, 's-copy');
  const search = await hubA.search('Copy Editor') as { hits?: Array<{ kind?: string; id?: string }> };
  assert.equal((search.hits ?? []).some(h => h.kind === 'tool' && h.id === 'copy-editor'), true);
  const auditA = await hubA.audit() as { ftsCount?: number; ftsMapCount?: number };
  assert.equal(auditA.ftsCount, auditA.ftsMapCount, 'FTS5 rowid map stays in sync with tools table');

  // 4. Use `createToolSessionBridge` to set preview, record an inline edit, and atomically
  //    `submitAndNotify` a batch to `tool/copy-editor` + `agent/message` waking ONLY `@copy-pilot`!
  const bridge = createToolSessionBridge(sessA, {
    toolId: 'copy-editor',
    topic: 'tool/copy-editor',
    defaultRoom: 'main',
    defaultTargetHandle: 'copy-pilot',
  });

  await settle(await bridge.submit({
    command: 'setPreview',
    arguments: {
      manifestRef: uploaded.manifestRef,
      treeId: uploaded.treeId,
      gitSha: 'abc1234',
      pages: [
        { id: 'home', title: 'Home', group: 'Public', path: 'pages/home.html' },
        { id: 'pricing', title: 'Pricing', group: 'Public', path: 'pages/pricing.html' },
      ],
    },
  }));

  await settle(await bridge.submit({
    command: 'putEdit',
    arguments: {
      key: 'hero.title',
      before: 'Build local-first apps',
      after: 'Ship collaborative local-first apps',
      pageId: 'home',
    },
  }));

  const atomicOp = await bridge.submitAndNotify(
    {
      command: 'submitBatch',
      arguments: {
        batchId: 'batch-1',
        page: 'home',
        note: 'Punchier homepage hero headline',
        edits: [{ key: 'hero.title', before: 'Build local-first apps', after: 'Ship collaborative local-first apps' }],
      },
    },
    {
      room: 'main',
      toHandles: ['copy-pilot'],
      text: 'Submitted 1 site copy edit for `@copy-pilot` — [Open Site Copy Editor](#/tools/copy-editor)',
      data: {
        kind: 'tool.submit',
        toolId: 'copy-editor',
        title: 'Site Copy Editor · 1 edit',
        summary: 'Punchier homepage hero headline',
        deepLink: '#/tools/copy-editor?batch=batch-1',
        batchId: 'batch-1',
      },
    },
  );
  await settle(atomicOp);

  const toolStateA = await bridge.query() as CopyEditorToolState;
  assert.equal(toolStateA.batches.length, 1);
  assert.equal(toolStateA.batches[0].batchId, 'batch-1');
  assert.equal(toolStateA.batches[0].edits[0].after, 'Ship collaborative local-first apps');
  assert.equal(toolStateA.edits.length, 0, 'pending edits cleared into submitted batch');
  assert.equal(toolStateA.submitted.length, 1);
  assert.equal(toolStateA.submitted[0].key, 'hero.title');
  assert.equal(toolStateA.submitted[0].batchId, 'batch-1');

  // Verify selective `@handle` wakeup isolation: `@copy-pilot` wakes; `@codex-review` does NOT.
  const feedA = (await sessA.query('agentFeed')).value as { messages?: Array<{ data?: string; toHandles?: string[] }> } | null;
  const notif = (feedA?.messages ?? []).find(m => {
    const parsed = typeof m.data === 'string'
      ? (() => { try { return JSON.parse(m.data) as { kind?: string }; } catch { return null; } })()
      : null;
    return parsed?.kind === 'tool.submit';
  });
  assert.ok(notif, 'atomic tool.submit chat message present in main room');
  assert.deepEqual(notif.toHandles, ['copy-pilot']);
  const agentKey = 'b'.repeat(3904);
  assert.equal(shouldAgentRespond(notif, { selfPublicKey: agentKey, selfHandle: 'copy-pilot' }), true);
  assert.equal(shouldAgentRespond(notif, { selfPublicKey: agentKey, selfHandle: 'codex-review' }), false);

  // 5. A second device (an agent account) joins and reads hub, tool/copy-editor, chat & preview tree
  const pageB = await host.open({ account: 'agent:copy', imports, topics, definition });
  const sessB = pageClient(pageB, definition);
  await host.syncAll();

  const hubB = createProjectHub(sessB);
  const viewB = await hubB.view();
  assert.equal(viewB.tools.length, 1);
  assert.equal(viewB.tools[0].id, 'copy-editor');
  const publisherView = await hubA.tools.upsert('copy-editor', { facetModule: 'facets/editor.mjs' });
  assert.equal((await (publisherView as PendingOp).materialized()).outcome, 'accepted');
  await host.syncAll();
  assert.equal((await hubB.view()).tools[0].executableApproved, true);

  const writerUpdate = await hubB.tools.upsert('copy-editor', { facetModule: 'facets/alternate.mjs' });
  const denied = await (writerUpdate as PendingOp).materialized();
  assert.equal(denied.outcome, 'rejected');
  assert.equal(denied.rejectionCode, 'tool_publisher_required');
  assert.equal((await hubB.view()).tools[0].facetModule, 'facets/editor.mjs');

  const rvB = await sessB.readView();
  let toolStateB: CopyEditorToolState;
  try { toolStateB = await rvB.query('tool/copy-editor', null) as CopyEditorToolState; }
  finally { await rvB.release?.(); }
  assert.equal(toolStateB.batches.length, 1);
  assert.equal(toolStateB.batches[0].batchId, 'batch-1');
  assert.equal(toolStateB.preview.pages.length, 2);

  // The agent marks the batch applied with its own key; the owner's device reads it
  const markOp = await sessB.submit({
    updates: [{ topic: 'tool/copy-editor', input: { command: 'markApplied', arguments: { batchId: 'batch-1', keys: ['hero.title'] } } }],
  });
  await settle(markOp);
  await host.syncAll();

  const finalStateA = await bridge.query() as CopyEditorToolState;
  assert.equal(finalStateA.batches[0].applied, true);

  // The second device verifies and loads the publisher-approved tool via `loadToolModule` against the real page-log revision, with no write of its own unsent.
  const loadedFacet = await loadToolModule(sessB, (await hubB.view()).tools[0], {
    runtime: {
      publication: {
        assetUrl(path: string) {
          assert.equal(path, 'facets/editor.mjs');
          return 'data:text/javascript,export function mount(){return "loaded-from-real-log";}';
        },
      },
    },
  });
  try {
    assert.equal(loadedFacet.source, 'publication');
    // deliberately invalid tool module (mount takes nothing and returns text)
    assert.equal((loadedFacet.mod as unknown as { mount(): string }).mount(), 'loaded-from-real-log');
    assert.equal(loadedFacet.tool.executableApproved, true);
  } finally {
    loadedFacet.dispose();
  }

  // The agent's device mounts and SHA-256-verifies the encrypted preview asset tree from CAS
  const mountedB = await mountAssetTree(sessB, toolStateB.preview.manifestRef);
  assert.equal(await mountedB.readText('pages/home.html'), htmlHome);
  await mountedB.unmount();

  // Exercise the real `.tendriller/tools/copy-editor/actions.ts` `rebuild_preview` action end-to-end
  // so renames in `scripts/copy-editor-app/` (like `site-preview.mjs`) cannot silently break the tool.
  const rebuilt = await copyEditorActions.rebuild_preview({
    hub: hubA,
    repoRoot: REPO_ROOT,
    machine: { id: 'runner-' + '1'.repeat(64) + '-' + '2'.repeat(32) },
    publishAssetTree: async (files: Array<{ path: string; bytes: string | Buffer; type?: string }>) =>
      (await publishAssetTree(sessA, files)) as unknown as Awaited<ReturnType<Parameters<typeof copyEditorActions.rebuild_preview>[0]['publishAssetTree']>>,
    submitTopic: async input => settle(await bridge.submit(input)),
    queryTopic: async () => (await bridge.query()) as Awaited<ReturnType<Parameters<typeof copyEditorActions.rebuild_preview>[0]['queryTopic']>>,
    payload: {},
  });
  assert.match(rebuilt.treeId, /^[0-9a-f]{64}$/);
  const rebuiltState = await bridge.query() as CopyEditorToolState;
  assert.equal(rebuiltState.preview.treeId, rebuilt.treeId);
  assert.ok(rebuiltState.preview.pages.some(p => p.id === 'home' && p.path === 'pages/home.html'));
  const rebuiltMount = await mountAssetTree(sessA, rebuiltState.preview.manifestRef);
  try {
    const homeHtml = await rebuiltMount.readText('pages/home.html');
    assert.ok(homeHtml && homeHtml.includes('data-copy="home.hero.title"'), 'rebuilt home.html must contain editable home copy slots');
  } finally {
    await rebuiltMount.unmount();
  }
});

test('mountAssetTree rejects tampered CAS bytes via SHA-256 integrity check', async () => {
  const manifest = {
    format: 'tendril-asset-tree/v1',
    id: 'a'.repeat(64),
    files: {
      'pages/home.html': { ref: 'ref-home', sha256: '0'.repeat(64), type: 'text/html', bytes: 5 },
    },
  };
  const fakeSession = {
    content: {
      put: async () => assert.fail('a mount only reads'),
      async get(ref: string) {
        if (ref === 'ref-manifest') return new TextEncoder().encode(JSON.stringify(manifest));
        return new TextEncoder().encode('hello');
      },
    },
  };
  await assert.rejects(
    () => mountAssetTree(fakeSession, 'ref-manifest'),
    /ASSET_TREE_HASH_MISMATCH:pages\/home\.html/,
  );
});

test('mountAssetTree retries transient CONTENT_CACHE_CONTENTION without failing preview load', async () => {
  const html = '<h1>Home</h1>';
  const manifest = {
    format: 'tendril-asset-tree/v1',
    id: 'b'.repeat(64),
    files: {
      'pages/home.html': { ref: 'ref-home', type: 'text/html', bytes: html.length },
    },
  };
  let attempts = 0;
  const fakeSession = {
    content: {
      put: async () => assert.fail('a mount only reads'),
      async get(ref: string) {
        if (ref === 'ref-manifest') return new TextEncoder().encode(JSON.stringify(manifest));
        attempts++;
        if (attempts <= 2) throw new Error('CONTENT_CACHE_CONTENTION');
        return new TextEncoder().encode(html);
      },
    },
  };
  const mounted = await mountAssetTree(fakeSession, 'ref-manifest', { verifyHashes: false, preferServiceWorker: false });
  try {
    assert.equal(attempts, 3);
    assert.equal(mounted.readText('pages/home.html'), html);
  } finally {
    mounted.unmount();
  }
});
