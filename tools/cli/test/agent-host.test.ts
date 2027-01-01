import assert from 'node:assert/strict';
import test from 'node:test';
import { agentHost } from '../lib/agent-host.ts';
import { defaultAgentHandle } from '../lib/access-request.ts';
import { detectHost } from '../lib/companion.ts';
import { listeningHost } from '../lib/page-listening.ts';

test('every part of the CLI names the same agent host', () => {
  for (const [env, host, handle] of [
    [{ CLAUDECODE: '1' }, 'claude-code', 'claude'],
    [{ CLAUDE_CODE_SESSION_ID: 'c1' }, 'claude-code', 'claude'],
    [{ CODEX_THREAD_ID: 't1' }, 'codex', 'codex'],
    [{ CODEX_SANDBOX: 'seatbelt' }, 'codex', 'codex'],
    [{ ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' }, 'antigravity', 'antigravity'],
  ] as const) {
    assert.equal(agentHost(env), host);
    assert.equal(detectHost(env), host);
    assert.equal(listeningHost(env).host, host);
    assert.equal(defaultAgentHandle(env), handle);
  }
  // A Codex home is a folder, set in any shell: it does not say that Codex runs this one
  assert.equal(agentHost({ CODEX_HOME: '/home/a/.codex' }), null);
  assert.equal(detectHost({ TENDRIL_SESSION_HOST: 'pi' }), 'pi');
  assert.equal(detectHost({}), 'agent');
  assert.equal(defaultAgentHandle({ GEMINI_CLI: '1' }), 'gemini');
  assert.equal(defaultAgentHandle({}), 'terminal-agent');
  assert.equal(listeningHost({ CLAUDECODE: '1', CLAUDE_CODE_REMOTE: 'true' }).host, 'claude-cloud');
});
