import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectWaitMessages, detectHost, harnessHook, harnessHooksConfig, installSessionHooks,
  messageInstructions, readSessionRecord, sessionIdFrom, tellPeople,
} from '../lib/companion.mjs';
import { acquireLease, sweepLeases } from '../lib/session-leases.mjs';
import { clearDefaultWorkspace, findSessionWorkspace, readDefaultWorkspace, writeDefaultWorkspace } from '../lib/workspace.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import { copyStarterTemplates } from './support/starter-templates.mjs';
import { carrying } from '../../../scripts/test/helpers/present.mjs';

/** A workspace with the starter's templates, removed when the test `t` ends.
 * @returns {Promise<import('../lib/workspace.mjs').Workspace>} a partial fake: its folders and the agent's handle */
async function workspace(t) {
  const root = tempDir(t, 'companion-');
  await copyStarterTemplates(join(root, 'templates'));
  return fake({ root, paths: { secret: join(root, '.tendriller'), agent: join(root, '.tendriller', 'agent'), owner: join(root, '.tendriller', 'agent', 'owner') }, config: { agent: { handle: 'helper' } } });
}

test('the session id comes from --agent-session, then harness variables (Claude, Codex, Antigravity), then TENDRIL_SESSION', () => {
  assert.equal(sessionIdFrom({ 'agent-session': 'x1' }, { CLAUDE_CODE_SESSION_ID: 'c1' }), 'x1');
  assert.equal(sessionIdFrom({}, { CLAUDE_CODE_SESSION_ID: 'c1', TENDRIL_SESSION: 't1' }), 'c1');
  assert.equal(sessionIdFrom({}, { CODEX_THREAD_ID: 'cx-thread-1', TENDRIL_SESSION: 't1' }), 'cx-thread-1');
  assert.equal(sessionIdFrom({}, { CODEX_SESSION_ID: 'cx-sess-1' }), 'cx-sess-1');
  assert.equal(sessionIdFrom({}, { ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-1' }), 'agy-conv-1');
  assert.equal(sessionIdFrom({}, { TENDRIL_SESSION: 't1' }), 't1');
  assert.equal(sessionIdFrom({}, {}), null);
  assert.throws(() => sessionIdFrom({ 'agent-session': 'has spaces' }, {}), { code: 'session_id_invalid' });
  assert.equal(detectHost({ CLAUDE_CODE_SESSION_ID: 'c' }), 'claude-code');
  assert.equal(detectHost({ CODEX_THREAD_ID: 't' }), 'codex');
  assert.equal(detectHost({ CODEX_SESSION_ID: 's' }), 'codex');
  assert.equal(detectHost({ ANTIGRAVITY_CONVERSATION_ID: 'a' }), 'antigravity');
  assert.equal(detectHost({}), 'agent');
});

test('an ask notifies the page of a session ref, which names only the slug', async t => {
  const calls = [];
  /** @type {import('../lib/workspace.mjs').Workspace} */
  const ws = fake({ ...await workspace(t), page: async ref => ({ id: 'id-of-' + ref }),
    client: async () => ({ page: id => ({ request: async (path, options) => { calls.push([id, path, options.method]); return { notified: 2 }; } }) }) });
  assert.deepEqual(await tellPeople(ws, { slug: 'notes' }), { notified: 2 });
  assert.deepEqual(calls, [['id-of-notes', '/attention', 'POST']]);
  assert.deepEqual(await tellPeople({ ...ws, page: async () => { throw Error('gone'); } }, { slug: 'notes' }), { notified: 0 });
});

test('a receiver can recover pending requests after waiter output is lost', async t => {
  const ws = await workspace(t);
  /** @type {import('../lib/companion.mjs').PageMessage[]} only the ids matter here */
  const messages = fake([{ author: 'alice', operationId: 'message-1' }, { author: 'bob', operationId: 'message-1' }]);
  const id = 'session-proof';
  assert.deepEqual(await collectWaitMessages(ws, id, messages.slice(0, 1)), messages.slice(0, 1));
  assert.deepEqual(await collectWaitMessages(ws, id, messages, { replayPending: true }), messages);
  assert.deepEqual((await readSessionRecord(ws, id)).delivered, ['alice:message-1']);
  assert.deepEqual(await collectWaitMessages(ws, id, messages), messages.slice(1));
  assert.deepEqual(await collectWaitMessages(ws, id, [], { replayPending: true }), []);
  assert.deepEqual(await collectWaitMessages(ws, 'new-session', messages, { replayPending: true }), messages);
  assert.equal(await readSessionRecord(ws, 'new-session'), null);
});

test('page messages become instructions that name each id and explain quick actions', () => {
  const text = messageInstructions([
    { author: 'a', operationId: 'm1', atMs: 0, text: 'Use   port\n8080', kind: 'chat' },
    { author: 'a', operationId: 'm2', atMs: 0, text: 'Please pause', kind: 'control', action: 'pause' },
    { author: 'a', operationId: 'm3', atMs: 0, text: 'Approved “Deploy?”', kind: 'decision', decision: { id: 'd1', decision: 'approve' } },
  ]);
  assert.match(text, /Use port 8080 \(id m1\)/);
  assert.match(text, /CONTROL pause: Please pause \(id m2\)/);
  assert.match(text, /DECISION on d1: Approved “Deploy\?” \(id m3\)/);
  assert.match(text, /PAUSE requested/);
  assert.match(text, /tendril session reply --to <id>/);
  assert.doesNotMatch(text, /STOP requested/);
});

test('Claude Code hooks: no session page means no output after start; start explains rules/templates and exports workspace', async t => {
  const ws = await workspace(t);
  assert.equal(await harnessHook(ws, 'post-tool', { harness: 'claude' }, { input: { session_id: 's-1' } }), undefined);
  assert.equal(await harnessHook(ws, 'stop', { harness: 'claude' }, { input: { session_id: 's-1', stop_hook_active: false } }), undefined);
  assert.equal(await harnessHook(ws, 'stop', { harness: 'claude' }, { input: {} }), undefined, 'no session id: nothing to do');
  const envFile = join(ws.root, 'claude-env');
  process.env.CLAUDE_ENV_FILE = envFile;
  try {
    const started = await harnessHook(ws, 'session-start', { harness: 'claude' }, { input: { session_id: 's-1', source: 'startup', cwd: '/repo' } });
    const context = started.hookSpecificOutput.additionalContext;
    assert.equal(started.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(context, /a one-off question gets no page/);
    assert.match(context, /- session: /);
    assert.match(context, /Presets \(--preset\): brief, chat, monitor, review/);
    assert.doesNotMatch(context, /- notes: /, 'only session templates are offered');
    const env = await readFile(envFile, 'utf8');
    assert.match(env, /^export TENDRIL_WORKSPACE=/m);
    assert.doesNotMatch(env, /export PATH/, 'a process that does not know its own CLI leaves PATH alone');
    const record = JSON.parse(await readFile(join(ws.root, '.tendriller', 'sessions', (await import('node:crypto')).createHash('sha256').update('s-1').digest('hex').slice(0, 32) + '.json'), 'utf8'));
    assert.equal(record.host, 'claude-code'); assert.equal(record.cwd, '/repo');
  } finally { delete process.env.CLAUDE_ENV_FILE; }
});

test('the session-start hook hands later shell commands the CLI and runtime that ran it, not whichever node is on PATH', async t => {
  // Regression: the hook put the workspace's node_modules/.bin first on PATH. In a shell whose `node`
  // was 22, every later `tendril` then exited with node_unsupported, though a working CLI was installed.
  const ws = await workspace(t);
  const bin = join(ws.root, 'node_modules', '@tendriller', 'tools', 'bin'), oldNode = join(ws.root, 'old-node');
  await mkdir(bin, { recursive: true });
  await mkdir(oldNode, { recursive: true });
  for (const name of ['tendril', 'git-remote-tendril'])
    await writeFile(join(bin, `${name}.mjs`), `console.log(JSON.stringify([${JSON.stringify(name)}, process.execPath, ...process.argv.slice(2)]));\n`);
  await writeFile(join(oldNode, 'node'), '#!/bin/sh\necho "an old node ran" >&2\nexit 1\n', { mode: 0o755 });
  const envFile = join(ws.root, 'claude-env');
  process.env.CLAUDE_ENV_FILE = envFile;
  try { await harnessHook(ws, 'session-start', { harness: 'claude' }, { input: { session_id: 's-path', source: 'startup', cwd: '/repo' } }); }
  finally { delete process.env.CLAUDE_ENV_FILE; }
  assert.doesNotMatch(await readFile(envFile, 'utf8'), /node_modules/);
  for (const name of ['tendril', 'git-remote-tendril']) {
    const output = execFileSync('/bin/sh', ['-c', `. "$ENV_FILE"; ${name} "it's one argument"`],
      { encoding: 'utf8', env: { ENV_FILE: envFile, PATH: `${oldNode}:/usr/bin:/bin` } });
    assert.deepEqual(JSON.parse(output), [name, process.execPath, "it's one argument"]);
  }
});

test('Codex and Antigravity hooks format startup context natively and release leases on session end / idle stop', async t => {
  const ws = await workspace(t);
  // Codex SessionStart -> hookSpecificOutput.additionalContext with --agent-session hint
  const codexStart = await harnessHook(ws, 'session-start', { harness: 'codex' }, {
    input: { session_id: '01a23341-0000-7000-8000-000000000001', source: 'startup', cwd: '/repo' },
  });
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
  });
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

test('hooks-config generates local and portable configs for Claude, Codex, Antigravity, and all', async t => {
  const ws = await workspace(t);
  const config = carrying(harnessHooksConfig(ws, { harness: 'claude', cli: '/opt/tendril.mjs', eager: true }), 'hooks', 'env');
  assert.deepEqual(Object.keys(config.hooks), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']);
  assert.equal(config.hooks.SessionStart[0].matcher, 'startup|resume|clear|compact');
  assert.match(config.hooks.SessionStart[0].hooks[0].command, /^"[^"]*node[^"]*" "\/opt\/tendril\.mjs" --workspace ".+" session hook session-start --eager$/);
  assert.match(config.hooks.Stop[0].hooks[0].command, /session hook stop$/);
  for (const [, [entry]] of Object.entries(config.hooks)) assert.ok(entry.hooks[0].timeout <= 30);
  assert.equal(config.env.TENDRIL_WORKSPACE, ws.root);
  assert.throws(() => harnessHooksConfig(ws, { harness: 'claude' }), { code: 'tendril_cli_missing' });

  const allPortable = carrying(harnessHooksConfig(ws, { harness: 'all', portable: true }), 'claude', 'codex', 'antigravity');
  assert.equal(allPortable.claude.file, '.claude/settings.json');
  assert.equal(allPortable.codex.file, '.codex/hooks.json');
  assert.equal(allPortable.antigravity.file, '.agents/hooks.json');
  assert.equal(allPortable.claude.config.env, undefined, 'portable config has no machine-specific env paths');
  assert.match(allPortable.claude.config.hooks.SessionStart[0].hooks[0].command, /^command -v tendril >\/dev\/null 2>&1 \|\| exit 0; tendril session hook session-start \|\| exit 0$/);
  assert.match(allPortable.codex.config.hooks.Stop[0].hooks[0].command, /^command -v tendril >\/dev\/null 2>&1 \|\| exit 0; tendril session hook --harness codex stop \|\| exit 0$/);
  assert.match(allPortable.antigravity.config['tendriller-session'].PreInvocation[0].command, /^command -v tendril >\/dev\/null 2>&1 \|\| exit 0; tendril session hook --harness antigravity pre-invocation \|\| exit 0$/);
});

test('session install merges into existing repo hook files without clobbering unrelated user hooks', async t => {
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

test('findSessionWorkspace resolves TENDRIL_WORKSPACE, .tendriller-workspace pointer, and user default', async t => {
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

test('ended session hooks do not re-acquire leases on subsequent Stop or PreInvocation', async t => {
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
