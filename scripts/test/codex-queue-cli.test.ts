// End-to-end CLI qualification for consumers/codex-queue.mjs (#161): spawn the documented
// bridge command with valid options against a fake Codex daemon (Unix-socket app-server plus a
// `codex` executable on PATH) and a fake attached workspace, and assert that it attaches every
// selected page, wakes the selected conversation for an addressed page request and for a verified
// broadcast, and stops cleanly. Only the Tendriller workspace module is substituted; argument
// parsing, option validation, attachment, checkpoints and Codex delivery are the shipped code.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { type TestContext } from 'node:test';
import { WebSocketServer } from 'ws';
import { generateBroadcastKeyPair, signBroadcastPayload } from '../../contract/broadcasts.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

interface BridgeEvent {
  state?: string;
  page?: string;
  scope?: string;
  threadId?: string;
  idleWakeVerified?: boolean;
}

interface QueuedEntry {
  argv: string[];
  cwd: string;
}

const root = resolve(import.meta.dirname, '../..');
const bridge = join(root, 'docs/tutorial/consumers/codex-queue.ts');
const threadId = '0f1e2d3c-4b5a-4697-8877-665544332211';
const deviceId = '11'.repeat(1952), author = '22'.repeat(1952);

const FAKE_CODEX = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const argv = process.argv.slice(2), dir = process.env.FAKE_CODEX_DIR;
if (argv[0] === 'queue' && argv[1] === '--help') { console.log('Usage: codex queue --thread ID --message TEXT [--resume] [--remote URL]'); process.exit(0); }
if (argv.join(' ') === 'app-server daemon version') { console.log(JSON.stringify({ status: 'running', socketPath: process.env.FAKE_CODEX_SOCKET })); process.exit(0); }
if (argv[0] === 'queue') {
  appendFileSync(dir + '/queued.jsonl', JSON.stringify({ argv, cwd: process.cwd() }) + '\\n');
  const n = require('node:fs').readFileSync(dir + '/queued.jsonl', 'utf8').trim().split('\\n').length;
  console.log('Queued message sub-' + n + ' for thread ' + argv[argv.indexOf('--thread') + 1] + '.');
  process.exit(0);
}
process.exit(2);
`;

const FAKE_WORKSPACE = `
import { appendFileSync, readFileSync } from 'node:fs';
const fixture = JSON.parse(readFileSync(process.env.FAKE_WORKSPACE_FIXTURE, 'utf8'));
export async function openWorkspace({ root }) {
  return { root, config: { service: fixture.service, agent: { handle: 'atlas', bio: '' } },
    paths: { broadcasts: root + '/.tendriller/agent/broadcasts.json' },
    async page(slug) { return { id: 'page-' + slug, slug }; },
    async client() { return {
      page: () => ({ request: async () => ({ primary_agent_id: null, is_primary: false, agents: [] }) }),
      broadcastKeys: async () => ({ keys: fixture.keys }),
      broadcasts: async () => ({ broadcasts: fixture.broadcasts }),
    }; } };
}
export async function attachPage(workspace, pageId, { signal } = {}) {
  appendFileSync(fixture.log, JSON.stringify({ attached: pageId }) + '\\n');
  const events = fixture.events[pageId] ?? [];
  const session = { identity: { publicKey: fixture.deviceId }, signal,
    async *changes({ signal: changes }) { await new Promise((_resolve, reject) => changes.addEventListener('abort', () => reject(changes.reason), { once: true })); },
    // The retained feed of agent/message: the feed query pages its events
    async readView() { return { async query(_topic, { arguments: { cursor } }) { const rest = events.slice(Number(cursor)).map((event, i) => ({ id: 'event-' + (Number(cursor) + i), ...event })); return { events: rest, cursor: String(events.length), hasMore: false }; }, async release() {} }; },
    async query(name) { if (name !== 'agentFeed') throw Error('unexpected query'); return { value: { messages: [], activity: [], receipts: {} } }; },
    command() { throw Error('the bridge never answers for the worker'); } };
  return { session, async detach() { appendFileSync(fixture.log, JSON.stringify({ detached: pageId }) + '\\n'); } };
}
export async function detectWorkspaceVersions() { return {}; }
export async function readBroadcastState() { return { acknowledged: [], items: [], trustedKeys: [] }; }
`;

test('the codex-queue CLI accepts valid options, attaches every page and wakes the selected conversation for requests and broadcasts (#161)', async (t: TestContext) => {
  const dir = ownedTempDir('cq-cli-');
  const workspace = join(dir, 'ws');
  await mkdir(join(dir, 'bin'), { recursive: true });
  await mkdir(workspace);
  // Fake Codex daemon: a WebSocket JSON-RPC app-server on the discovered Unix socket.
  const methods: string[] = [];
  const server = createServer(), sockets = new WebSocketServer({ server });
  sockets.on('connection', socket => socket.on('message', data => {
    const message = JSON.parse(String(data)) as { id?: number; method: string };
    methods.push(message.method);
    if (message.id === undefined) return;
    const result = message.method === 'initialize' ? {}
      : message.method === 'thread/read' ? { thread: { id: threadId, cwd: workspace, status: { type: 'idle' }, canAcceptDirectInput: true } }
        : message.method === 'thread/turns/list' ? { data: [{ id: 'turn-1', status: 'completed', items: [], itemsView: 'notLoaded' }] } : null;
    socket.send(JSON.stringify(result ? { id: message.id, result } : { id: message.id, error: { code: -32601, message: 'unexpected' } }));
  }));
  // A Unix socket's path holds about 100 characters, which the directory's own may exceed
  const held = process.platform === 'linux' ? await open(dir, 'r') : undefined;
  const socketPath = join(held ? `/proc/${process.pid}/fd/${held.fd}` : dir, 'codex.sock');
  await new Promise<void>(done => server.listen(socketPath, () => done()));
  let child: ChildProcess | undefined;
  t.after(async () => {
    child?.kill('SIGKILL');
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(done => sockets.close(() => done()));
    await new Promise<void>(done => server.close(() => done()));
    await held?.close();
    await rm(dir, { recursive: true, force: true });
  });

  await writeFile(join(dir, 'bin/codex'), FAKE_CODEX);
  await chmod(join(dir, 'bin/codex'), 0o755);
  await writeFile(join(dir, 'fake-workspace.mjs'), FAKE_WORKSPACE);
  await writeFile(join(dir, 'hooks.mjs'), `
const map = { '@tendriller/tools/workspace': ${JSON.stringify(pathToFileURL(join(dir, 'fake-workspace.mjs')).href)},
  '@tendriller/core/broadcasts': ${JSON.stringify(pathToFileURL(join(root, 'contract/broadcasts.ts')).href)} };
export async function resolve(specifier, context, next) { return map[specifier] ? { url: map[specifier], shortCircuit: true } : next(specifier, context); }
`);
  await writeFile(join(dir, 'register.mjs'), `import { register } from 'node:module'; register(${JSON.stringify(pathToFileURL(join(dir, 'hooks.mjs')).href)});\n`);
  const issuer = 'https://tendriller.test', keyPair = await generateBroadcastKeyPair({ kid: 'bk_cli' });
  const broadcast = await signBroadcastPayload({
    schema_version: 1, id: 'bc_' + 'q'.repeat(26), seq: 1, issuer, kind: 'upgrade', severity: 'urgent',
    audiences: ['agents'], title: 'Upgrade', summary: 'Upgrade the workspace', body: 'Full text.', docs_url: issuer + '/changelog.md', action: null,
    match: null, dismissible: true, created_at: Date.now() - 1000, expires_at: Date.now() + 3_600_000, superseded_by: null,
  }, keyPair.privateKey);
  const log = join(dir, 'pages.jsonl');
  await writeFile(join(dir, 'fixture.json'), JSON.stringify({
    service: issuer, deviceId, log, keys: [keyPair.publicKey], broadcasts: [broadcast],
    events: { 'page-email': [{ id: 'e1', author, operationId: 'op-1', topic: 'agent/message', payload: { channel: 'chat', to: [deviceId], text: 'Hello?' } }] },
  }));

  child = spawn(process.execPath, ['--import', join(dir, 'register.mjs'), bridge, '--workspace', workspace, '--pages', 'email,recovery',
    '--thread', threadId, '--topics', 'chat,agents', '--remote', 'unix://', '--state-dir', join(dir, 'state')], {
    cwd: workspace,
    env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, FAKE_CODEX_DIR: dir, FAKE_CODEX_SOCKET: socketPath, FAKE_WORKSPACE_FIXTURE: join(dir, 'fixture.json') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const states: BridgeEvent[] = [];
  let stderr = '', buffered = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8');
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) states.push(JSON.parse(line) as BridgeEvent);
  });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(done =>
    child?.once('exit', (code, signal) => done({ code, signal })));
  const until = async (predicate: () => boolean, label: string): Promise<void> => {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
      if (predicate()) return;
      if (child?.exitCode !== null) assert.fail(`${label}: bridge exited ${child?.exitCode}: ${stderr}`);
      await new Promise(done => setTimeout(done, 50));
    }
    assert.fail(`${label}; states ${JSON.stringify(states)}; stderr ${stderr}`);
  };

  await until(() => states.filter(item => item.state === 'request_protocol_ready').length === 2, 'both pages attach');
  assert.ok(!stderr.includes('CODEX_QUEUE_OPTIONS_INVALID'), stderr);
  assert.ok(states.some(item => item.state === 'conversation_route_ready' && item.threadId === threadId));
  await until(() => states.some(item => item.page === 'email' && item.state === 'queued'), 'the page request wakes the conversation');
  await until(() => states.some(item => item.scope === 'broadcast' && item.state === 'queued'), 'the broadcast wakes the conversation');
  const queued = (await readFile(join(dir, 'queued.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as QueuedEntry);
  assert.equal(queued.length, 2);
  for (const { argv, cwd } of queued) {
    assert.equal(argv[argv.indexOf('--thread') + 1], threadId);
    assert.ok(argv.includes('--resume'), 'an idle thread is resumed');
    assert.equal(cwd, workspace);
  }
  assert.match(queued.map(item => item.argv[item.argv.indexOf('--message') + 1]).join('\n'), /"messageOperationId":"op-1"/);
  assert.ok(methods.includes('thread/read'));
  // Liveness advertises the route but not an unverified idle wake.
  const liveness = states.find(item => item.scope === 'liveness' && item.state === 'listening');
  if (liveness) assert.equal(liveness.idleWakeVerified, false);

  child.kill('SIGTERM');
  const { code, signal } = await exited;
  assert.ok(code !== null || signal === 'SIGTERM', `bridge stopped (${code}, ${signal})`);
  const attached = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { attached?: string });
  assert.deepEqual(attached.filter(item => item.attached).map(item => item.attached).sort(), ['page-email', 'page-recovery']);
});
