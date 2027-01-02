// Declared key groups: labels, person/role members and the "who can see this" label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGroupDeclaration, declaredGroups } from '../../session/log-groups.ts';
import { visibilityLabel, visibilityTarget } from '../../docs/tutorial/shared/helpers/visibility.ts';
import { fake } from './helpers/fake.ts';

interface GrantEntry {
  subject: string;
  role: string;
  target: string;
}

const names: Record<string, string> = { acct_owner: 'Alice', acct_reader: 'Bob' };

test('tendril.json groups: labels, selectors, and no topic lists', () => {
  const groups = declaredGroups({ groups: {
    journal: { members: ['owner'], agents: false },
    stats: { members: ['owner', 'account:acct_reader', 'reader'] },
  } });
  assert.deepEqual(groups.journal, { label: 'journal', members: ['owner'], agents: false });
  assert.deepEqual(groups.stats.members, ['account:acct_reader', 'owner', 'role:reader']);
  // A group is the topic of its label and all below it
  assert.throws(() => normalizeGroupDeclaration('x', { members: ['owner'], topics: ['notes'] }), { code: 'group_declaration_invalid' });
  assert.throws(() => normalizeGroupDeclaration('Bad Label', { members: ['owner'] }), { code: 'group_label_invalid' });
  assert.throws(() => normalizeGroupDeclaration('x', { members: ['everyone'] }), { code: 'group_member_invalid' });
});

test('visibility labels name people, never hidden members', () => {
  const me = { publicKey: 'a'.repeat(3904), accountId: 'acct_owner', agent: false, owner: true, self: true };
  const phone = { publicKey: 'b'.repeat(3904), accountId: 'acct_owner', agent: false, owner: true, self: false };
  const agent = { publicKey: 'c'.repeat(3904), agent: true, owner: true, self: false };
  const bob = { publicKey: 'd'.repeat(3904), accountId: 'acct_reader', agent: false, owner: false, self: false };
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [me, phone] }), 'Only you');
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [me, phone, bob] }, { names }), 'You and Bob');
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [me, agent, bob] }, { names }), 'You, Bob and your agent');
  assert.equal(visibilityLabel({ canRead: true, everyone: false, members: [{ ...bob, self: true }, { ...me, self: false }, agent] }, { names }), 'You, Alice and the owner\'s agent');
  assert.equal(visibilityLabel({ canRead: false, everyone: false, members: [] }), 'Not shared with you');
  assert.equal(visibilityLabel({ canRead: true, everyone: true, members: [me] }), 'Everyone on this page');
  assert.deepEqual(visibilityTarget({ group: 'e'.repeat(64) }), { group: 'e'.repeat(64) });
});

test('a role:writer group stops naming @signed-in once the page opens to read', async () => {
  const { logGroupPolicy, groupPolicyAssertions } = await import('../../session/log-groups.ts');
  const { replaceGrantAssertions, keyReaderRevocations } = await import('../../session/log-grants.ts');
  const pageGrants: GrantEntry[] = [
    { subject: '@signed-in', role: 'writer', target: 'page' },
    { subject: 'acct:owner', role: 'owner', target: 'page' },
  ];
  const decl = normalizeGroupDeclaration('team', { members: ['role:writer'] });
  const policy = logGroupPolicy(decl, { pageGrants });
  assert.deepEqual(policy, [{ subject: '@signed-in', role: 'reader' }, { subject: 'acct:owner', role: 'reader' }]);
  // The registers as the genesis writes them: the page grants and the group's cut target
  const grants = new Map<string, GrantEntry>();
  for (const g of [...pageGrants, ...groupPolicyAssertions('g1', policy).filter(a => a.relation === 'grant')]) {
    grants.set(`${g.subject} ${g.role} ${g.target}`, { subject: g.subject, role: g.role, target: g.target });
  }
  const regs = { grants, timeMs: 0 };
  // Opening to read (`@signed-in` writer -> reader) takes @signed-in's group key grant in the same fact
  assert.deepEqual(replaceGrantAssertions(fake(regs), '@signed-in', 'reader'), [
    { relation: 'grant', subject: '@signed-in', role: 'reader', target: 'page' },
    { relation: 'revoke_grant', subject: '@signed-in', role: 'writer', target: 'page' },
    { relation: 'revoke_grant', subject: '@signed-in', role: 'reader', target: 'keys:g1' },
  ]);
  // Nearest kept case: still a writer (no change), or a named account (left to the group's policy)
  assert.deepEqual(replaceGrantAssertions(fake(regs), '@signed-in', 'writer'), []);
  assert.deepEqual(keyReaderRevocations(fake(regs), '@signed-in', 'writer'), []);
  assert.deepEqual(keyReaderRevocations(fake(regs), 'acct:owner', null), []);
});

test('closing the page again gives a declared role:writer group back to @signed-in', async () => {
  const { declaredAudienceReaders } = await import('../../session/log-admission.ts');
  const groups = { team: { members: ['role:writer'] }, journal: { members: ['owner'] } };
  const domains = [
    { domain: '/', privacy: { content: 'public' as const } },
    { domain: 'team', privacy: { content: { group: 'g1' } } },
    { domain: 'journal', privacy: { content: { group: 'g2' } } },
  ];
  const regsWith = (signedInRole: string) => ({
    timeMs: 0,
    // Both key groups are private to those given them there (`onlyItsReaders`)
    ruleAt: new Map(['g1', 'g2'].map(group => [`keys ${group}`, [group]])),
    rules: new Map(['g1', 'g2'].map(group => [group, { id: group, at: `keys ${group}`, may: ['*'], ways: ['here' as const, 'above' as const], by: group, author: 'owner', madeMs: 0 }])),
    grants: new Map<string, GrantEntry>([
      ['a', { subject: '@signed-in', role: signedInRole, target: 'page' }],
      ['b', { subject: 'acct:owner', role: 'owner', target: 'page' }],
      ['c', { subject: 'acct:owner', role: 'reader', target: 'keys:g1' }],
      ['d', { subject: 'grp:owners', role: 'reader', target: 'keys:g2' }],
    ]),
  });
  const appWith = (regs: ReturnType<typeof regsWith>) => ({
    session: { domains, authority: { latest: () => ({ registers: regs }) } },
  });
  // Private again (`@signed-in` writes): the team group's key comes back to it, the owner-only group stays closed
  assert.deepEqual(declaredAudienceReaders(fake(appWith(regsWith('writer'))), groups), [{ relation: 'grant', subject: '@signed-in', role: 'reader', target: 'keys:g1' }]);
  // Still open to read: nothing to give back
  assert.deepEqual(declaredAudienceReaders(fake(appWith(regsWith('reader'))), groups), []);
});
