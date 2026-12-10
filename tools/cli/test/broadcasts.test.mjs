import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateBroadcastKeyPair, signBroadcastPayload } from '@tendriller/core/broadcasts';
import { acknowledgeAllWorkspaceBroadcasts, acknowledgeWorkspaceBroadcast, detectWorkspaceVersions, openWorkspace, syncWorkspaceBroadcasts } from '../lib/workspace.mjs';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.mjs';

test('workspace detects installed versions, verifies signed broadcasts, matches constraints, and persists acknowledgements', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tendriller-bc-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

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

  const fetcher = async url => {
    const u = new URL(url);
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

  // Local stdio MCP exposes system_broadcasts tool so the agent decides how to act.
  const mcpRes = await handleStdioMcpMessage({
    list: async () => [],
    broadcasts: async ({ acknowledgeId } = {}) => acknowledgeId
      ? acknowledgeWorkspaceBroadcast(workspace, acknowledgeId)
      : syncWorkspaceBroadcasts(workspace),
  }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'system_broadcasts', arguments: {} } });
  assert.equal(mcpRes.result.structuredContent.active.length, 1);

  // Acknowledging removes it from active() without deleting history.
  const ackRes = await handleStdioMcpMessage({
    list: async () => [],
    broadcasts: async ({ acknowledgeId } = {}) => acknowledgeId
      ? acknowledgeWorkspaceBroadcast(workspace, acknowledgeId)
      : syncWorkspaceBroadcasts(workspace),
  }, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'system_broadcasts', arguments: { acknowledgeId: upgradeNotice.payload.id } } });
  assert.equal(ackRes.result.structuredContent.acknowledged, true);

  const afterAck = await syncWorkspaceBroadcasts(workspace);
  assert.equal(afterAck.active.length, 0);
  assert.equal(afterAck.all.length, 2);
});

test('default broadcasts view keeps verified unacknowledged notices with full text after another reader advanced the cursor (#162)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tendriller-bc-cursor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, pages: {} }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test',
    agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, token: 'ta_' + 'b'.repeat(32), publicKey: 'c'.repeat(3904) }));
  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const notice = (letter, seq, extra = {}) => signBroadcastPayload({ schema_version: 1, id: 'bc_' + letter.repeat(26), seq, issuer: 'https://service.test',
    kind: 'announcement', severity: 'urgent', audiences: ['agents'], title: `Notice ${seq}`, summary: `Summary ${seq}`, body: `Full body text ${seq}.`,
    docs_url: null, action: null, match: null, dismissible: true, created_at: Date.now() - 1000, expires_at: null, superseded_by: null, ...extra }, privateKey);
  const now = Date.now();
  const feed = [await notice('p', 1), await notice('q', 2), await notice('r', 3, { expires_at: now + 200 })];
  const seen = [];
  const fetcher = async url => {
    const u = new URL(url);
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: 'https://service.test', keys: [publicKey] });
    if (u.pathname === '/api/broadcasts') {
      const since = Number(u.searchParams.get('since') ?? 0); seen.push(since);
      return Response.json({ issuer: 'https://service.test', keys: [publicKey], latest_seq: feed.length, broadcasts: feed.filter(item => item.payload.seq > since) });
    }
    return new Response('not found', { status: 404 });
  };
  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  // `tendril agent run` (or the bridge, or `tendril status`) fetches first and advances the cursor.
  const first = await syncWorkspaceBroadcasts(workspace, {now});
  assert.equal(first.active.length, 3);
  // The ordinary inspect command afterwards: nothing new arrives, but every active notice is still shown in full.
  const inspect = await syncWorkspaceBroadcasts(workspace, {now});
  assert.equal(seen.at(-1), 3, 'the incremental cursor is still used for fetching');
  assert.deepEqual(inspect.active.map(item => item.id), first.active.map(item => item.id));
  assert.equal(inspect.active[0].body, 'Full body text 1.');
  assert.equal(inspect.active[0].verified, true);
  assert.equal(inspect.active[0].acknowledged, false);
  // Acknowledgement is separate from delivery; an expired notice drops out.
  await acknowledgeWorkspaceBroadcast(workspace, feed[0].payload.id);
  const later = await syncWorkspaceBroadcasts(workspace, {now:now + 250});
  assert.deepEqual(later.active.map(item => item.id), [feed[1].payload.id]);
  // A cached notice that no longer verifies is never shown.
  const statePath = join(dir, '.tendriller/agent/broadcasts.json');
  const { readFileSync } = await import('node:fs');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  state.items = state.items.map(item => ({ ...item, signed: { ...item.signed, payload: { ...item.signed.payload, body: 'TAMPERED' } } }));
  writeFileSync(statePath, JSON.stringify(state));
  const tampered = await syncWorkspaceBroadcasts(workspace, {now:now + 250});
  assert.deepEqual(tampered.active, []);
});

test('acknowledgeAllWorkspaceBroadcasts clears all currently active matched notices at once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tendriller-bc-ackall-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, pages: {} }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, token: 'ta_' + 'b'.repeat(32), publicKey: 'c'.repeat(3904) }));
  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const make = (ch, seq) => signBroadcastPayload({
    schema_version: 1, id: 'bc_' + ch.repeat(26), seq, issuer: 'https://service.test', kind: 'announcement', severity: 'info',
    audiences: ['agents'], title: `Notice ${seq}`, summary: `Summary ${seq}`, body: '', docs_url: null, action: null, match: null,
    dismissible: true, created_at: Date.now() - 1000, expires_at: null, superseded_by: null,
  }, privateKey);
  const feed = [await make('a', 1), await make('b', 2)];
  const fetcher = async url => {
    const u = new URL(url);
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: 'https://service.test', keys: [publicKey] });
    if (u.pathname === '/api/broadcasts') {
      const since = Number(u.searchParams.get('since') ?? 0);
      return Response.json({ issuer: 'https://service.test', keys: [publicKey], latest_seq: feed.length, broadcasts: feed.filter(item => item.payload.seq > since) });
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

test('fresh workspace baselineSeq mutes unconditional historical notices while still surfacing version-matched and new notices', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tendriller-bc-baseline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.tendriller/agent'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/@chronolog/peer-session'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/@chronolog/peer-session/package.json'), JSON.stringify({ name: '@chronolog/peer-session', version: '0.4.1' }));
  writeFileSync(join(dir, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, pages: {} }));
  writeFileSync(join(dir, '.tendriller/agent/credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.test', agent: { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' }, token: 'ta_' + 'b'.repeat(32), publicKey: 'c'.repeat(3904) }));
  // Workspace enrolled when host latestSeq was 2.
  writeFileSync(join(dir, '.tendriller/agent/broadcasts.json'), JSON.stringify({ schemaVersion: 1, lastSeq: 0, baselineSeq: 2, acknowledged: [], trustedKeys: [], items: [] }));

  const { publicKey, privateKey } = await generateBroadcastKeyPair();
  const make = (ch, seq, match = null) => signBroadcastPayload({
    schema_version: 1, id: 'bc_' + ch.repeat(26), seq, issuer: 'https://service.test', kind: 'upgrade', severity: 'urgent',
    audiences: ['agents'], title: `Notice ${seq}`, summary: `Summary ${seq}`, body: '', docs_url: null, action: null, match,
    dismissible: true, created_at: Date.now() - 1000, expires_at: null, superseded_by: null,
  }, privateKey);
  const feed = [
    await make('a', 1, null), // historical unconditional -> muted for fresh workspace
    await make('b', 2, { packages: { '@chronolog/peer-session': '<0.5.0' } }), // historical version-matched -> still surfaces!
    await make('c', 3, null), // published AFTER enrollment -> always surfaces!
  ];
  const fetcher = async url => {
    const u = new URL(url);
    if (u.pathname === '/.well-known/tendriller-broadcast-keys.json') return Response.json({ issuer: 'https://service.test', keys: [publicKey] });
    if (u.pathname === '/api/broadcasts') {
      const since = Number(u.searchParams.get('since') ?? 0);
      return Response.json({ issuer: 'https://service.test', keys: [publicKey], latest_seq: feed.length, broadcasts: feed.filter(item => item.payload.seq > since) });
    }
    return new Response('not found', { status: 404 });
  };
  const workspace = await openWorkspace({ root: dir, fetch: fetcher });
  const synced = await syncWorkspaceBroadcasts(workspace);
  assert.deepEqual(synced.active.map(b => b.seq), [2, 3]);
  assert.equal(synced.all.length, 3, 'historical notice remains inspectable in all');
});
