// End-to-end encrypted Chronolog tests for Composable Repo Tools (`hub-tools.mjs` +
// `project-hub.mjs` tools catalog + `.tendriller/tools/copy-editor/reducer.mjs`):
// - Dynamic encrypted reducer binding onto `tool/copy-editor` (zero edits to hub domain.mjs,
//   never leaking into public `$reducers`)
// - Deduplicated encrypted CAS asset trees (`publishAssetTree` / `mountAssetTree`) + SHA-256 guard
// - Atomic multi-topic `submitAndNotify` (`tool/copy-editor` + `agent/message`) + selective `@handle` wakeup
// - Full cold-peer convergence across `hub`, `tool/copy-editor`, `agent/message`, and encrypted CAS trees.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as p from '@chronolog/peer-session';
import { openNativeDevice } from '@chronolog/peer-session/native';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { shouldAgentRespond } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import {
  createToolSessionBridge,
  mountAssetTree,
  publishAssetTree,
} from '../../docs/tutorial/shared/helpers/hub-tools.mjs';
import {
  createProjectHub,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
} from '../../docs/tutorial/shared/helpers/project-hub.mjs';
import { publishReducers } from '../../tools/cli/lib/reducer-publish.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const pipe = agentPipe({ module: 'app/hub-events' });
const definition = p.defineApplication({
  id: 'project-hub-tools-test',
  version: '1',
  commands: { ...projectHubCommands, ...pipe.commands },
  queries: { ...projectHubQueries, ...pipe.queries },
});

const settle = async op => {
  const res = await op.materialized({ signal: AbortSignal.timeout(15_000) });
  assert.equal(res.outcome, 'accepted', `expected accepted op, got ${res.outcome} (${res.rejectionCode ?? 'ok'})`);
  return res;
};

async function syncAll(from, to) {
  const facts = await from.exportFacts({ afterOperationIds: [] });
  const cas = await from.exportCas?.();
  if (cas?.nodes?.length) await to.mergeCas?.(cas.nodes);
  await to.mergeFacts(facts);
}

test('encrypted privateLog hub dynamically binds .tendriller/tools/copy-editor reducer, CAS asset trees, atomic submitAndNotify, and converges on a cold peer', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hub-tools-'));
  const devA = await openNativeDevice({ path: join(dir, 'a.sqlite'), create: true });
  const devB = await openNativeDevice({ path: join(dir, 'b.sqlite'), create: true });
  let sessA;
  let sessB;
  t.after(async () => {
    try { if (sessA) await sessA.close(); else await devA.close(); } catch {}
    try { if (sessB) await sessB.close(); else await devB.close(); } catch {}
    await rm(dir, { recursive: true, force: true });
  });

  const creator = {
    publicKey: devA.identity.publicKey,
    wrapKey: devA.wrapKey?.publicKey,
    reader: true, writer: true, administrator: true, publisher: true,
    accountId: 'acct-human',
  };
  const memberB = {
    publicKey: devB.identity.publicKey,
    wrapKey: devB.wrapKey?.publicKey,
    reader: true, writer: true, administrator: false, publisher: false,
    subject: 'agent',
  };
  const created = await p.createLogGenesis({
    creator,
    members: [memberB],
    privateLog: true,
    imports: projectHubImports,
    topics: projectHubTopics,
  });

  sessA = await p.createApplicationSession({
    device: devA,
    definition,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  });
  const hubA = createProjectHub(sessA);

  // 1. Dynamically publish `.tendriller/tools/copy-editor/reducer.mjs` onto `tool/copy-editor`.
  // On a private log, `publishReducers` MUST keep `tool/copy-editor` off public `$reducers`!
  const reducerSource = await readFile(join(REPO_ROOT, '.tendriller/tools/copy-editor/reducer.mjs'), 'utf8');
  const pubOp = await publishReducers(sessA, {
    sources: { 'app/tool/copy-editor': reducerSource },
    topics: { 'tool/copy-editor': { module: 'app/tool/copy-editor' } },
  });
  await settle(pubOp);

  const publicReducers = await sessA.topic('$reducers');
  assert.equal(Boolean(publicReducers?.topics?.['tool/copy-editor']), false, 'private tool topic must NOT leak into public $reducers');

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
  const search = await hubA.search('Copy Editor');
  assert.equal((search.hits ?? []).some(h => h.kind === 'tool' && h.id === 'copy-editor'), true);
  const auditA = await hubA.audit();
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
    action: 'setPreview',
    manifestRef: uploaded.manifestRef,
    treeId: uploaded.treeId,
    gitSha: 'abc1234',
    pages: [
      { id: 'home', title: 'Home', group: 'Public', path: 'pages/home.html' },
      { id: 'pricing', title: 'Pricing', group: 'Public', path: 'pages/pricing.html' },
    ],
  }));

  await settle(await bridge.submit({
    action: 'putEdit',
    key: 'hero.title',
    before: 'Build local-first apps',
    after: 'Ship collaborative local-first apps',
    pageId: 'home',
  }));

  const atomicOp = await bridge.submitAndNotify(
    {
      action: 'submitBatch',
      batchId: 'batch-1',
      page: 'home',
      note: 'Punchier homepage hero headline',
      edits: [{ key: 'hero.title', before: 'Build local-first apps', after: 'Ship collaborative local-first apps' }],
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

  const toolStateA = await bridge.query();
  assert.equal(toolStateA.batches.length, 1);
  assert.equal(toolStateA.batches[0].batchId, 'batch-1');
  assert.equal(toolStateA.batches[0].edits[0].after, 'Ship collaborative local-first apps');
  assert.equal(toolStateA.edits.length, 0, 'pending edits cleared into submitted batch');
  assert.equal(toolStateA.submitted.length, 1);
  assert.equal(toolStateA.submitted[0].key, 'hero.title');
  assert.equal(toolStateA.submitted[0].batchId, 'batch-1');

  // Verify selective `@handle` wakeup isolation: `@copy-pilot` wakes; `@codex-review` does NOT.
  const feedA = (await sessA.query('agentFeed')).value;
  const notif = (feedA?.messages ?? []).find(m => {
    const parsed = typeof m.data === 'string' ? (() => { try { return JSON.parse(m.data); } catch { return null; } })() : m.data;
    return parsed?.kind === 'tool.submit';
  });
  assert.ok(notif, 'atomic tool.submit chat message present in main room');
  assert.deepEqual(notif.toHandles, ['copy-pilot']);
  assert.equal(shouldAgentRespond(notif, { selfPublicKey: devB.identity.publicKey, selfHandle: 'copy-pilot' }), true);
  assert.equal(shouldAgentRespond(notif, { selfPublicKey: devB.identity.publicKey, selfHandle: 'codex-review' }), false);

  // 5. Cold peer B adopts all facts + CAS and converges identically on hub, tool/copy-editor, chat & preview tree!
  sessB = await p.createApplicationSession({
    device: devB,
    definition,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  });
  await syncAll(sessA, sessB);

  const hubB = createProjectHub(sessB);
  const viewB = await hubB.view();
  assert.equal(viewB.tools.length, 1);
  assert.equal(viewB.tools[0].id, 'copy-editor');
  const publisherView = await hubA.tools.upsert('copy-editor', { facetModule: 'facets/editor.mjs' });
  assert.equal((await publisherView.materialized()).outcome, 'accepted');
  await syncAll(sessA, sessB);
  assert.equal((await hubB.view()).tools[0].executableApproved, true);

  const writerUpdate = await hubB.tools.upsert('copy-editor', { facetModule: 'facets/alternate.mjs' });
  const denied = await writerUpdate.materialized();
  assert.equal(denied.outcome, 'rejected');
  assert.equal(denied.rejectionCode, 'tool_publisher_required');
  assert.equal((await hubB.view()).tools[0].facetModule, 'facets/editor.mjs');


  const rvB = await sessB.readView();
  let toolStateB;
  try { toolStateB = await rvB.query('tool/copy-editor', null); }
  finally { await rvB.release?.(); }
  assert.equal(toolStateB.batches.length, 1);
  assert.equal(toolStateB.batches[0].batchId, 'batch-1');
  assert.equal(toolStateB.preview.pages.length, 2);

  // Cold peer B marks the batch applied via its own agent key -> converges back on peer A!
  const markOp = await sessB.submit({
    updates: [{ topic: 'tool/copy-editor', input: { action: 'markApplied', batchId: 'batch-1', keys: ['hero.title'] } }],
  });
  await settle(markOp);
  await syncAll(sessB, sessA);

  const finalStateA = await bridge.query();
  assert.equal(finalStateA.batches[0].applied, true);

  // Cold peer B can also mount and SHA-256-verify the encrypted preview asset tree from CAS!
  const mountedB = await mountAssetTree(sessB, toolStateB.preview.manifestRef);
  assert.equal(await mountedB.readText('pages/home.html'), htmlHome);
  await mountedB.unmount();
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
      async get(ref) {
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
