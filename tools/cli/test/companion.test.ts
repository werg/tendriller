import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  attachMessageAuthors, collectWaitMessages, harnessHook, hubMessageInstructions, installSessionHooks,
  messageInstructions, readSessionRecord, sessionIdFrom,
  type PageMember, type PageMessage,
} from '../lib/companion.ts';
import { acquireLease, sweepLeases } from '../lib/session-leases.ts';
import { clearDefaultWorkspace, findSessionWorkspace, readDefaultWorkspace, writeDefaultWorkspace, type Workspace } from '../lib/workspace.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { copyStarterTemplates } from './support/starter-templates.ts';

/** A workspace with the starter's templates, removed when the test `t` ends. */
async function workspace(t: TestContext): Promise<Workspace> {
  const root = tempDir(t, 'companion-');
  await copyStarterTemplates(join(root, 'templates'));
  return fake<Workspace>({
    root,
    paths: {
      secret: join(root, '.tendriller'),
      agent: join(root, '.tendriller', 'agent'),
      owner: join(root, '.tendriller', 'agent', 'owner'),
    },
    config: { agent: { handle: 'helper' } },
  });
}

test('an explicit --agent-session wins over the harness variables, and a malformed id is refused', () => {
  assert.equal(sessionIdFrom({ 'agent-session': 'x1' }, { CLAUDE_CODE_SESSION_ID: 'c1' }), 'x1');
  assert.equal(sessionIdFrom({}, { CLAUDE_CODE_SESSION_ID: 'c1', TENDRIL_SESSION: 't1' }), 'c1');
  assert.throws(() => sessionIdFrom({ 'agent-session': 'has spaces' }, {}), { code: 'session_id_invalid' });
});

test('a receiver can recover pending requests after waiter output is lost', async (t) => {
  const ws = await workspace(t);
  const messages = fake<PageMessage[]>([{ author: 'alice', operationId: 'message-1' }, { author: 'bob', operationId: 'message-1' }]);
  const id = 'session-proof';
  assert.deepEqual(await collectWaitMessages(ws, id, messages.slice(0, 1)), messages.slice(0, 1));
  assert.deepEqual(await collectWaitMessages(ws, id, messages, { replayPending: true }), messages);
  assert.deepEqual((await readSessionRecord(ws, id))?.delivered, ['alice:message-1']);
  assert.deepEqual(await collectWaitMessages(ws, id, messages), messages.slice(1));
  assert.deepEqual(await collectWaitMessages(ws, id, [], { replayPending: true }), []);
  assert.deepEqual(await collectWaitMessages(ws, 'new-session', messages, { replayPending: true }), messages);
  assert.equal(await readSessionRecord(ws, 'new-session'), null);
});

test('Claude Code hooks: no session page means no output after start; start exports the workspace', async (t) => {
  const ws = await workspace(t);
  assert.equal(await harnessHook(ws, 'post-tool', { harness: 'claude' }, { input: { session_id: 's-1' } }), undefined);
  assert.equal(await harnessHook(ws, 'stop', { harness: 'claude' }, { input: { session_id: 's-1', stop_hook_active: false } }), undefined);
  assert.equal(await harnessHook(ws, 'stop', { harness: 'claude' }, { input: {} }), undefined, 'no session id: nothing to do');
  const envFile = join(ws.root, 'claude-env');
  process.env.CLAUDE_ENV_FILE = envFile;
  try {
    const started = await harnessHook(ws, 'session-start', { harness: 'claude' }, { input: { session_id: 's-1', source: 'startup', cwd: '/repo' } }) as { hookSpecificOutput: { hookEventName: string } };
    assert.equal(started.hookSpecificOutput.hookEventName, 'SessionStart');
    const env = await readFile(envFile, 'utf8');
    assert.match(env, /^export TENDRIL_WORKSPACE=/m);
    assert.doesNotMatch(env, /export PATH/, 'a process that does not know its own CLI leaves PATH alone');
    const record = JSON.parse(await readFile(join(ws.root, '.tendriller', 'sessions', createHash('sha256').update('s-1').digest('hex').slice(0, 32) + '.json'), 'utf8'));
    assert.equal(record.host, 'claude-code');
    assert.equal(record.cwd, '/repo');
  } finally {
    delete process.env.CLAUDE_ENV_FILE;
  }
});

test('the session-start hook hands later shell commands the CLI and runtime that ran it, not whichever node is on PATH', async (t) => {
  // Regression: the hook put the workspace's node_modules/.bin first on PATH. In a shell whose `node`
  // was 22, every later `tendril` then exited with node_unsupported, though a working CLI was installed.
  const ws = await workspace(t);
  const bin = join(ws.root, 'node_modules', '@tendriller', 'tools', 'bin');
  const oldNode = join(ws.root, 'old-node');
  await mkdir(bin, { recursive: true });
  await mkdir(oldNode, { recursive: true });
  for (const name of ['tendril', 'git-remote-tendril']) {
    await writeFile(join(bin, `${name}.mjs`), `console.log(JSON.stringify([${JSON.stringify(name)}, process.execPath, ...process.argv.slice(2)]));\n`);
  }
  await writeFile(join(oldNode, 'node'), '#!/bin/sh\necho "an old node ran" >&2\nexit 1\n', { mode: 0o755 });
  const envFile = join(ws.root, 'claude-env');
  process.env.CLAUDE_ENV_FILE = envFile;
  try {
    await harnessHook(ws, 'session-start', { harness: 'claude' }, { input: { session_id: 's-path', source: 'startup', cwd: '/repo' } });
  } finally {
    delete process.env.CLAUDE_ENV_FILE;
  }
  assert.doesNotMatch(await readFile(envFile, 'utf8'), /node_modules/);
  for (const name of ['tendril', 'git-remote-tendril']) {
    const output = execFileSync('/bin/sh', ['-c', `. "$ENV_FILE"; ${name} "it's one argument"`],
      { encoding: 'utf8', env: { ENV_FILE: envFile, PATH: `${oldNode}:/usr/bin:/bin` } });
    assert.deepEqual(JSON.parse(output), [name, process.execPath, "it's one argument"]);
  }
});

test('Codex and Antigravity hooks format startup context natively and release leases on session end / idle stop', async (t) => {
  const ws = await workspace(t);
  // Codex SessionStart -> hookSpecificOutput.additionalContext with --agent-session hint
  const codexStart = await harnessHook(ws, 'session-start', { harness: 'codex' }, {
    input: { session_id: '01a23341-0000-7000-8000-000000000001', source: 'startup', cwd: '/repo' },
  }) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(codexStart.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(codexStart.hookSpecificOutput.additionalContext, /--agent-session 01a23341-0000-7000-8000-000000000001/);

  // Codex SessionEnd releases lease even without an initialized page
  await acquireLease(ws, { sessionId: '01a23341-0000-7000-8000-000000000001', host: 'codex' });
  assert.equal((await sweepLeases(ws)).active.length, 1);
  await harnessHook(ws, 'session-end', { harness: 'codex' }, {
    input: { session_id: '01a23341-0000-7000-8000-000000000001', reason: 'other' },
  });
  assert.equal((await sweepLeases(ws)).active.length, 0);

  // Antigravity SessionStart -> injectSteps[{ systemMessage: { systemMessage } }]
  const agyStart = await harnessHook(ws, 'session-start', { harness: 'antigravity' }, {
    input: { conversationId: 'conv-agy-1', hookEventName: 'SessionStart', cwd: '/repo' },
  }) as { injectSteps: { systemMessage: { systemMessage: string } }[] };
  assert.ok(Array.isArray(agyStart.injectSteps));
  assert.match(agyStart.injectSteps[0].systemMessage.systemMessage, /Tendriller session pages/);
  assert.match(agyStart.injectSteps[0].systemMessage.systemMessage, /IsDaemon: false/);

  // Antigravity Stop (fullyIdle, no page) drops any stale lease immediately
  await acquireLease(ws, { sessionId: 'conv-agy-1', host: 'antigravity' });
  assert.equal((await sweepLeases(ws)).active.length, 1);
  const agyStop = await harnessHook(ws, 'stop', { harness: 'antigravity' }, {
    input: { conversationId: 'conv-agy-1', hookEventName: 'Stop', fullyIdle: true, continuationActive: false },
  });
  assert.equal(agyStop, undefined);
  assert.equal((await sweepLeases(ws)).active.length, 0);
});

test('session install merges into existing repo hook files without clobbering unrelated user hooks', async (t) => {
  const ws = await workspace(t);
  const repo = tempDir(t, 'repo-hooks-');
  await mkdir(join(repo, '.claude'), { recursive: true });
  await mkdir(join(repo, '.agents'), { recursive: true });
  await writeFile(join(repo, '.claude', 'settings.json'), JSON.stringify({
    permissions: { allow: ['Bash(npm test)'] },
    hooks: {
      PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: './scripts/lint.sh' }] }],
    },
  }, null, 2));
  await writeFile(join(repo, '.agents', 'hooks.json'), JSON.stringify({
    'custom-lint': { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }] },
  }, null, 2));

  const first = await installSessionHooks(ws, { repo, harness: 'all', portable: true });
  assert.equal(first.files.length, 3);
  assert.ok(existsSync(join(repo, '.codex', 'hooks.json')));

  const claude = JSON.parse(await readFile(join(repo, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(claude.permissions, { allow: ['Bash(npm test)'] });
  assert.equal(claude.hooks.PostToolUse.length, 2, 'kept existing lint hook and added tendril hook');
  assert.equal(claude.hooks.PostToolUse[0].hooks[0].command, './scripts/lint.sh');

  const agy = JSON.parse(await readFile(join(repo, '.agents', 'hooks.json'), 'utf8'));
  assert.ok(agy['custom-lint'], 'kept existing antigravity hook');
  assert.ok(agy['tendriller-session'], 'added tendriller-session hook');

  // Re-running install is idempotent (does not duplicate tendril entries).
  await installSessionHooks(ws, { repo, harness: 'all', portable: true });
  const claudeAgain = JSON.parse(await readFile(join(repo, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claudeAgain.hooks.PostToolUse.length, 2);
});

test('findSessionWorkspace resolves TENDRIL_WORKSPACE, .tendriller-workspace pointer, and user default', async (t) => {
  const xdg = tempDir(t, 'tendril-xdg-');
  const wsA = tempDir(t, 'tendril-wsA-');
  const wsB = tempDir(t, 'tendril-wsB-');
  const repo = tempDir(t, 'tendril-repo-');
  await writeFile(join(wsA, 'tendriller.json'), '{"schemaVersion":1}\n');
  await writeFile(join(wsB, 'tendriller.json'), '{"schemaVersion":1}\n');
  const env = { XDG_CONFIG_HOME: xdg };

  assert.equal(findSessionWorkspace({ cwd: repo, env }), null);
  await writeDefaultWorkspace(wsA, { env });
  assert.equal(readDefaultWorkspace({ env }), wsA);
  assert.equal(findSessionWorkspace({ cwd: repo, env }), wsA);

  // Per-repo .tendriller-workspace overrides user default.
  await writeFile(join(repo, '.tendriller-workspace'), `${wsB}\n`);
  assert.equal(findSessionWorkspace({ cwd: repo, env }), wsB);

  // Explicit TENDRIL_WORKSPACE overrides everything.
  assert.equal(findSessionWorkspace({ cwd: repo, env: { ...env, TENDRIL_WORKSPACE: wsA } }), wsA);

  await clearDefaultWorkspace({ env });
  assert.equal(readDefaultWorkspace({ env }), null);
});

test('ended session hooks do not re-acquire leases on subsequent Stop or PreInvocation', async (t) => {
  const ws = await workspace(t);
  const sid = 'ended-sess-1';
  const slug = 'session-ended-1';
  await mkdir(join(ws.root, 'pages', slug), { recursive: true });
  await writeFile(join(ws.root, 'pages', slug, 'instance.json'), JSON.stringify({
    format: 'tendriller-instance/v1',
    template: 'session',
    session: { id: sid, host: 'antigravity' },
  }));
  const recordHash = createHash('sha256').update(sid).digest('hex').slice(0, 32);
  await mkdir(join(ws.paths.secret, 'sessions'), { recursive: true });
  await writeFile(join(ws.paths.secret, 'sessions', `${recordHash}.json`), JSON.stringify({
    id: sid, slug, endedAt: new Date().toISOString(), delivered: [],
  }));

  const stopOut = await harnessHook(ws, 'stop', { harness: 'antigravity' }, {
    input: { conversationId: sid, hookEventName: 'Stop', fullyIdle: true },
  });
  assert.equal(stopOut, undefined);
  const preOut = await harnessHook(ws, 'pre-invocation', { harness: 'antigravity' }, {
    input: { conversationId: sid, hookEventName: 'PreInvocation', invocationNum: 0 },
  });
  assert.equal(preOut, undefined);
  const { active } = await sweepLeases(ws);
  assert.equal(active.length, 0, 'ended session must not re-acquire a lease');
});

test('messageInstructions shows each sender name and role and says members of this page (#222)', () => {
  const aliceKey = 'a'.repeat(64);
  const bobKey = 'b'.repeat(64);
  const members: PageMember[] = [
    { principalHex: aliceKey, displayName: 'Alice Chen', role: 'owner' },
    { principalHex: bobKey, displayName: 'Bob Rivera', role: 'writer' },
  ];

  // Single member with role
  const single = messageInstructions([
    { author: aliceKey, operationId: 'op-1', atMs: 1735689600000, text: 'Run the auth suite next.' },
  ], { members });
  assert.match(single, /New message from members of this page/);
  assert.doesNotMatch(single, /\bthe person\b/i);
  assert.match(single, /from Alice Chen \(owner\): Run the auth suite next\. \(id op-1\)/);
  assert.doesNotMatch(single, /Multiple members/);

  // Multiple distinct members sending conflicting requests (including control & decision)
  const enriched = attachMessageAuthors([
    { author: aliceKey, operationId: 'op-2', atMs: 1735689660000, text: 'Deploy to staging now.' },
    { author: bobKey, operationId: 'op-3', atMs: 1735689720000, kind: 'control', action: 'pause', text: 'Hold the deploy until review.' },
    { author: aliceKey, operationId: 'op-4', atMs: 1735689780000, kind: 'decision', decision: { id: 'd-1', decision: 'approve' }, text: 'Approved' },
  ], members);
  assert.equal(enriched[0].authorName, 'Alice Chen');
  assert.equal(enriched[0].authorRole, 'owner');
  assert.equal(enriched[1].authorName, 'Bob Rivera');
  assert.equal(enriched[1].authorRole, 'writer');

  const multi = messageInstructions(enriched);
  assert.match(multi, /New messages from members of this page/);
  assert.doesNotMatch(multi, /\bthe person\b/i);
  assert.match(multi, /from Alice Chen \(owner\): Deploy to staging now\. \(id op-2\)/);
  assert.match(multi, /from Bob Rivera \(writer\): CONTROL pause: Hold the deploy until review\. \(id op-3\)/);
  assert.match(multi, /from Alice Chen \(owner\): DECISION on d-1: Approved \(id op-4\)/);
  assert.match(multi, /Multiple members \(2\) wrote above/);
  assert.match(multi, /PAUSE requested:/);
});

test('messageInstructions never collapses missing or fallback authors and keeps hub parity (#222)', () => {
  const unnamedA = '11112222' + '0'.repeat(56);
  const unnamedB = '33334444' + '0'.repeat(56);
  const out = messageInstructions([
    { author: unnamedA, operationId: 'op-a', atMs: 1735689600000, text: 'Keep feature flag on.' },
    { author: unnamedB, operationId: 'op-b', atMs: 1735689660000, text: 'Turn feature flag off.' },
    { operationId: 'op-c', atMs: 1735689720000, text: 'Missing author metadata.' },
  ]);
  assert.doesNotMatch(out, /\bthe person\b/i);
  assert.match(out, /from unknown member \(11112222\) \(role unknown\): Keep feature flag on\./);
  assert.match(out, /from unknown member \(33334444\) \(role unknown\): Turn feature flag off\./);
  assert.match(out, /from unverified author \(role unknown\): Missing author metadata\./);
  assert.match(out, /Multiple members \(3\) wrote above/);

  // Hub parity: resolves handle, display name, role, and distinct unnamed fallbacks
  const hubOut = hubMessageInstructions([
    { author: unnamedA, fromHandle: 'alice', operationId: 'hub-1', room: 'review', atMs: 1735689600000, text: 'Check PR #42' },
    { author: unnamedB, operationId: 'hub-2', room: 'main', atMs: 1735689660000, text: 'Pause deploys' },
  ], {
    handle: 'review-pilot',
    slug: 'core-hub',
    members: [
      { principalHex: unnamedA, displayName: 'Alice', role: 'owner' },
      { principalHex: unnamedB, role: 'writer' },
    ],
  });
  assert.match(hubOut, /from members of Project Hub core-hub addressed to @review-pilot/);
  assert.match(hubOut, /#review from Alice \(@alice\) \(owner\)\] Check PR #42 \(id hub-1\)/);
  assert.match(hubOut, /#main from unknown member \(33334444\) \(writer\)\] Pause deploys \(id hub-2\)/);
  assert.match(hubOut, /Multiple members \(2\) wrote above/);
});
