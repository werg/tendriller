import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectWaitMessages, harnessHook, installSessionHooks, readSessionRecord, sessionIdFrom,
  type PageMessage,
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
