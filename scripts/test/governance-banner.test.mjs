import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeGovernance, hostedAgentCount } from '../../docs/tutorial/shared/helpers/governance.mjs';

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

// `admission.state` says whether a page's data is unencrypted with `canOpenAccess`. The banner once
// read a `privateLog` field it does not have, so it called every public page end-to-end encrypted.
test('a page whose data is unencrypted is never described as encrypted', async () => {
  const session = (/** @type {boolean} */ canOpenAccess, access = 'private') => ({ extensions: { call: async () => ({ phase: 'admitted', administrator: false, paranoid: false, canOpenAccess, access, members: [] }) } });
  const open = await describeGovernance(session(true));
  assert.equal(open.badge, 'Unencrypted · Member-gated');
  assert.equal(open.deviatesFromDefaultPrivacy, true);
  // Nor is a page anyone can open described as members only
  assert.equal((await describeGovernance(session(true, 'read'))).badge, 'Public · Anyone can read');
  assert.equal((await describeGovernance(session(true, 'write-anonymous'))).title, 'Anyone can edit this page');
  const sealed = await describeGovernance(session(false));
  assert.equal(sealed.badge, 'Private · E2EE');
  assert.equal(sealed.deviatesFromDefaultPrivacy, false);
});
