import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplicationSession, openApplicationDevice, createLogGenesis } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';

for(const groupRemoval of [false,true]) test(`Team Home target access retracts after verified ${groupRemoval?'device-group retirement':'grant revocation'}`, async t => {
  const openDevice = () => openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const owner = await openDevice(), member = await openDevice(), targetOwner = await openDevice();
  const create = device => ({ publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true });
  const teamRoot = await createLogGenesis({ creator: create(owner), privateLog: false,
    authority: { format: 'chronolog-authority/v1', controllers: [owner.identity.publicKey], threshold: 1 } });
  const targetRoot = await createLogGenesis({ creator: create(targetOwner), privateLog: false });
  const open = async (device, root) => {
    const session = await createApplicationSession({ device, genesis: root.genesisBytes, casNodes: root.casNodes });
    t.after(() => session.close());
    return session;
  };
  const team = await open(owner, teamRoot), target = await open(targetOwner, targetRoot), joined = await open(member, targetRoot);
  assert.equal((await (await target.authority.trust({ source: team.logId, capability: 'team:member', writer: true })).materialized()).outcome, 'accepted');
  await joined.mergeFacts(await target.exportFacts());
  const issue = { action: 'issue', epoch: 'root', grant: { ...(groupRemoval?{device:member.identity.publicKey}:{}), nonce: '12'.repeat(16), publicKey: member.identity.publicKey,
    wrapKey: member.wrapKey.publicKey, capabilities: ['team:member'], audiences: [target.logId], outbox: [] } };
  const { id: generation, operation } = await team.authority.endorse({ operationId: 'team-issue', command: issue });
  assert.equal((await operation.materialized()).outcome, 'accepted');
  const query = { kind: 'authorized', generation, publicKey: member.identity.publicKey, wrapKey: member.wrapKey.publicKey,
    target: target.logId, capability: 'team:member' };
  const packet = await team.authority.export(query);
  assert.equal((await (await joined.authority.join({ operationId: 'team-join', source: team.logId, generation, packet })).materialized()).outcome, 'accepted');
  assert.equal(joined.isWriter(member.identity.publicKey), true);
  const revocation = await team.authority.endorse({ operationId: 'team-revoke', command: groupRemoval?{action:'retireDevice',epoch:'root',device:member.identity.publicKey}:{ action: 'revoke', epoch: 'root', generation } });
  assert.equal((await revocation.operation.materialized()).outcome, 'accepted');
  await joined.observations.receive(await team.authority.export(query));
  assert.equal(joined.isWriter(member.identity.publicKey), false);
  await joined.observations.receive(packet);
  assert.equal(joined.isWriter(member.identity.publicKey), false, 'an older packet cannot undo a retained revocation');
});

