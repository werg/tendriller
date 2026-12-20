import { expect, it } from 'vitest';
import { create, inDO } from './helpers';
import { applyPageSessionRevocation } from '../src/page-session-revocation';
import { revokeSponsoredAgentGrants } from '../src/agent-grants';

const AGENT_A = 'ag_' + 'a'.repeat(26), AGENT_B = 'ag_' + 'b'.repeat(26), AGENT_O = 'ag_' + 'c'.repeat(26);

function seedGrant(t: Parameters<Parameters<typeof inDO>[1]>[0], agentId: string, grantedBy: string) {
  t.db.run(`INSERT INTO agent_grants (agent_id, handle, bio, public_key, wrap_key, scopes, revision, granted_by, granted_at)
    VALUES (?, ?, '', 'pk', 'wk', '["participant"]', 1, ?, ?)`, agentId, `agent-${agentId.slice(3, 7)}`, grantedBy, t.now());
}
const grants = (t: Parameters<Parameters<typeof inDO>[1]>[0]) =>
  t.db.all<{ agent_id: string }>('SELECT agent_id FROM agent_grants ORDER BY agent_id').map(r => r.agent_id);

it('a member removed from the Team takes the agents it added with it; the owner\'s agents stay', async () => {
  const h = await create();
  const left = await inDO(h.id, async t => {
    t.db.run('DELETE FROM agent_grants');
    t.db.run("INSERT INTO guest_accounts (account_id, link_id, approved, created_at) VALUES ('acct_member', '__org__', 1, ?)", t.now());
    seedGrant(t, AGENT_A, 'member:acct_member');
    seedGrant(t, AGENT_O, 'owner');
    await applyPageSessionRevocation(t, 'acct_member', { id: 1, token: 'tok', owner_account: t.db.get<string | null>('owner_account', null) }, false);
    return grants(t);
  });
  expect(left).toEqual([AGENT_O]);
});

it('a member who still stands on the page through another link keeps the agents it added', async () => {
  const h = await create();
  const left = await inDO(h.id, async t => {
    t.db.run('DELETE FROM agent_grants');
    t.db.run("INSERT INTO guest_accounts (account_id, link_id, approved, created_at) VALUES ('acct_still', 'l_other', 1, ?)", t.now());
    seedGrant(t, AGENT_B, 'member:acct_still');
    seedGrant(t, AGENT_A, 'member:acct_gone');
    await revokeSponsoredAgentGrants(t, ['acct_still', 'acct_gone'], 'owner:test');
    return grants(t);
  });
  expect(left).toEqual([AGENT_B]);
});
