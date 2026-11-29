import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cp, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { claudeHook, claudeHooksConfig, detectHost, messageInstructions, sessionIdFrom } from '../lib/companion.mjs';

const starter = fileURLToPath(new URL('../../../docs/tutorial/', import.meta.url));
async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'companion-'));
  await cp(join(starter, 'templates'), join(root, 'templates'), { recursive: true });
  return { root, paths: { secret: join(root, '.tendriller') }, config: { agent: { handle: 'helper' } } };
}

test('the session id comes from --agent-session, then Claude Code, then TENDRIL_SESSION; the host from its variables', () => {
  assert.equal(sessionIdFrom({ 'agent-session': 'x1' }, { CLAUDE_CODE_SESSION_ID: 'c1' }), 'x1');
  assert.equal(sessionIdFrom({}, { CLAUDE_CODE_SESSION_ID: 'c1', TENDRIL_SESSION: 't1' }), 'c1');
  assert.equal(sessionIdFrom({}, { TENDRIL_SESSION: 't1' }), 't1');
  assert.equal(sessionIdFrom({}, {}), null);
  assert.throws(() => sessionIdFrom({ 'agent-session': 'has spaces' }, {}), { code: 'session_id_invalid' });
  assert.equal(detectHost({ CLAUDE_CODE_SESSION_ID: 'c' }), 'claude-code');
  assert.equal(detectHost({ CODEX_THREAD_ID: 't' }), 'codex');
  assert.equal(detectHost({}), 'agent');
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

test('hooks: no session page means no output after start; start explains the rules and templates and exports the workspace', async () => {
  const ws = await workspace();
  assert.equal(await claudeHook(ws, 'post-tool', {}, { input: { session_id: 's-1' } }), undefined);
  assert.equal(await claudeHook(ws, 'stop', {}, { input: { session_id: 's-1', stop_hook_active: false } }), undefined);
  assert.equal(await claudeHook(ws, 'stop', {}, { input: {} }), undefined, 'no session id: nothing to do');
  const envFile = join(ws.root, 'claude-env');
  process.env.CLAUDE_ENV_FILE = envFile;
  try {
    const started = await claudeHook(ws, 'session-start', {}, { input: { session_id: 's-1', source: 'startup', cwd: '/repo' } });
    const context = started.hookSpecificOutput.additionalContext;
    assert.equal(started.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.match(context, /a one-off question gets no page/);
    for (const name of ['session', 'session-chat', 'session-monitor', 'session-review', 'session-brief']) assert.match(context, new RegExp(`- ${name}: `));
    assert.doesNotMatch(context, /- notes: /, 'only session templates are offered');
    const env = await readFile(envFile, 'utf8');
    assert.match(env, /^export TENDRIL_WORKSPACE=/m);
    assert.match(env, /^export PATH=".*node_modules\/\.bin":"\$PATH"$/m);
    const record = JSON.parse(await readFile(join(ws.root, '.tendriller', 'sessions', (await import('node:crypto')).createHash('sha256').update('s-1').digest('hex').slice(0, 32) + '.json'), 'utf8'));
    assert.equal(record.host, 'claude-code'); assert.equal(record.cwd, '/repo');
  } finally { delete process.env.CLAUDE_ENV_FILE; }
});

test('hooks-config names every hook with absolute commands and bounded timeouts', async () => {
  const ws = await workspace();
  const config = claudeHooksConfig(ws, { cli: '/opt/tendril.mjs', eager: true });
  assert.deepEqual(Object.keys(config.hooks), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']);
  assert.equal(config.hooks.SessionStart[0].matcher, 'startup|resume|clear|compact');
  assert.match(config.hooks.SessionStart[0].hooks[0].command, /^node "\/opt\/tendril\.mjs" --workspace ".+" session hook session-start --eager$/);
  assert.match(config.hooks.Stop[0].hooks[0].command, /session hook stop$/);
  for (const [, [entry]] of Object.entries(config.hooks)) assert.ok(entry.hooks[0].timeout <= 30);
  assert.equal(config.env.TENDRIL_WORKSPACE, ws.root);
  assert.throws(() => claudeHooksConfig(ws, {}), { code: 'tendril_cli_missing' });
});
