import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';
import type { Fake } from '../helpers/fake.ts';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's. */
type FakeRuntime = Fake<NonNullable<Window['tendril']>>;

interface HubWindow extends Window {
  tendrilReady?: boolean;
  __hubNavSentinel?: string;
  __tendrilTunnelMode?: 'bridge' | 'direct';
  fixture: {
    calls: Array<{
      name: string;
      input: {
        decision?: string;
        messageOperationId?: string;
        id?: string;
        done?: boolean;
        kind?: string;
        toHandles?: string[];
        to?: string[];
        text?: string;
      };
      updates: Array<{
        topic: string;
        input?: {
          command?: string;
          arguments?: { toHandles?: string[] };
        };
      }>;
      options: { operationId: string };
    }>;
    raw: Record<string, unknown>;
    changed: () => void;
    setPendingOperations: (count: number) => void;
    failMessage: (mode: string) => void;
    delaySearch: (query: string, ms: number) => void;
    finishedSearches: string[];
    burstUpdate: (i: number | string) => void;
    emitMachineSignal: (payload: Record<string, unknown>, ttlMs?: number) => void;
    emitOtherSignal: (payload: Record<string, unknown>) => void;
    emitTunnelAnnounce: (payload: Record<string, unknown>, ttlMs?: number) => void;
  };
}

// Real browser E2E suite for the flagship Project Command Center template
// (`docs/tutorial/templates/project-hub`) in headless Chromium at desktop and phone widths:
// - Unified multi-device human identity (`accountId`), teammate attribution, and `@handle` agents
// - Multi-channel isolation (`#main`, `#session-*`, collapsed `#agents` backchannel)
// - Selective `@handle` wake target pills & clickable Markdown intra-SPA deep links
// - Draft & focus preservation under 20 concurrent background agent update bursts
// - Branch-safe SPA routing (`#~review-42/...`) & Back/Forward with zero reload
// - On-demand `hubPlan` rendering, live ephemeral `hub/machine` signals, decisions, milestones,
//   orphaned worktree filtering, live FTS5 search, and human-authorized host-action dialogs.
//
// Run: node --test scripts/test/browser/project-hub.test.ts
const root = fileURLToPath(new URL('../../../', import.meta.url));
const sessionPkg = root + 'node_modules/@chronolog/peer-session/index.mjs';

async function bundles() {
  const copyEditorViewBuild = await build({
    entryPoints: [root + '.tendriller/tools/copy-editor/view.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
  });
  const copyEditorViewText = copyEditorViewBuild.outputFiles[0].text;
  const copyEditorViewSha = createHash('sha256').update(copyEditorViewBuild.outputFiles[0].contents).digest('hex');

  const sampleHomeHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
body{margin:0;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif;background:#faf8f4;color:#141817;padding:36px 32px}
.hero{max-width:680px;margin:0 auto;display:grid;gap:14px}
.eyebrow{font-size:12px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#1a5648}
h1{margin:0;font-size:38px;line-height:1.12;letter-spacing:-.02em}
p{margin:0;color:#4f5954;font-size:17px}
.cta{display:inline-flex;align-items:center;padding:10px 18px;border-radius:10px;background:#1a5648;color:#fff;font-weight:650;width:fit-content}
</style></head><body><section class="hero">
<span class="eyebrow" data-copy="home.hero.eyebrow">Local-first agent canvas</span>
<h1 data-copy="home.hero.title">A face for your agent</h1>
<p data-copy="home.hero.lead">Your agent launches and reshapes a live page with your input. Talk to it on your phone, laptop or tablet.</p>
<span class="cta" data-copy="home.hero.ctaPrimary">Try it with your agent</span>
</section></body></html>`;
  const sampleHomeSha = createHash('sha256').update(sampleHomeHtml).digest('hex');
  const sampleTreeId = createHash('sha256').update(`tendril-asset-tree/v1\npages/home.html:${sampleHomeSha}`).digest('hex');
  const sampleManifest = {
    format: 'tendril-asset-tree/v1',
    id: sampleTreeId,
    files: {
      'pages/home.html': { ref: { cas: 'home-html' }, sha256: sampleHomeSha, type: 'text/html; charset=utf-8', bytes: Buffer.byteLength(sampleHomeHtml) },
    },
  };

  const page = await build({
    entryPoints: [root + 'docs/tutorial/templates/project-hub/page.ts'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    plugins: [{
      name: 'project-hub-fixture',
      setup(builder) {
        builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|tunnel|home-link|upstream)$/ }, args => ({
          path: root + (args.path.endsWith('/tunnel') || args.path.endsWith('/upstream') ? `session/${args.path.split('/').at(-1)}.ts` : 'dist/sdk/session/' + args.path.split('/').at(-1) + '.mjs'),
        }));
        builder.onResolve({ filter: /^@tendriller\/kit(\/.*)?$/ }, args => {
          const sub = args.path.slice('@tendriller/kit'.length);
          const mapped = !sub ? 'index.ts' : sub === '/starter-bar' ? 'ui/public-starter-bar.ts' : `${sub.slice(1)}.ts`;
          return { path: root + 'docs/tutorial/shared/' + mapped };
        });
        builder.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, args => ({ path: args.path, namespace: 'fixture' }));
        builder.onResolve({ filter: /^@chronolog\/peer-session(\/browser)?$/ }, args => ({ path: args.path, namespace: 'fixture-session' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture-session' }, () => ({
          resolveDir: root,
          contents: `export * from ${JSON.stringify(sessionPkg)}; export const createApplicationBackend = () => ({});
            export { persistentStorageState, openPictures, profilePictures } from ${JSON.stringify(root + 'node_modules/@chronolog/peer-session/browser.mjs')};`,
        }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          resolveDir: root,
          contents: `
            import { serveLocalTunnel } from ${JSON.stringify(root + 'session/tunnel.ts')};
            import { shapeHubView } from ${JSON.stringify(root + 'docs/tutorial/shared/helpers/programs/project-hub-views.ts')};
            import { definition } from ${JSON.stringify(root + 'docs/tutorial/templates/project-hub/domain.ts')};
            export const publishedPictures = () => new Promise(() => {});
            export async function openBrowserOwner() {
              const meLaptop = '1'.repeat(3904);
              const mePhone = '2'.repeat(3904);
              const teammate = '3'.repeat(3904);
              const agentKey = 'a'.repeat(3904);
              const runnerId = 'runner-' + ${JSON.stringify(createHash('sha256').update('a'.repeat(3904)).digest('hex'))} + '-' + '1'.repeat(32);
              const applicationId = 'c'.repeat(64);
              const now = Date.now();

              const fullPlans = {
                'auth-rfc': '# Per-Page Agent Handles RFC\\n\\nEnforce distinct \\x60@handle\\x60 identities across every connected page.\\n\\n- [x] Reject generic placeholder handles\\n- [ ] Roll out to all standing workspaces\\n\\nSee [Worktrees](#/worktrees) or ping @codex-review.',
                'perf-plan': '# SQLite-CAS Performance Plan\\n\\nUse \\x60hub_fts_map\\x60 for O(log N) FTS5 indexing and ephemeral signals for live host telemetry.',
              };

              const raw = {
                identities: [agentKey, meLaptop, mePhone, teammate],
                meta: [['project', JSON.stringify({ name: 'Tendriller Stack', description: 'Multi-repo coding command center', primaryRepo: 'tendriller' }), 0, now - 120000]],
                repos: [
                  ['tendriller', 'tendriller', '/home/dev/tendriller', 'https://github.com/example/tendriller', 'main', 'primary', null, now - 60000],
                  ['chronolog', 'chronolog', '/home/dev/chronolog', 'https://github.com/example/chronolog', 'main', 'linked', null, now - 60000],
                ],
                machines: [
                  [runnerId, 'devbox-1', 'linux 6.8', 'x64', 28.5, 11200, 32768, 44, '1.12 0.98 0.84', JSON.stringify(['claude-code', 'codex', 'antigravity']), JSON.stringify([{ pid: 4120, name: 'vitest', cpu: 19.2, memMb: 512 }]), 1, now - 5000],
                ],
                activeSessions: [
                  ['s-auth', 'claude-auth', 'claude-code', 'devbox-1', 'tendriller', '/wt/auth', 'feat/auth-handles', 'conv-auth', 'session-auth', 'Per-page agent handles', 'Enforce distinct handles', 'working', 'Running server public tests', null, 0.72, 'active', now - 180000, null, now - 4000, null, 0],
                  ['s-rev', 'codex-review', 'codex', 'devbox-1', 'tendriller', '/wt/review', 'review/hub', null, 'review-hub', 'Hub chaos audit', 'Stress test multi-agent hub', 'working', 'Auditing FTS5 rowid cleanup', null, 0.45, 'active', now - 120000, null, now - 2000, null],
                ],
                archivedSessions: [
                  ['s-old', 'release-pilot', 'antigravity', 'devbox-1', 'chronolog', '/wt/old', 'release/v2', null, 'main', 'Release v2 cut', null, 'ended', 'Done', null, 1, 'ended', now - 900000, now - 400000, now - 400000, 'Tagged and deployed cleanly'],
                ],
                worktrees: [
                  ['wt-1', 'tendriller', runnerId, '/wt/auth', 'feat/auth-handles', 'abc1234', 0, 2, 0, 's-auth', 'claude-auth', 0, null, now - 3000],
                  ['wt-2', 'tendriller', runnerId, '/wt/stale-fix', 'fix/orphaned-branch', 'def5678', 1, 1, 0, null, null, 1, 'Leftover experiment', now - 3000],
                ],
                goals: [
                  ['g-hub', 'Ship Project Command Center', 'One shared Tendril per codebase', 'active', '2026-12-10', 0, now - 60000],
                ],
                milestones: [
                  ['m-1', 'g-hub', 'Multi-agent chat & identity', 1, 'claude-auth', 's-auth', 0, now - 30000],
                  ['m-2', 'g-hub', 'Chaos & Playwright E2E gate', 0, 'codex-review', 's-rev', 1, now - 10000],
                ],
                plans: [
                  ['auth-rfc', 'auth-rfc', 'Per-Page Agent Handles RFC', 'tendriller', 'docs/plans/auth-rfc.md', fullPlans['auth-rfc'].slice(0, 120), fullPlans['auth-rfc'].length, 'approved', 'claude-auth', 's-auth', now - 20000],
                  ['perf-plan', 'perf-plan', 'SQLite-CAS Performance Plan', 'chronolog', 'docs/plans/perf-plan.md', fullPlans['perf-plan'].slice(0, 120), fullPlans['perf-plan'].length, 'active', 'codex-review', 's-rev', now - 15000],
                ],
                channels: [
                  ['main', 'Main', 'main', null, null, 'Primary project room', 0, now - 100000],
                  ['session-auth', 'Per-page handles', 'session', 'tendriller', 's-auth', 'Auth session channel', 0, now - 50000],
                  ['review-hub', 'Hub review', 'review', 'tendriller', 's-rev', 'Cross-harness review', 0, now - 40000],
                  ['agents', 'Agent backchannel', 'agents', null, null, 'Agent-to-agent handoffs', 0, now - 100000],
                ],
                widgets: [
                  ['w-lat', 'Sync latency p95', 'metrics', 's-auth', 'session-auth', JSON.stringify({ items: [{ name: 'hubView p95', value: 16, unit: 'ms', points: [24, 21, 18, 16] }, { name: 'FTS5 search', value: 4, unit: 'ms', points: [9, 6, 5, 4] }] }), now - 10000],
                ],
                tools: [
                  ['copy-editor', 'Site Copy Editor', 'Inline [data-copy] page editor with encrypted CAS previews & atomic agent handoff.', '✏️', 'editor', 'tool/copy-editor', null, JSON.stringify({ cas: 'copy-editor-view' }), ${JSON.stringify(copyEditorViewSha)}, JSON.stringify({ cas: 'copy-preview-manifest' }), JSON.stringify({ treeId: ${JSON.stringify(sampleTreeId)}, pageCount: 1, gitSha: 'abc1234' }), 's-auth', 'main', 'ready', now - 12000, JSON.stringify([null, JSON.stringify({ cas: 'copy-editor-view' }), ${JSON.stringify(copyEditorViewSha)}])],
                ],
                decisions: [
                  ['d-deploy', 'approval', 'Deploy Project Hub to production?', 'All chaos & perf budgets green.', JSON.stringify(['approve', 'deny']), 0, now - 8000, null, null, null, null],
                ],
                hostActions: [],
                events: [
                  ['ev-1', now - 4000, 'test', 'Chaos suite passed across 6 peers', null, 'tendriller', 's-rev', 'codex-review', null, 0, ${JSON.stringify(createHash('sha256').update('a'.repeat(3904)).digest('hex'))}],
                ],
                counts: { archivedSessions: 1, events: 1 },
              };

              const feedMessages = [
                { author: meLaptop, operationId: 'm-1', eventId: 'e-1', atMs: now - 60000, channel: 'chat', room: 'main', to: [], text: 'From my laptop: how is the Handle RFC going?', hopCount: 0, expectReply: true, replyToUser: false },
                { author: mePhone, operationId: 'm-2', eventId: 'e-2', atMs: now - 50000, channel: 'chat', room: 'main', to: [], text: 'Checking in from my phone too!', hopCount: 0, expectReply: true, replyToUser: false },
                { author: teammate, operationId: 'm-3', eventId: 'e-3', atMs: now - 40000, channel: 'chat', room: 'main', to: [], text: 'Looks great from my side.', hopCount: 0, expectReply: true, replyToUser: false },
                { author: agentKey, operationId: 'm-4', eventId: 'e-4', atMs: now - 30000, channel: 'chat', room: 'main', fromHandle: 'claude-auth', to: [], text: 'Updated [Per-Page Agent Handles RFC](#/plans/auth-rfc) and [Sync latency p95](#/widgets/w-lat).', hopCount: 1, expectReply: false, replyToUser: true },
              ];
              const feedActivity = [
                { author: agentKey, operationId: 'a-1', eventId: 'ea-1', atMs: now - 20000, channel: 'agents', room: 'agents', fromHandle: 'claude-auth', to: [], toHandles: ['codex-review'], text: '@codex-review handoff sha abc1234 ready for chaos audit', hopCount: 1, expectReply: true, replyToUser: false },
              ];

              const copyToolState = {
                edits: {},
                submitted: {},
                batches: [],
                preview: {
                  manifestRef: { cas: 'copy-preview-manifest' },
                  treeId: ${JSON.stringify(sampleTreeId)},
                  gitSha: 'abc1234',
                  builtAt: now - 12000,
                  pages: [{ id: 'home', title: 'Home', group: 'Public', path: 'pages/home.html' }],
                },
              };
              const casContent = new Map([
                ['copy-editor-view', new TextEncoder().encode(${JSON.stringify(copyEditorViewText)})],
                ['copy-preview-manifest', new TextEncoder().encode(${JSON.stringify(JSON.stringify(sampleManifest))})],
                ['home-html', new TextEncoder().encode(${JSON.stringify(sampleHomeHtml)})],
              ]);
              const applyCopyToolUpdate = request => {
                if (!request || typeof request.command !== 'string' || !Object.hasOwn(request, 'arguments')) throw Error('invalid tool command envelope');
                const input = request.arguments;
                if (request.command === 'putEdit') {
                  delete copyToolState.submitted[input.key];
                  if (input.after === input.before) delete copyToolState.edits[input.key];
                  else copyToolState.edits[input.key] = { key: input.key, before: input.before, after: input.after };
                } else if (request.command === 'undoEdit') {
                  delete copyToolState.edits[input.key];
                  delete copyToolState.submitted[input.key];
                } else if (request.command === 'submitBatch') {
                  const batch = { batchId: input.batchId, page: input.page, note: input.note || '', edits: input.edits || [], applied: false };
                  copyToolState.batches.push(batch);
                  for (const item of batch.edits) {
                    delete copyToolState.edits[item.key];
                    copyToolState.submitted[item.key] = { ...item, batchId: batch.batchId };
                  }
                }
              };
              const queryCopyTool = () => ({
                edits: Object.values(copyToolState.edits),
                submitted: Object.values(copyToolState.submitted),
                batches: copyToolState.batches.map(b => ({ ...b })),
                preview: copyToolState.preview,
              });

              const calls = [], changeListeners = new Set(), statusListeners = new Set(), signalQueues = new Map();
              const delayedSearch = new Map(), finishedSearches = [];
              let nextMessageFailure;
              let version = 0;
              const status = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, pendingOperations: 0, extensions: { history: 'current' } };
              const revision = () => ({ digest: 'rev-' + version, evidence: 'e'.repeat(32) });
              const changed = () => { version++; for (const fn of [...changeListeners]) fn({ kind: 'materialized', revision: revision(), changedTopics: [] }); };
              const buildFeed = () => {
                const rooms = {};
                for (const m of [...feedMessages, ...feedActivity]) (rooms[m.room] ??= []).push({ ...m });
                // Asks for people live in the conversation: each \`raw.decisions\` row is an agent's ask with its decision, if any.
                const asks = (raw.decisions ?? []).map(([id, kind, title, detail, options, , atMs, decision, note, decidedBy, decidedAt]) => ({
                  author: agentKey, operationId: 'ask-' + id, atMs, room: 'main', fromHandle: 'claude-auth', text: detail ? title + '\\n' + detail : title,
                  ask: { id, kind, title, options: JSON.parse(options) },
                  decision: decision == null ? null : { decision, note, author: meLaptop, atMs: decidedAt } }));
                return { messages: feedMessages.map(m => ({ ...m })), activity: feedActivity.map(m => ({ ...m })), rooms, receipts: {}, asks, controls: [] };
              };

              const owner = {
                applicationId,
                definition,
                identity: { publicKey: meLaptop },
                signal: new AbortController().signal,
                // The page log's members: devices of accounts, and an agent device
                members() {
                  return [
                    { principalHex: meLaptop, role: 'owner', accountId: 'acct:owner', capabilities: ['read', 'write', 'administer'], wrapKey: true },
                    { principalHex: mePhone, role: 'owner', accountId: 'acct:owner', capabilities: ['read', 'write', 'administer'], wrapKey: true },
                    { principalHex: teammate, role: 'writer', accountId: 'acct:ada123', capabilities: ['read', 'write'], wrapKey: true },
                    { principalHex: agentKey, role: 'writer', accountId: 'agent:claude', capabilities: ['read', 'write', 'agent'], wrapKey: true },
                  ];
                },
                extensions: {
                  async call(name) {
                    if (name !== 'admission.state') throw Error('unsupported ' + name);
                    return { phase: 'admitted', publicKey: meLaptop, mode: 'attested', administrator: true, canAdmit: true, members: [{ publicKey: meLaptop, self: true, reader: true, writer: true, administrator: true, label: 'Laptop' }], keyrings: [], pending: [], invites: [], notices: [] };
                  },
                  subscribe() { return () => {}; },
                },
                signals: {
                  async send(topic, payload) {
                    for (const sub of signalQueues.get(topic) ?? []) sub.push({ authorId: meLaptop, topic, payload });
                  },
                  // As Chronolog's: one options argument, and no topics means every application topic
                  subscribe({ topics = ['*'], signal } = {}) {
                    const q = [];
                    const wakes = [];
                    const entry = { push(val) { q.push(val); wakes.splice(0).forEach(fn => fn()); } };
                    for (const topic of topics) {
                      if (!signalQueues.has(topic)) signalQueues.set(topic, []);
                      signalQueues.get(topic).push(entry);
                    }
                    return {
                      async *[Symbol.asyncIterator]() {
                        while (!signal?.aborted) {
                          if (q.length) { yield q.shift(); continue; }
                          await new Promise(resolve => {
                            const wake = () => { signal?.removeEventListener('abort', wake); resolve(); };
                            wakes.push(wake);
                            signal?.addEventListener('abort', wake, { once: true });
                          });
                        }
                      },
                    };
                  },
                },
                get status() { return { ...status }; },
                onStatus(fn) { statusListeners.add(fn); fn({ ...status }); return () => statusListeners.delete(fn); },
                onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
                async *changes({ signal } = {}) {
                  while (!signal?.aborted) {
                    await new Promise(resolve => {
                      const off = owner.onChange(() => { off(); resolve(); });
                      signal?.addEventListener('abort', resolve, { once: true });
                    });
                    if (!signal?.aborted) yield { revision: revision() };
                  }
                },
                async diagnostics() { return []; },
                content: {
                  async get(ref) {
                    const key = typeof ref === 'string' ? ref : ref?.cas;
                    if (!casContent.has(key)) throw Error('CAS_MISSING:' + key);
                    return casContent.get(key);
                  },
                  async put(bytes) {
                    const key = 'put-' + (casContent.size + 1);
                    casContent.set(key, bytes instanceof Uint8Array ? bytes : new TextEncoder().encode(String(bytes)));
                    return { cas: key };
                  },
                },
                async readView() {
                  // Named queries return the pinned program's projection at one captured view.
                  const capturedRevision = revision();
                  const capturedHub = structuredClone(raw), capturedFeed = buildFeed(), capturedTool = structuredClone(queryCopyTool());
                  const query = (topic, request) => {
                    if (topic === 'hub' && request?.query === 'hubView' && request.arguments === null) return shapeHubView(capturedHub);
                    if (topic === 'hub' && request?.query === 'agentFeed' && request.arguments === null) return structuredClone(capturedFeed);
                    if (topic === 'tool/copy-editor' && (request == null || request.query === 'state')) return structuredClone(capturedTool);
                    throw Error('unknown topic query ' + topic + ':' + request?.query);
                  };
                  return {
                    applicationId,
                    revision: capturedRevision,
                    release() {},
                    topicSource: () => ({ domain: '/', root: capturedRevision.digest, throughMs: Date.now(), program: 'fixture', stateRoot: null, lastOpId: null }),
                    query,
                    queryMany: requests => Promise.resolve(requests.map(({ topic, input }) => ({ ok: true, value: query(topic, input) }))),
                  };
                },
                async submit({ updates = [], operationId } = {}) {
                  calls.push({ name: 'submit', updates, options: { operationId } });
                  for (const upd of updates) {
                    if (upd.topic === 'tool/copy-editor') applyCopyToolUpdate(upd.input);
                    if (upd.topic === 'hub' && upd.input?.command === 'agentMessage') {
                      const input = upd.input.arguments;
                      const entry = {
                        author: meLaptop, operationId: operationId || ('op-' + calls.length), eventId: 'ev-' + calls.length, atMs: Date.now(),
                        channel: input.channel || 'chat', room: input.room ?? (input.channel === 'agents' ? 'agents' : 'main'),
                        to: input.to ?? [], ...(input.toHandles ? { toHandles: input.toHandles } : {}),
                        text: input.text, ...(input.data ? { data: input.data } : {}),
                        hopCount: 0, expectReply: true, replyToUser: false,
                      };
                      if (entry.channel === 'agents') feedActivity.push(entry);
                      else feedMessages.push(entry);
                    }
                  }
                  changed();
                  return { id: 'op', operationId: operationId || ('op-' + calls.length), stored: true, inspect: () => ({ stored: true }), materialized: async () => ({ outcome: 'accepted' }) };
                },
                async query(name, input) {
                  if (name === 'hubView') {
                    const { deriveHubView } = await import(${JSON.stringify(root + 'docs/tutorial/shared/helpers/project-hub.ts')});
                    const view = await this.readView();
                    try { return { revision: revision(), value: await deriveHubView(view) }; }
                    finally { view.release(); }
                  }
                  if (name === 'agentFeed') return { value: buildFeed() };
                  if (name === 'hubPlan') {
                    const row = raw.plans.find(p => p[1] === input?.slug || p[0] === input?.slug);
                    if (!row) return { value: { plan: null } };
                    const contentMd = fullPlans[row[1]] ?? row[5];
                    return { value: { plan: { id: row[0], slug: row[1], title: row[2], repoId: row[3], filePath: row[4], contentMd, contentLength: contentMd.length, status: row[7], authorHandle: row[8], sessionId: row[9], updatedAt: row[10] } } };
                  }
                  if (name === 'hubSearch') {
                    const q = String(input?.q ?? '').toLowerCase();
                    if (delayedSearch.has(q)) await new Promise(resolve => setTimeout(resolve, delayedSearch.get(q)));
                    const hits = [];
                    for (const p of raw.plans) {
                      const body = fullPlans[p[1]] ?? '';
                      if ((p[2] + ' ' + body).toLowerCase().includes(q)) hits.push({ kind: 'plan', id: p[1], title: p[2], snippet: body.slice(0, 140) });
                    }
                    for (const s of raw.activeSessions) {
                      if ((s[9] + ' ' + s[1] + ' ' + s[11]).toLowerCase().includes(q)) hits.push({ kind: 'session', id: s[0], title: s[9], snippet: s[11] });
                    }
                    finishedSearches.push(q);
                    return { value: { hits } };
                  }
                  throw Error('unknown query ' + name);
                },
                operations: { async get() { return null; } },
                async command(name, input, options) {
                  calls.push({ name, input, options });
                  if (name === 'agentDecide') {
                    const row = raw.decisions.find(d => 'ask-' + d[0] === input.messageOperationId);
                    if (row) { row[7] = input.decision; row[8] = input.note ?? null; row[9] = 1; row[10] = Date.now(); }
                  }
                  if (name === 'upsertMilestone') {
                    const row = raw.milestones.find(m => m[0] === input.id);
                    if (row) row[3] = input.done ? 1 : 0;
                  }
                  if (name === 'requestHostAction') {
                    raw.hostActions.unshift([input.id, input.kind, input.targetMachine, input.payloadJson, 'queued', 1, Date.now(), null, Date.now()]);
                  }
                  if (name === 'agentMessage') {
                    if (nextMessageFailure) {
                      const failure = nextMessageFailure;
                      nextMessageFailure = null;
                      if (failure === 'unconfirmed') throw Error('Interrupted before acknowledgment');
                      return { materialized: async () => ({ outcome: 'rejected', rejectionCode: 'writer_required' }) };
                    }
                    const entry = {
                      author: meLaptop, operationId: options.operationId, eventId: 'ev-' + calls.length, atMs: Date.now(),
                      channel: input.channel, room: input.room ?? (input.channel === 'agents' ? 'agents' : 'main'),
                      to: input.to ?? [], ...(input.toHandles ? { toHandles: input.toHandles } : {}),
                      text: input.text, hopCount: 0, expectReply: true, replyToUser: false,
                    };
                    if (entry.channel === 'agents') feedActivity.push(entry);
                    else feedMessages.push(entry);
                  }
                  changed();
                  return { id: 'op', operationId: options.operationId, stored: true, inspect: () => ({ stored: true }), materialized: async () => ({ outcome: 'accepted' }) };
                },
              };

              window.fixture = {
                calls,
                raw,
                changed,
                setPendingOperations(count) { status.pendingOperations = count; for (const fn of [...statusListeners]) fn({ ...status }); changed(); },
                failMessage(mode) { nextMessageFailure = mode; },
                delaySearch(query, ms) { delayedSearch.set(query.toLowerCase(), ms); },
                finishedSearches,
                burstUpdate(i) {
                  raw.activeSessions[0][11] = 'Background tick #' + i;
                  raw.activeSessions[0][18] = Date.now();
                  changed();
                },
                // As machines.stream sends it: the report names its own lifetime
                emitMachineSignal(payload, ttlMs = 60000) {
                  for (const key of ['hub/machine', '*']) for (const sub of signalQueues.get(key) ?? []) sub.push({ topic: 'hub/machine', payload: { ...payload, ttlMs } });
                },
                emitOtherSignal(payload) {
                  for (const key of ['hub/other', '*']) for (const sub of signalQueues.get(key) ?? []) sub.push({ topic: 'hub/other', payload });
                },
                emitTunnelAnnounce(payload) {
                  serveLocalTunnel({
                    applicationId,
                    identity: { publicKey: agentKey },
                    can: async (capability, author) => author === meLaptop && ['read', 'write'].includes(capability),
                    signals: {
                      subscribe: owner.signals.subscribe,
                      async send(topic, payload) {
                        for (const sub of signalQueues.get(topic) ?? []) sub.push({ authorId: agentKey, topic, payload });
                      },
                    },
                  }, {
                    ...payload,
                    async fetchImpl(url) {
                      const isCheckout = new URL(url).pathname.startsWith('/checkout');
                      const bodyText = isCheckout
                        ? '<!doctype html><html><head><style>body{margin:0;padding:28px;font:15px/1.5 system-ui;background:#fff;color:#141817}.card{max-width:460px;margin:0 auto;padding:20px;border:1px solid #ddd;border-radius:12px}button{margin-top:12px;padding:8px 14px;border-radius:8px;border:0;background:#b91c1c;color:#fff;font-weight:600;cursor:pointer}</style></head><body><div class="card"><h2>Checkout Prototype (:5173)</h2><p>Route: /checkout</p><button id="boom" onclick="console.error(\\'Checkout total mismatch: expected $42, got NaN\\')">Trigger console error</button></div></body></html>'
                        : '<!doctype html><html><head><style>body{margin:0;padding:28px;font:15px/1.5 system-ui;background:#fff;color:#141817}.hero{max-width:520px;margin:0 auto}a{color:#1a5648;font-weight:650}</style></head><body><div class="hero"><h2>Local Vite App (localhost:5173)</h2><p>Streamed end-to-end encrypted through your Tendril.</p><p><a href="/checkout">Go to /checkout →</a></p></div></body></html>';
                      return new Response(bodyText, { headers: { 'content-type': 'text/html; charset=utf-8' } });
                    },
                  });
                },
              };
              return { session: owner, detach: async () => {}, suspend: async () => {}, resume: async () => {} };
            }
          `,
        }));
      },
    }],
  });
  return {
    page: page.outputFiles[0].text,
    html: (await readFile(root + 'docs/tutorial/templates/project-hub/index.html', 'utf8'))
      .replaceAll('{{title}}', 'Tendriller Stack')
      .replaceAll('{{description}}', 'Multi-repo coding command center'),
  };
}

const built = await bundles();
const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://fixture').pathname;
  res.setHeader('Content-Type', path === '/page.mjs' ? 'text/javascript' : path === '/configuration.json' ? 'application/json' : 'text/html');
  res.end(
    path === '/page.mjs'
      ? built.page
      : path === '/configuration.json'
        ? JSON.stringify({
            applicationId: 'c'.repeat(64),
            page_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
            params: { title: 'Tendriller Stack', description: 'Multi-repo coding command center' },
          })
        : built.html,
  );
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(async () => {
  await browser.close();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

async function openHub(
  t: TestContext,
  {
    viewport = { width: 1360, height: 900 },
    colorScheme = 'light',
    hash = '#/overview',
  }: {
    viewport?: { width: number; height: number };
    colorScheme?: 'light' | 'dark';
    hash?: string;
  } = {},
) {
  const context = await browser.newContext({ viewport, colorScheme });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors: string[] = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', err => errors.push(err.message));
  await page.addInitScript(() => {
    const win = window as unknown as HubWindow;
    const runtime: FakeRuntime = {
      application: { install() {} },
      signals: { install() {} },
      transport: { install() {} },
      identity: { base: location.origin + '/', branch: { id: 'main', defaultBranch: 'main', readable: ['main', 'conv-auth'] } },
      privateApp: { available: [{ branch: 'review-42' }] },
      on: () => () => {},
      ready() { win.tendrilReady = true; },
    };
    window.tendril = runtime as NonNullable<Window['tendril']>;
  });
  await page.goto(url + hash);
  await page.waitForFunction(() => Boolean((window as unknown as HubWindow).tendrilReady) && (document.querySelector('#view-root')?.children.length ?? 0) > 0);
  return { page, errors };
}

test('phone 390px layout surfaces project title, sync indicator, branch switcher, Review action & honest machine presence expiry', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { viewport: { width: 390, height: 844 }, colorScheme: 'dark' });

  // Verify ALL 4 mobile controls are visible on 390px Overview.
  assert.equal(await page.locator('#mobile-project-title').isVisible(), true, 'project name visible at 390px');
  assert.equal(await page.locator('#mobile-project-title').textContent(), 'Tendriller Stack');
  assert.equal(await page.locator('#mobile-connection').isVisible(), true, 'sync indicator visible at 390px');
  assert.equal(await page.locator('#mobile-connection').textContent(), 'Synced live');
  assert.equal(await page.locator('#mobile-branch-slot select').isVisible(), true, 'branch switcher visible at 390px');
  assert.equal(await page.locator('#top-review-btn').isVisible(), true, 'Review action visible at 390px');
  assert.equal(await page.locator('#top-spawn-btn').isVisible(), true, 'New session action visible at 390px');

  for (const route of ['#/overview', '#/chat/main', '#/worktrees', '#/plans/auth-rfc', '#/goals', '#/machines', '#/widgets', '#/history']) {
    await page.evaluate(h => { location.hash = h; }, route);
    await page.waitForTimeout(80);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, `Horizontal overflow detected on phone 390px at ${route}`);
  }

  // Honest machine presence: even though durable SQLite row has runnerOnline=1, with no active
  // ephemeral signal the machine MUST show Offline (0 runners online).
  await page.evaluate(() => { location.hash = '#/machines'; });
  await page.waitForFunction(() => document.querySelector('#view-root')?.textContent?.includes('Offline'));
  assert.equal(await page.locator('#view-sub').textContent(), '0 runners online');

  // Emitting a short-TTL live ephemeral hub/machine signal marks it online with 0 durable ops,
  // and once the signal expires it flips AUTOMATICALLY back to Offline (never falling back to saved flag!).
  // The page's clock is held, so the signal expires when the test says, however slow the machine.
  await page.clock.install({ time: Date.now() });
  await page.clock.pauseAt(Date.now() + 60_000);
  const callsBefore = await page.evaluate(() => (window as unknown as HubWindow).fixture.calls.length);
  // Another topic's signal that happens to carry an `id` is no machine
  await page.evaluate(() => (window as unknown as HubWindow).fixture.emitOtherSignal({ id: 'not-a-machine' }));
  await page.evaluate(() => {
    (window as unknown as HubWindow).fixture.emitMachineSignal({
      id: 'devbox-1', hostname: 'devbox-1', os: 'linux 6.8', arch: 'x64',
      cpuPct: 84.2, memUsedMb: 24576, memTotalMb: 32768, diskPct: 44,
      loadAvg: '4.20 3.10 2.05', harnesses: ['claude-code', 'codex', 'antigravity'],
      processes: [{ pid: 9001, name: 'esbuild', cpu: 64.0, memMb: 900 }], runnerOnline: true, updatedAt: Date.now(),
    }, 350);
  });
  await page.waitForFunction(() => document.querySelector('#view-root')?.textContent?.includes('84%') && document.querySelector('#view-root')?.textContent?.includes('Runner online'));
  assert.equal(await page.locator('#view-sub').textContent(), '1 runner online');
  assert.equal(await page.evaluate(() => (window as unknown as HubWindow).fixture.calls.length), callsBefore, 'ephemeral machine telemetry writes zero durable ops');

  // After the 350ms TTL expires, presence must honestly flip back to Offline (0 runners online).
  await page.clock.runFor(500);
  await page.waitForFunction(() => document.querySelector('#view-sub')?.textContent === '0 runners online' && document.querySelector('#view-root')?.textContent?.includes('Offline'));
  assert.deepEqual(errors, []);
});

test('multi-device unified human identity, channel isolation, selective @handle targeting & Markdown deep links', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/chat/main' });
  await page.waitForSelector('.msg');

  // Laptop AND phone messages of the same accountId both render as `msg user`; teammate renders as `msg member`!
  assert.equal(await page.locator('.msg.user').count(), 2, 'laptop + phone of same accountId unified as user');
  assert.equal(await page.locator('.msg.member').count(), 1, 'different accountId human renders as member');
  // A member with no name on the page is anonymous: a short alias of its key, never its account
  assert.match((await page.locator('.msg.member .msg-tag').textContent()) ?? '', /^Anonymous · [0-9a-f]{4}$/u);
  assert.equal(await page.locator('.msg.agent').count(), 1);
  assert.equal(await page.locator('.msg.agent .msg-tag').textContent(), '@claude-auth');

  // Agent-to-agent chatter is NOT in #main; it sits inside collapsed `<details class="chan-collapse">`.
  assert.equal(await page.locator('.chat-feed').textContent().then(text => text?.includes('handoff sha') ?? false), false);
  const collapse = page.locator('details.chan-collapse');
  assert.equal(await collapse.getAttribute('open'), null, 'agent backchannel starts collapsed');
  await collapse.locator('summary').click();
  await collapse.locator('button', { hasText: '# agents' }).click();
  await page.waitForFunction(() => document.querySelector('.chat-feed')?.textContent?.includes('handoff sha abc1234'));

  // Switch back to #main, target @codex-review exclusively via Wake pill, and send.
  await page.locator('.chan-rail button', { hasText: '# Main' }).click();
  await page.waitForFunction(() => document.querySelector('#view-title')?.textContent === '#main');
  await page.locator('.target-pill', { hasText: '@codex-review' }).click();
  await page.locator('.chat-compose textarea').fill('Please double-check FTS5 eviction.');
  await page.locator('.chat-compose button[type=submit]').click();
  await page.waitForFunction(() => (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'agentMessage'));
  const sent = await page.evaluate(() => (window as unknown as HubWindow).fixture.calls.find(c => c.name === 'agentMessage'));
  assert.deepEqual(sent?.input.toHandles, ['codex-review']);
  assert.deepEqual(sent?.input.to, []);

  // Click Markdown deep link inside @claude-auth message -> opens full on-demand rendered plan!
  await page.locator('.msg.agent a', { hasText: 'Per-Page Agent Handles RFC' }).click();
  await page.waitForFunction(() => location.hash === '#/plans/auth-rfc' && document.querySelector('.plan-prose')?.textContent?.includes('Roll out to all standing workspaces'));
  assert.deepEqual(errors, []);
});

test('chat composer draft & focus survive 20 concurrent background agent update bursts without flicker or loss', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/chat/main' });
  const textarea = page.locator('.chat-compose textarea');
  await textarea.click();
  const draft = 'Hold on — let me review the migration before you run it';
  await textarea.fill(draft);

  // Fire 20 rapid background hub updates simulating 4 busy coding agents pushing status ticks.
  await page.evaluate(async () => {
    for (let i = 0; i < 20; i++) {
      (window as unknown as HubWindow).fixture.burstUpdate(i);
      await new Promise<void>(r => setTimeout(r, 8));
    }
  });

  // Draft text AND textarea focus must remain 100% untouched!
  assert.equal(await textarea.inputValue(), draft, 'typed chat draft preserved across 20 background updates');
  const stillFocused = await page.evaluate(() => document.activeElement === document.querySelector('.chat-compose textarea'));
  assert.equal(stillFocused, true, 'textarea focus preserved across 20 background updates');
  assert.deepEqual(errors, []);
});

test('branch-safe intra-SPA navigation preserves confidential #~review-42/... prefix across clicks and Back with zero reload', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#~review-42/overview' });
  await page.evaluate(() => { (window as unknown as HubWindow).__hubNavSentinel = 'alive-without-reload'; });
  await page.locator('#skip-to-content').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'stage');
  assert.equal(new URL(page.url()).hash, '#~review-42/overview');

  // Active session card shows UI branch link (`View ~conv-auth →`)
  assert.equal(await page.locator('a', { hasText: 'View ~conv-auth' }).count(), 1);

  // Navigate to Plans via sidebar -> hash must preserve `~review-42`!
  await page.locator('.rail-link[data-route="plans"]').click();
  await page.waitForFunction(() => location.hash === '#~review-42/plans');

  // Click deep link inside the plan prose (`[Worktrees](#/worktrees)`) -> hash must preserve `~review-42`!
  await page.waitForSelector('.plan-prose a');
  await page.locator('.plan-prose a', { hasText: 'Worktrees' }).click();
  await page.waitForFunction(() => location.hash === '#~review-42/worktrees');

  // Browser Back returns to `#~review-42/plans` without reloading the page!
  await page.goBack();
  await page.waitForFunction(() => location.hash === '#~review-42/plans');
  assert.equal(await page.evaluate(() => (window as unknown as HubWindow).__hubNavSentinel), 'alive-without-reload', 'zero page reload across branch-safe SPA transitions');
  assert.deepEqual(errors, []);
});

test('interactive command flows: human decision approval, milestone toggle, orphan worktree filter, host actions & live FTS5 search', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/overview' });

  // 1. A live update keeps the decision draft and leaves the cursor in place.
  const note = page.getByRole('textbox', { name: 'Note for Deploy Project Hub to production?' });
  await note.fill('Looks good to me');
  await note.evaluate((input: HTMLInputElement) => input.setSelectionRange(5, 5));
  await page.evaluate(() => (window as unknown as HubWindow).fixture.burstUpdate('approval'));
  await page.waitForFunction(() => document.body.textContent?.includes('Background tick #approval'));
  assert.equal(await note.inputValue(), 'Looks good to me');
  assert.equal(await note.evaluate((input: HTMLInputElement) => document.activeElement === input && input.selectionStart === 5), true);
  await page.locator('button', { hasText: 'Approve' }).click();
  await page.waitForFunction(() => (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'agentDecide' && c.input.decision === 'approve' && c.input.messageOperationId === 'ask-d-deploy'));

  // 2. Toggle milestone checkbox on #/goals.
  await page.locator('.rail-link[data-route="goals"]').click();
  await page.waitForSelector('.milestone-row input[type=checkbox]');
  await page.locator('.milestone-row input[type=checkbox]').nth(1).click();
  await page.waitForFunction(() => (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'upsertMilestone' && c.input.id === 'm-2' && c.input.done === true));

  // 3. Filter orphaned worktrees on #/worktrees and launch a review action.
  await page.locator('.rail-link[data-route="worktrees"]').click();
  await page.waitForSelector('table.ph-table tbody tr');
  assert.equal(await page.locator('table.ph-table tbody tr').count(), 2);
  await page.locator('.seg button', { hasText: 'Orphaned (1)' }).click();
  assert.equal(await page.locator('table.ph-table tbody tr').count(), 1);
  assert.match((await page.locator('table.ph-table tbody tr').first().textContent()) ?? '', /fix\/orphaned-branch/);
  await page.locator('table.ph-table tbody tr button', { hasText: 'Review' }).click();
  await page.waitForSelector('#action-dialog[open]');
  assert.equal(await page.locator('#launch-worktrees option[value="fix/orphaned-branch"]').count(), 1);
  await page.locator('#dlg-submit').click();
  await page.waitForFunction(() => (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'requestHostAction' && c.input.kind === 'start_review'));
  await page.waitForSelector('#launch-requests');
  assert.match((await page.locator('#launch-requests').textContent()) ?? '', /Queued/);

  // 4. Open `+ New session` modal and submit `spawn_session`.
  await page.locator('#top-spawn-btn').click();
  await page.waitForSelector('#action-dialog[open]');
  await page.locator('#action-form input[name=handle]').fill('claude-bench');
  await page.locator('#dlg-submit').click();
  await page.waitForFunction(() => (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'requestHostAction' && c.input.kind === 'spawn_session'));

  // 5. Live FTS5 search on #/history keeps focus during background bursts and shows matching hits.
  await page.locator('.rail-link[data-route="history"]').click();
  const searchInput = page.locator('input[type=search]');
  await searchInput.click();
  await searchInput.fill('Handles');
  await page.evaluate(() => { (window as unknown as HubWindow).fixture.burstUpdate(99); });
  await page.waitForFunction(() => document.querySelector('#view-root')?.textContent?.includes('Per-Page Agent Handles RFC'));
  assert.equal(await page.evaluate(() => document.activeElement === document.querySelector('input[type=search]')), true, 'search input keeps focus during background burst');
  assert.deepEqual(errors, []);
});

test('a chat send with an uncertain reply can be checked after reload with its original operation ID', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/chat/main' });
  const composer = page.getByRole('textbox', { name: 'Message in #main' });
  await composer.fill('Draft while disconnected');
  await page.evaluate(() => (window as unknown as HubWindow).fixture.failMessage('unconfirmed'));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: 'Check send' }).waitFor();
  const attempt = await page.evaluate(() => (window as unknown as HubWindow).fixture.calls.find(call => call.name === 'agentMessage')?.options.operationId);
  await page.reload();
  await page.getByRole('button', { name: 'Check send' }).click();
  await page.getByText('Draft while disconnected', { exact: true }).waitFor();
  assert.equal(await composer.inputValue(), '');
  assert.equal(await page.evaluate(() => (window as unknown as HubWindow).fixture.calls.find(call => call.name === 'agentMessage')?.options.operationId), attempt);

  await composer.fill('Keep this draft');
  await page.evaluate(() => (window as unknown as HubWindow).fixture.failMessage('rejected'));
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByText('You need write access to send messages. Your draft is still here.').waitFor();
  assert.equal(await composer.inputValue(), 'Keep this draft');
  assert.deepEqual(errors, []);
});

test('the latest history search wins and an edited deep-link query stays editable', { timeout: 40_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/history?q=Handles' });
  const search = page.getByRole('searchbox', { name: 'Search project history' });
  await page.evaluate(() => (window as unknown as HubWindow).fixture.delaySearch('oauth', 300));
  await search.fill('oauth');
  await search.fill('fts5');
  await page.getByText('SQLite-CAS Performance Plan', { exact: true }).waitFor();
  await page.waitForFunction(() => (window as unknown as HubWindow).fixture.finishedSearches.includes('oauth'));
  assert.equal(await search.inputValue(), 'fts5');
  assert.equal(await page.getByText('SQLite-CAS Performance Plan', { exact: true }).count(), 1);
  await search.press('Enter');
  assert.match(new URL(page.url()).hash, /q=fts5$/);
  assert.deepEqual(errors, []);
});

test('composable Repo Tools: pinned session launch, dynamic CAS copy-editor view, inline iframe edit, atomic submitAndNotify, Split Chat Drawer & 390px layout', { timeout: 60_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/overview', viewport: { width: 1360, height: 900 } });

  // 1. Overview active session card shows pinned Repo Tool launch button (`✏️ Site Copy Editor →`).
  const pinBtn = page.locator('.agent-card a', { hasText: 'Site Copy Editor' });
  assert.equal(await pinBtn.count(), 1, 'pinned Repo Tool surfaces on its active session card');
  await pinBtn.click();
  await page.waitForFunction(() => location.hash === '#/tools/copy-editor');

  // 2. Dynamic CAS bundle loads `.tendriller/tools/copy-editor/view.mjs` and mounts live HTML preview iframe.
  await page.waitForSelector('.ce-frame');
  const frame = page.frameLocator('.ce-frame');
  const headline = frame.locator('[data-copy="home.hero.title"]');
  await headline.waitFor();
  assert.equal(((await headline.textContent()) ?? '').trim(), 'A face for your agent');

  // 3. Click-to-edit inline inside the iframe and blur -> records durable `putEdit` on `tool/copy-editor`.
  // Simulate a real LogApplicationSession where a local write waits for the service (`status.pendingOperations`).
  await page.evaluate(() => (window as unknown as HubWindow).fixture.setPendingOperations(1));
  await headline.click();
  await headline.evaluate(el => {
    el.textContent = 'A **live** command center for `agents`';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.blur();
  });
  await page.waitForSelector('.ce-edit-row');
  assert.equal(await page.locator('.tool-error-card').count(), 0, 'an unsent write must never unmount an already-verified tool');
  assert.equal(await page.locator('.ce-frame').count(), 1, 'copy-editor iframe stays mounted across an unsent write');
  assert.equal(await headline.locator('strong').textContent(), 'live', 'blur renders **bold** as <strong> in preview');
  assert.equal(await headline.locator('code').textContent(), 'agents', 'blur renders `code` as <code> in preview');
  await headline.focus();
  assert.equal(await headline.textContent(), 'A **live** command center for `agents`');
  await headline.blur();
  assert.equal(await headline.locator('strong').textContent(), 'live');
  await page.evaluate(() => (window as unknown as HubWindow).fixture.setPendingOperations(0));
  assert.match((await page.locator('.ce-tray').textContent()) ?? '', /home\.hero\.title/);
  assert.match((await page.locator('.ce-tray').textContent()) ?? '', /A \*\*live\*\* command center for `agents`/);

  // 4. Add note, keep targeted @claude-auth, and click "Submit to agent" -> atomic submitAndNotify!
  await page.locator('.ce-note').fill('Make homepage hero speak directly to multi-agent coding');
  await page.locator('.ce-btn-primary', { hasText: 'Submit to agent' }).click();
  await page.waitForFunction(() =>
    (window as unknown as HubWindow).fixture.calls.some(c =>
      c.name === 'submit'
      && c.updates.some(u => u.topic === 'tool/copy-editor' && u.input?.command === 'submitBatch')
      && c.updates.some(u => u.topic === 'hub' && u.input?.command === 'agentMessage' && u.input.arguments?.toHandles?.includes('claude-auth'))));

  // Verify submitted batch card & "Apply to checkout" action appear without unmounting the tool!
  await page.waitForSelector('.ce-batch-row');
  assert.match((await page.locator('.ce-batch-row').first().textContent()) ?? '', /1 edit on home/);

  // 5. Open desktop Split Chat Drawer alongside live copy-editor -> displays rich `msg-tool-card`!
  await page.locator('.tool-bar button', { hasText: 'Chat #main' }).click();
  await page.waitForSelector('.tool-workspace[data-split="true"] .tool-chat-drawer');
  await page.waitForSelector('.tool-chat-drawer .msg-tool-card');
  assert.match((await page.locator('.tool-chat-drawer .msg-tool-card').first().textContent()) ?? '', /1 copy edit on home.*Open tool/);

  // 6. Verify 390px phone layout of `#/tools/copy-editor`: zero horizontal overflow!
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(120);
  const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(phoneOverflow <= 1, `expected zero horizontal overflow on 390px tool view, got +${phoneOverflow}px`);
  // 7. Click "Apply to checkout" -> queues `tool_action` host action for `apply_batch`.
  await page.getByLabel('Checkout runner').selectOption({ index: 1 });
  await page.locator('.ce-batch-row button', { hasText: 'Apply to checkout' }).click();
  await page.waitForFunction(() =>
    (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'requestHostAction' && c.input.kind === 'tool_action'));
  assert.deepEqual(errors, []);
});

test('E2EE live local webapp tunnel: ephemeral presence, #/tools/live-preview, URL navigation, Phone viewport toggle & console error -> @claude-auth Split Chat', { timeout: 60_000 }, async t => {
  const { page, errors } = await openHub(t, { hash: '#/overview', viewport: { width: 1360, height: 900 } });

  // Use direct srcdoc mode in the single-origin local test harness (isolated preview-* origin is verified in server/test/tunnel-preview.public.test.ts).
  await page.evaluate(() => {
    const win = window as unknown as HubWindow;
    win.__tendrilTunnelMode = 'direct';
    win.fixture.emitTunnelAnnounce({
      tunnelId: 'dev',
      title: 'Vite Web App',
      port: 5173,
      protocol: 'http',
      basePath: '/',
      wsSupported: true,
      hostname: 'devbox-1',
      handle: 'claude-auth',
      sessionId: 's-auth',
      status: 'online',
      startedAt: Date.now(),
    }, 60_000);
  });

  // Overview active session card automatically surfaces the live tunnel button (`🌐 Preview :5173 →`)!
  const previewBtn = page.locator('.agent-card a', { hasText: 'Preview :5173' });
  await previewBtn.waitFor();
  await previewBtn.click();
  await page.waitForFunction(() => location.hash === '#/tools/live-preview');

  // Tunneled `/` page renders inside `.tp-frame`!
  const frame = page.frameLocator('.tp-frame');
  await frame.locator('h2', { hasText: 'Local Vite App (localhost:5173)' }).waitFor();

  // Navigate inside the tunneled app via link click (`/checkout`) -> URL bar updates automatically!
  await frame.locator('a', { hasText: 'Go to /checkout' }).click();
  await frame.locator('h2', { hasText: 'Checkout Prototype (:5173)' }).waitFor();
  assert.equal(await page.locator('.tp-url').inputValue(), '/checkout');

  // Trigger a runtime console.error inside the tunneled app -> captured in toolbar Errors (1)!
  await frame.locator('#boom').click();
  const errBtn = page.locator('.tp-bar button', { hasText: 'Errors (1)' });
  await errBtn.waitFor();
  await errBtn.click();
  await page.waitForSelector('.tp-err-row');
  assert.match((await page.locator('.tp-err-row').textContent()) ?? '', /Checkout total mismatch/);

  // Click "Send to @claude-auth" -> sends structured error report waking ONLY @claude-auth & opens Split Chat Drawer!
  await page.locator('.tp-errors button', { hasText: 'Send to @claude-auth' }).click();
  await page.waitForFunction(() =>
    (window as unknown as HubWindow).fixture.calls.some(c => c.name === 'agentMessage' && c.input.toHandles?.includes('claude-auth') && c.input.text?.includes('Checkout total mismatch')));
  await page.waitForSelector('.tool-workspace[data-split="true"] .tool-chat-drawer');

  // Toggle Phone (390px) viewport preview frame inside desktop view!
  await page.locator('.tp-seg button', { hasText: 'Phone' }).click();
  assert.equal(await page.locator('.tp-stage').getAttribute('data-viewport'), 'phone');
  assert.deepEqual(errors, []);
});
