import test from 'node:test';
import { carrying } from '../../../scripts/test/helpers/present.ts';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { generateBroadcastKeyPair, signBroadcastPayload } from '@tendriller/core/broadcasts';
import { acknowledgeAllWorkspaceBroadcasts, acknowledgeWorkspaceBroadcast, detectWorkspaceVersions, openWorkspace, syncWorkspaceBroadcasts } from '../lib/workspace.ts';
import { handleStdioMcpMessage, type McpPages } from '../lib/mcp-stdio.ts';
import type { WorkspaceBroadcastFeedOptions } from '../lib/system-broadcasts.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

function mcpResult<T>(res: Awaited<ReturnType<typeof handleStdioMcpMessage>>): T {
  assert.ok(res && 'result' in res, `expected MCP result, got ${JSON.stringify(res)}`);
  return res.result as T;
}

test('workspace detects installed versions, verifies signed broadcasts, matches constraints, and persists acknowledgements', async (t) => {
  const dir = tempDir(t, 'tendriller-bc-ws-');

  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/@tendriller/core'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/@chronolog/peer-session'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/@tendriller/core/package.json'), JSON.stringify({ name: '@tendriller/core', version: '0.3.0-rc.17' }));
  writeFileSync(join(dir, 'node_modules/@chronolog/peer-session/package.json'), JSON.stringify({ name: '@chronolog/peer-session', version: '0.4.1' }));
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.test',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: 'Primary' },
    pages: {},
  }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.test',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: 'Primary' },
    token: 'ta_' + 'b'.repeat(32),
    publicKey: 'c'.repeat(3904),
  }));

  const versions = await detectWorkspaceVersions(dir);
  assert.equal(versions.core, '0.3.0-rc.17');
  assert.equal(versions.chronolog, '0.4.1');

  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const upgradeNotice = await signBroadcastPayload({
    schema_version: 1,
    id: 'bc_' + 'm'.repeat(26),
    seq: 1,
    issuer: 'https://service.test',
    kind: 'upgrade',
    severity: 'urgent',
    audiences: ['agents'],
    title: 'Upgrade Chronolog to 0.5.0',
    summary: 'Required for relay cutover.',
    body: '',
    docs_url: 'https://service.test/docs/RELEASE_COMPOSITION.md',
    action: { kind: 'upgrade_dependencies', packages: { '@chronolog/peer-session': '>=0.5.0' }, requires_republish: true },
    match: { packages: { '@chronolog/peer-session': '<0.5.0' } },
    dismissible: true,
    created_at: Date.now() - 1000,
    expires_at: null,
    superseded_by: null,
  }, privateKey);

  const unrelatedNotice = await signBroadcastPayload({
    schema_version: 1,
    id: 'bc_' + 'n'.repeat(26),
    seq: 2,
    issuer: 'https://service.test',
    kind: 'upgrade',
    severity: 'info',
    audiences: ['agents'],
    title: 'Ancient core notice',
    summary: 'Only affects core < 0.2.0.',
    body: '',
    docs_url: null,
    action: null,
    match: { packages: { '@tendriller/core': '<0.2.0' } },
    dismissible: true,
    created_at: Date.now() - 500,
    expires_at: null,
    superseded_by: null,
  }, privateKey);

  const fetcher = async (url: string | URL | Request) => {
    const u = new URL(String(url));
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') {
      return new Response(JSON.stringify({ issuer: 'https://service.test', keys: [publicKey] }), { status: 200 });
    }
    if (u.pathname === '/api/broadcasts') {
      return new Response(JSON.stringify({
        issuer: 'https://service.test',
        keys: [publicKey],
        latest_seq: 2,
        broadcasts: [upgradeNotice, unrelatedNotice],
      }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  const synced = await syncWorkspaceBroadcasts(workspace);
  assert.equal(synced.latest_seq, 2);
  assert.equal(synced.all.length, 2);
  assert.equal(synced.active.length, 1);
  assert.equal(synced.active[0].id, upgradeNotice.payload.id);

  // Local stdio MCP exposes get_broadcasts tool so the agent decides how to act.
  const mcpRes = await handleStdioMcpMessage(fake<McpPages>({
    list: async () => [],
    broadcasts: async ({ acknowledgeId }: { acknowledgeId?: string } = {}) => acknowledgeId
      ? { scope: 'host-local', ...await acknowledgeWorkspaceBroadcast(workspace, acknowledgeId) }
      : syncWorkspaceBroadcasts(workspace),
  }), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_broadcasts', arguments: {} } });
  assert.equal(mcpResult<{ structuredContent: { active: unknown[] } }>(mcpRes).structuredContent.active.length, 1);

  // Acknowledging removes it from active() without deleting history.
  const ackRes = await handleStdioMcpMessage(fake<McpPages>({
    list: async () => [],
    broadcasts: async ({ acknowledgeId }: { acknowledgeId?: string } = {}) => acknowledgeId
      ? { scope: 'host-local', ...await acknowledgeWorkspaceBroadcast(workspace, acknowledgeId) }
      : syncWorkspaceBroadcasts(workspace),
  }), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_broadcasts', arguments: { acknowledgeId: upgradeNotice.payload.id } } });
  assert.equal(mcpResult<{ structuredContent: { acknowledged: boolean } }>(ackRes).structuredContent.acknowledged, true);

  const afterAck = await syncWorkspaceBroadcasts(workspace);
  assert.equal(afterAck.active.length, 0);
  assert.equal(afterAck.all.length, 2);
});

test('default broadcasts view keeps verified unacknowledged notices with full text after another reader advanced the cursor (#162)', async (t) => {
  const dir = tempDir(t, 'tendriller-bc-cursor-');
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.test',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' },
    pages: {},
  }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({
    schemaVersion: 1,
    service: 'https://service.test',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' },
    token: 'ta_' + 'b'.repeat(32),
    publicKey: 'c'.repeat(3904),
  }));
  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const notice = (letter: string, seq: number, extra: Record<string, unknown> = {}) => signBroadcastPayload({
    schema_version: 1,
    id: 'bc_' + letter.repeat(26),
    seq,
    issuer: 'https://service.test',
    kind: 'announcement',
    severity: 'urgent',
    audiences: ['agents'],
    title: `Notice ${seq}`,
    summary: `Summary ${seq}`,
    body: `Full body text ${seq}.`,
    docs_url: null,
    action: null,
    match: null,
    dismissible: true,
    created_at: Date.now() - 1000,
    expires_at: null,
    superseded_by: null,
    ...extra,
  }, privateKey);
  const now = Date.now();
  const feed = [await notice('p', 1), await notice('q', 2), await notice('r', 3, { expires_at: now + 200 })];
  const seen: number[] = [];
  const fetcher = async (url: string | URL | Request) => {
    const u = new URL(String(url));
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: 'https://service.test', keys: [publicKey] });
    if (u.pathname === '/api/broadcasts') {
      const since = Number(u.searchParams.get('since') ?? 0);
      seen.push(since);
      return Response.json({ issuer: 'https://service.test', keys: [publicKey], latest_seq: feed.length, broadcasts: feed.filter((item) => item.payload.seq > since) });
    }
    return new Response('not found', { status: 404 });
  };
  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  // `tendril agent run` (or the bridge, or `tendril status`) fetches first and advances the cursor.
  const first = await syncWorkspaceBroadcasts(workspace, { now });
  assert.equal(first.active.length, 3);
  // The ordinary inspect command afterwards: nothing new arrives, but every active notice is still shown in full.
  const inspect = await syncWorkspaceBroadcasts(workspace, { now });
  assert.equal(seen.at(-1), 3, 'the incremental cursor is still used for fetching');
  assert.deepEqual(inspect.active.map((item) => item.id), first.active.map((item) => item.id));
  assert.equal(inspect.active[0].body, 'Full body text 1.');
  assert.equal(inspect.active[0].verified, true);
  assert.equal(inspect.active[0].acknowledged, false);
  // Acknowledgement is separate from delivery; an expired notice drops out.
  await acknowledgeWorkspaceBroadcast(workspace, feed[0].payload.id);
  const later = await syncWorkspaceBroadcasts(workspace, { now: now + 250 });
  assert.deepEqual(later.active.map((item) => item.id), [feed[1].payload.id]);
  // A cached notice that no longer verifies is never shown.
  const statePath = join(dir, '.tendriller/agent/broadcasts.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as { items: { signed: { payload: Record<string, unknown> } }[] };
  state.items = state.items.map((item) => ({ ...item, signed: { ...item.signed, payload: { ...item.signed.payload, body: 'TAMPERED' } } }));
  writeFileSync(statePath, JSON.stringify(state));
  const tampered = await syncWorkspaceBroadcasts(workspace, { now: now + 250 });
  assert.deepEqual(tampered.active, []);
});

test('acknowledgeAllWorkspaceBroadcasts clears all currently active matched notices at once', async (t) => {
  const dir = tempDir(t, 'tendriller-bc-ackall-');
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, pages: {} }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, token: 'ta_' + 'b'.repeat(32), publicKey: 'c'.repeat(3904) }));
  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const make = (ch: string, seq: number) => signBroadcastPayload({
    schema_version: 1,
    id: 'bc_' + ch.repeat(26),
    seq,
    issuer: 'https://service.test',
    kind: 'announcement',
    severity: 'info',
    audiences: ['agents'],
    title: `Notice ${seq}`,
    summary: `Summary ${seq}`,
    body: '',
    docs_url: null,
    action: null,
    match: null,
    dismissible: true,
    created_at: Date.now() - 1000,
    expires_at: null,
    superseded_by: null,
  }, privateKey);
  const feed = [await make('a', 1), await make('b', 2)];
  const fetcher = async (url: string | URL | Request) => {
    const u = new URL(String(url));
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: 'https://service.test', keys: [publicKey] });
    if (u.pathname === '/api/broadcasts') {
      const since = Number(u.searchParams.get('since') ?? 0);
      return Response.json({ issuer: 'https://service.test', keys: [publicKey], latest_seq: feed.length, broadcasts: feed.filter((item) => item.payload.seq > since) });
    }
    return new Response('not found', { status: 404 });
  };
  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  const cleared = await acknowledgeAllWorkspaceBroadcasts(workspace);
  assert.equal(cleared.acknowledged, 2);
  const after = await syncWorkspaceBroadcasts(workspace);
  assert.deepEqual(after.active, []);
  const second = await acknowledgeAllWorkspaceBroadcasts(workspace);
  assert.equal(second.acknowledged, 0);
});

test('fresh workspace baselineSeq mutes unconditional historical notices while still surfacing version-matched and new notices', async (t) => {
  const dir = tempDir(t, 'tendriller-bc-baseline-');
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/@chronolog/peer-session'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/@chronolog/peer-session/package.json'), JSON.stringify({ name: '@chronolog/peer-session', version: '0.4.1' }));
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, pages: {} }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, token: 'ta_' + 'b'.repeat(32), publicKey: 'c'.repeat(3904) }));
  // Workspace enrolled when host latestSeq was 2.
  writeFileSync(join(dir, '.tendriller/agent/broadcasts.json'), JSON.stringify({ schemaVersion: 1, lastSeq: 0, baselineSeq: 2, acknowledged: [], trustedKeys: [], items: [] }));

  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const make = (ch: string, seq: number, match: Record<string, unknown> | null = null) => signBroadcastPayload({
    schema_version: 1,
    id: 'bc_' + ch.repeat(26),
    seq,
    issuer: 'https://service.test',
    kind: 'upgrade',
    severity: 'urgent',
    audiences: ['agents'],
    title: `Notice ${seq}`,
    summary: `Summary ${seq}`,
    body: '',
    docs_url: null,
    action: null,
    match,
    dismissible: true,
    created_at: Date.now() - 1000,
    expires_at: null,
    superseded_by: null,
  }, privateKey);
  const feed = [
    await make('a', 1, null), // historical unconditional -> muted for fresh workspace
    await make('b', 2, { packages: { '@chronolog/peer-session': '<0.5.0' } }), // historical version-matched -> still surfaces!
    await make('c', 3, null), // published AFTER enrollment -> always surfaces!
  ];
  const fetcher = async (url: string | URL | Request) => {
    const u = new URL(String(url));
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: 'https://service.test', keys: [publicKey] });
    if (u.pathname === '/api/broadcasts') {
      const since = Number(u.searchParams.get('since') ?? 0);
      return Response.json({ issuer: 'https://service.test', keys: [publicKey], latest_seq: feed.length, broadcasts: feed.filter((item) => item.payload.seq > since) });
    }
    return new Response('not found', { status: 404 });
  };
  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  const synced = await syncWorkspaceBroadcasts(workspace);
  assert.deepEqual(synced.active.map((b) => b.seq), [2, 3]);
  assert.equal(synced.all.length, 3, 'historical notice remains inspectable in all');
});

test('workspace MCP notices keep the release cut and host signature in separate feeds and acknowledgement stores', async (t) => {
  const { releaseChannelFixture } = await import('./fixtures/release-channel.ts');
  const log = await releaseChannelFixture();
  const dir = tempDir(t, 'tendriller-bc-channels-');
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  const toHeaders = (headers: IncomingHttpHeaders): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') out[k] = v;
      else if (Array.isArray(v)) out[k] = v.join(', ');
    }
    return out;
  };
  let service = '';
  let offline = false;
  let requests = 0;
  let fetcher!: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const rpc = await fetcher(service + request.url, {
        method: request.method,
        headers: toHeaders(request.headers),
        ...(request.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
      });
      response.writeHead(rpc.status, Object.fromEntries(rpc.headers));
      response.end(Buffer.from(await rpc.arrayBuffer()));
    } catch { response.writeHead(503).end(); }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected TCP address');
  service = 'http://127.0.0.1:' + address.port;
  const releaseChannel = { ...log.source, logUrl: service + '/_tendril/log' };
  const agent = { id: 'ag_' + 'a'.repeat(26), handle: 'atlas' };
  const id = 'bc_' + 'a'.repeat(26);
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service, agent, pages: {}, releaseChannel }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({ schemaVersion: 1, service, agent, token: 'ta_' + 'b'.repeat(32) }));
  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const notice = await signBroadcastPayload({
    schema_version: 1,
    id,
    seq: 1,
    issuer: service,
    kind: 'announcement',
    severity: 'info',
    audiences: ['agents'],
    title: 'Host maintenance',
    summary: '',
    body: 'Local maintenance details',
    docs_url: null,
    action: null,
    match: null,
    dismissible: true,
    created_at: Date.now() - 1000,
    expires_at: null,
    superseded_by: null,
  }, privateKey);
  const cut = carrying(await log.publish({
    ['advisory/' + id]: {
      id,
      kind: 'security',
      severity: 'critical',
      title: 'Channel security release',
      body: 'Release notes',
      audiences: ['mcp'],
    },
  }), 'viewRoot');
  fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    requests++;
    if (offline) throw Error('offline');
    const url = new URL(String(input));
    if (url.href.startsWith(releaseChannel.logUrl)) return log.fetch(input, init);
    if (url.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: service, keys: [publicKey] });
    if (url.pathname === '/api/broadcasts') {
      return Response.json({
        issuer: service,
        latest_seq: 1,
        broadcasts: Number(url.searchParams.get('since') ?? 0) === 0 ? [notice] : [],
      });
    }
    return new Response('missing', { status: 404 });
  };
  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  const { workspaceBroadcastFeed } = await import('../lib/system-broadcasts.ts');
  const pages = { list: async () => [], broadcasts: (options?: WorkspaceBroadcastFeedOptions) => workspaceBroadcastFeed(workspace, { ...options, fetcher }) };
  type FeedContent = {
    scope: string;
    active: { id: string; title: string; provenance: string; signature?: string }[];
    acknowledged?: boolean;
    releaseChannel: {
      scope: string;
      cut: { authKind: string; viewRoot: string };
      active: { id: string; title: string; body: string; provenance: string; signature?: string }[];
    };
  };
  const call = (args: Record<string, unknown> = {}) => handleStdioMcpMessage(fake<McpPages>(pages), {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_broadcasts', arguments: args },
  });
  const cli = fileURLToPath(new URL('../bin/tendril.ts', import.meta.url));
  const run = promisify(execFile);
  const command = (...args: string[]) => run(process.execPath, [cli, 'broadcasts', '--workspace', dir, ...args], {
    cwd: dir,
    env: { ...process.env, TENDRIL_RELEASE_CHANNEL_LOG_ID: '', TENDRIL_RELEASE_CHANNEL_URL: '' },
  }).then(({ stdout }) => JSON.parse(stdout));
  const first = await command();
  assert.equal(first.active[0].title, 'Host maintenance');
  assert.equal(first.releaseChannel.active[0].title, 'Channel security release');
  const feed = mcpResult<{ structuredContent: FeedContent }>(await call()).structuredContent;
  assert.equal(feed.scope, 'host-local');
  assert.equal(feed.active[0].title, 'Host maintenance');
  assert.equal(feed.active[0].provenance, 'host-local');
  assert.ok(feed.active[0].signature);
  assert.equal(feed.releaseChannel.scope, 'release-channel');
  assert.equal(feed.releaseChannel.cut.authKind, 'quorum');
  assert.equal(feed.releaseChannel.cut.viewRoot, cut.viewRoot);
  assert.equal(feed.releaseChannel.active[0].body, 'Release notes');
  assert.equal(feed.releaseChannel.active[0].provenance, 'channel-quorum');
  assert.equal(feed.releaseChannel.active[0].signature, undefined);

  offline = true;
  const requestsBeforeInitialize = requests;
  const init = mcpResult<{ instructions: string }>(await handleStdioMcpMessage(fake<McpPages>(pages), { jsonrpc: '2.0', id: 2, method: 'initialize' }));
  assert.match(init.instructions, /Host-local.*Host maintenance/);
  assert.match(init.instructions, /Release channel.*Channel security release/);
  assert.equal(requests, requestsBeforeInitialize);

  await call({ acknowledgeId: id });
  const afterHostAck = mcpResult<{ structuredContent: FeedContent }>(await call()).structuredContent;
  assert.equal(afterHostAck.active.length, 0);
  assert.equal(afterHostAck.releaseChannel.active[0].id, id);

  const afterChannelAck = mcpResult<{ structuredContent: FeedContent }>(await call({ acknowledgeAdvisoryId: id })).structuredContent;
  assert.equal(afterChannelAck.scope, 'release-channel');
  assert.equal(afterChannelAck.acknowledged, true);
  assert.equal(mcpResult<{ structuredContent: FeedContent }>(await call()).structuredContent.releaseChannel.active.length, 0);
  assert.equal((await command('--ack-advisory', id)).scope, 'release-channel');
});
