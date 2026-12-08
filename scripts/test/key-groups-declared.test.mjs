// Declared key groups: labels, person/role members, reducer partitioning, legacy labels and the
// "who can see this" label.
import test from 'node:test';
import assert from 'node:assert/strict';
import { groupIdForLabel, normalizeGroupDeclaration, declaredGroups, partitionGroupReducers } from '../../session/groups.mjs';
import { visibilityLabel, visibilityTarget } from '../../docs/tutorial/shared/helpers/visibility.mjs';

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
  assert.deepEqual(visibilityTarget({ format: 'chronolog-group-box/v1', registry: '$keys', group: 'e'.repeat(64) }), { group: 'e'.repeat(64) });
});

test('declared groups receive just their reducer imports, including dependencies shared with default topics', async () => {
  const groups = declaredGroups({ groups: {
    journal: { members: ['owner'], topics: ['journal'] },
    stats: { members: ['owner'], topics: ['stats'] },
  } });
  const imports = {
    'app/shared': 'export const value = true;',
    'app/dependency': 'export const privateSchema = 1;',
    'app/public': 'import { value } from "app/shared"; export default { query() { return value; } };',
    'app/journal': 'import { value } from "app/shared"; import { privateSchema } from "app/dependency"; export default { query() { return value ? privateSchema : null; } };',
    'app/stats': 'export default { query() { return 7; } };',
  };
  const topics = { shared: { module: 'app/public' }, journal: { module: 'app/journal' }, stats: { module: 'app/stats' } };
  const split = await partitionGroupReducers({ imports, topics, groups });
  assert.deepEqual(split.defaultTopics, { shared: topics.shared });
  assert.deepEqual(Object.keys(split.defaultImports).sort(), ['app/public', 'app/shared']);
  assert.deepEqual(Object.keys(split.groupReducers.journal.imports), ['app/dependency', 'app/journal', 'app/shared']);
  assert.deepEqual(Object.keys(split.groupReducers.stats.imports), ['app/stats']);
});

test('a materialized group keeps its legacy label when the application record points to a pending group', async () => {
  const actual = 'a'.repeat(64), pending = 'b'.repeat(64);
  const encode = labels => new TextEncoder().encode(JSON.stringify(labels));
  const records = new Map([
    ['tendriller/group-labels/app', encode({ journal: pending })],
    ['tendriller/group-labels/log', encode({ journal: actual })],
  ]);
  const store = { get: async key => records.get(key) };
  const session = { applicationId: 'app', logId: 'log', groups: { get: id => id === actual } };
  assert.equal(await groupIdForLabel(session, store, 'journal'), actual);
});

test('shipped knowledge template declares the owner-only personal group (agents: false)', async () => {
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../../test/fixtures/templates/knowledge/template.json', import.meta.url), 'utf8'));
  const groups = declaredGroups(manifest);
  assert.deepEqual(groups.personal, { label: 'personal', members: ['owner'], agents: false, topics: ['personal'] });
  const domain = await import('../../test/fixtures/templates/knowledge/domain.mjs');
  assert.ok(domain.topics.personal && domain.topics.memory, 'knowledge domain defines both shared memory and owner-only personal topics');
});
