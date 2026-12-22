// Declared key groups: labels, person/role members and the "who can see this" label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeGroupDeclaration, declaredGroups } from '../../session/log-groups.mjs';
import { mountVisibilityLabel, visibilityLabel, visibilityTarget } from '../../docs/tutorial/shared/helpers/visibility.mjs';
import { fake } from './helpers/fake.mjs';

const names = { acct_owner: 'Alice', acct_reader: 'Bob' };

test('tendril.json groups: labels, selectors, one group per topic', () => {
  const groups = declaredGroups({ groups: {
    journal: { members: ['owner'], agents: false, topics: ['journal', 'tenth-step'] },
    stats: { members: ['owner', 'account:acct_reader', 'reader'], topics: ['stats'] },
  } });
  assert.deepEqual(groups.journal, { label: 'journal', members: ['owner'], agents: false, topics: ['journal', 'tenth-step'] });
  assert.deepEqual(groups.stats.members, ['account:acct_reader', 'owner', 'role:reader']);
  assert.throws(() => declaredGroups({ groups: { a: { members: ['owner'], topics: ['x'] }, b: { members: ['owner'], topics: ['x'] } } }), { code: 'group_topic_conflict' });
  assert.throws(() => normalizeGroupDeclaration('Bad Label', { members: ['owner'] }), { code: 'group_label_invalid' });
  assert.throws(() => normalizeGroupDeclaration('x', { members: ['everyone'] }), { code: 'group_member_invalid' });
  // An envelope policy never took effect on a page log: it is refused instead of silently ignored.
  assert.throws(() => normalizeGroupDeclaration('x', { members: ['owner'], policy: { rotateOnRemove: true } }), { code: 'group_declaration_invalid' });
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

test('shipped knowledge template declares the owner-only personal group (agents: false)', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../../test/fixtures/templates/knowledge/template.json', import.meta.url), 'utf8'));
  const groups = declaredGroups(manifest);
  assert.deepEqual(groups.personal, { label: 'personal', members: ['owner'], agents: false, topics: ['personal'] });
  const domain = await import('../../test/fixtures/templates/knowledge/domain.mjs');
  assert.ok(domain.topics.personal && domain.topics.memory, 'knowledge domain defines both shared memory and owner-only personal topics');
});

test('a role:writer group stops naming @signed-in once the page opens to read', async () => {
  const { logGroupPolicy, groupPolicyAssertions } = await import('../../session/log-groups.mjs');
  const { replaceGrantAssertions, keyReaderRevocations } = await import('../../session/log-grants.mjs');
  const pageGrants = [{ subject: '@signed-in', role: 'writer', target: 'page' }, { subject: 'acct:owner', role: 'owner', target: 'page' }];
  const decl = normalizeGroupDeclaration('team', { members: ['role:writer'], topics: ['notes'] });
  const policy = logGroupPolicy(decl, { pageGrants });
  assert.deepEqual(policy, [{ subject: '@signed-in', role: 'reader' }, { subject: 'acct:owner', role: 'reader' }]);
  // The registers as the genesis writes them: the page grants and the group's cut target
  const grants = new Map();
  for (const g of [...pageGrants, ...groupPolicyAssertions('g1', policy).filter(a => a.relation === 'grant')]) {
    grants.set(`${g.subject} ${g.role} ${g.target}`, { subject: g.subject, role: g.role, target: g.target });
  }
  const regs = { grants, timeMs: 0, cuts: new Set(['keys:g1']) };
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
  const { declaredAudienceReaders } = (await import('../../session/log-admission.mjs'));
  const groups = { team: { members: ['role:writer'], topics: ['notes'] }, journal: { members: ['owner'], topics: ['journal'] } };
  const domains = [
    { domain: 'app', privacy: { content: /** @type {const} */ ('public') }, isDefaultDomain: true, topics: ['main'] },
    { domain: 'g-team', privacy: { content: { group: 'g1' } }, topics: ['notes'] },
    { domain: 'g-journal', privacy: { content: { group: 'g2' } }, topics: ['journal'] },
  ];
  const regsWith = signedInRole => ({ timeMs: 0, cuts: new Set(['keys:g1', 'keys:g2']), grants: new Map([
    ['a', { subject: '@signed-in', role: signedInRole, target: 'page' }],
    ['b', { subject: 'acct:owner', role: 'owner', target: 'page' }],
    ['c', { subject: 'acct:owner', role: 'reader', target: 'keys:g1' }],
    ['d', { subject: 'grp:owners', role: 'reader', target: 'keys:g2' }],
  ]) });
  const appWith = regs => ({ genesis: { domains }, session: { authority: { latest: () => ({ registers: regs }) } } });
  // Private again (`@signed-in` writes): the team group's key comes back to it, the owner-only group stays closed
  assert.deepEqual(declaredAudienceReaders(fake(appWith(regsWith('writer'))), groups), [{ relation: 'grant', subject: '@signed-in', role: 'reader', target: 'keys:g1' }]);
  // Still open to read: nothing to give back
  assert.deepEqual(declaredAudienceReaders(fake(appWith(regsWith('reader'))), groups), []);
});

test('a holder\'s label is titled with the declared group, as `groups.visibility` names it', async () => {
  const element = { textContent: '', title: '', dataset: {} };
  const session = { groups: { visibility: async () => ({ everyone: false, canRead: true, group: 'e'.repeat(64), label: 'journal', policy: null, members: [] }) } };
  const stop = mountVisibilityLabel(/** @type {HTMLElement} a partial one */ (fake(element)), /** @type {Parameters<typeof mountVisibilityLabel>[1]} only `groups.visibility` is read */ (fake(session)), 'journal');
  await new Promise(resolve => setImmediate(resolve));
  stop();
  assert.equal(element.textContent, 'Only you');
  assert.equal(element.title, 'Key group journal');
});
