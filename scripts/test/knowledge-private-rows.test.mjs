// The knowledge starter's private-group demo: a memory body sealed to a private key group
// replicates to every page member but opens only for the group's members, including members
// added later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, openApplicationDevice } from '@chronolog/peer-session';
import { createPageGenesis } from '../../session/admission.mjs';
import { definition, imports, topics } from '../../test/fixtures/templates/knowledge/domain.mjs';
import {
  PRIVATE_GROUPS_TOPIC, addPrivateGroupMember, createPrivateGroup, isSealedCell, listPrivateGroups, sealForGroup, sealedGroupOf, unsealRows,
} from '../../docs/tutorial/shared/helpers/private-rows.mjs';

class MemoryStore {
  #map = new Map();
  async get(key) { return this.#map.get(key)?.slice() ?? null; }
  async put(key, value) { this.#map.set(key, value.slice()); }
  async delete(key) { this.#map.delete(key); }
  async initialize(entries) { for (const entry of entries) if (!this.#map.has(entry.key)) this.#map.set(entry.key, entry.value.slice()); }
}

test('knowledge: a memory sealed to a private group opens only for its members', async () => {
  assert.equal(topics[PRIVATE_GROUPS_TOPIC].export, 'privateGroups');
  const [owner, friend, other, later] = await Promise.all([0, 1, 2, 3].map(() => openApplicationDevice({ store: new MemoryStore(), create: true })));
  const genesis = await createPageGenesis({ identity: owner.identity, wrapKey: owner.wrapKey.publicKey, hostKey: 'cd'.repeat(1952), imports, topics });
  const open = (device, own = false) => createApplicationSession({ device, definition, genesis: genesis.genesisBytes, casNodes: genesis.casNodes,
    ...(own ? { epochKeys: new Map([[0, genesis.epoch0Key]]) } : {}) });
  const [O, F, X, L] = [await open(owner, true), await open(friend), await open(other), await open(later)];
  const relay = async (from, ...to) => { const facts = await from.exportFacts(); for (const s of to) { await s.mergeFacts(facts); await s.retryMaterialization(); } };
  const body = async (session, id) => {
    const rows = (await session.query('sql', { sql: `SELECT id, body FROM memories WHERE id = '${id}'` })).value.rows;
    return (await unsealRows(session, rows))[0]?.body;
  };
  try {
    for (const device of [friend, other, later]) {
      await (await O.admitMember({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: false })).materialized();
    }
    await (await O.command('initialize', null, { operationId: 'init' })).materialized();
    const group = await createPrivateGroup(O, { members: [friend.identity.publicKey] });
    assert.deepEqual(await listPrivateGroups(O), [group]);

    const sealed = await sealForGroup(O, group, 'Salary bands for 2027');
    assert.ok(isSealedCell(sealed));
    assert.equal(sealedGroupOf(sealed), group);
    assert.ok(!sealed.includes('Salary'), 'the stored cell carries no plaintext');
    await (await O.command('upsertMemory', { id: 'pay', title: 'Pay bands', body: sealed, tags: ['hr'] }, { operationId: 'pay' })).materialized();
    await (await O.command('upsertMemory', { id: 'pub', title: 'Office hours', body: 'Mon-Fri 9-17' }, { operationId: 'pub' })).materialized();
    await relay(O, F, X, L);

    assert.equal(await body(O, 'pay'), 'Salary bands for 2027');
    assert.equal(await body(F, 'pay'), 'Salary bands for 2027');
    assert.equal(await body(X, 'pay'), null, 'a page member outside the group reads null');
    assert.equal(await body(X, 'pub'), 'Mon-Fri 9-17', 'plain rows are unaffected');
    assert.deepEqual(await listPrivateGroups(X), [], 'a non-member does not even hold the group');

    // A member added later opens what was sealed before (lockboxes for held epochs).
    await addPrivateGroupMember(O, group, later.identity.publicKey);
    await relay(O, L);
    assert.equal(await body(L, 'pay'), 'Salary bands for 2027');
    assert.equal(await body(X, 'pay'), null);
  } finally { for (const session of [O, F, X, L]) await session.close(); }
});
