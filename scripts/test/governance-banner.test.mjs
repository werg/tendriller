import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostedAgentCount } from '../../docs/tutorial/shared/helpers/governance.mjs';

// The governance banner counts hosted assistants from the roster `runtime.agents.snapshot()`
// returns (`PageAgentRoster`: `agents` with `kind` 'workspace' or 'hosted-mcp'). It once read
// `agents.list()` and `agents.roster`, which the runtime does not have, so the count was always 0.
test('the hosted-MCP count comes from the runtime agent roster', () => {
  const roster = { type: 'agents', version: 1, primary_agent_id: null, agents: [
    { id: 'a1', handle: 'scribe', kind: 'workspace' },
    { id: 'a2', handle: 'assistant', kind: 'hosted-mcp' },
    { id: 'a3', handle: 'reviewer', kind: 'hosted-mcp' },
  ] };
  assert.equal(hostedAgentCount(roster), 2);
  assert.equal(hostedAgentCount({ agents: [{ kind: 'workspace' }] }), 0);
  assert.equal(hostedAgentCount({ agents: [] }), 0);
  assert.equal(hostedAgentCount(null), 0);
  assert.equal(hostedAgentCount(undefined), 0);
});
