import assert from 'node:assert/strict';
import test from 'node:test';
import { createApplicationSession, openApplicationDevice, createLogGenesis } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { pendingAuthorityProposals } from '../../session/authority-proposals.mjs';

test('another manager can recover and approve the exact pending request from signed history', async t => {
  const devices = await Promise.all([0,1,2].map(()=>openApplicationDevice({store:new MemoryBytesStore(),create:true})));
  const [owner, manager, member]=devices;
  const root=await createLogGenesis({creator:{publicKey:owner.identity.publicKey,wrapKey:owner.wrapKey.publicKey,reader:true,writer:true,administrator:true},privateLog:false,
    authority:{format:'chronolog-authority/v1',controllers:[owner.identity.publicKey,manager.identity.publicKey].sort(),threshold:2}});
  const session=await createApplicationSession({device:owner,genesis:root.genesisBytes,casNodes:root.casNodes});
  t.after(()=>session.close());
  assert.deepEqual(await pendingAuthorityProposals(session),[]);
  const command={action:'issue',epoch:'root',grant:{nonce:'12'.repeat(16),publicKey:member.identity.publicKey,wrapKey:member.wrapKey.publicKey,capabilities:['member'],audiences:'any',outbox:[]}};
  const first=await session.authority.endorse({operationId:'request',command});
  assert.equal((await first.operation.materialized()).outcome,'accepted');
  const second=await createApplicationSession({device:manager,genesis:root.genesisBytes,casNodes:root.casNodes});
  t.after(()=>second.close());
  await second.mergeFacts(await session.exportFacts());
  const requests=await pendingAuthorityProposals(second);
  assert.deepEqual(requests,[{source:session.logId,generation:first.id,command}]);
  assert.equal(await second.authority.query({kind:'grant',generation:first.id}),null);
  const approved=await second.authority.endorse({operationId:'approve',command:requests[0].command});
  assert.equal((await approved.operation.materialized()).outcome,'accepted');
  assert.ok(await second.authority.query({kind:'grant',generation:first.id}));
  assert.deepEqual(await pendingAuthorityProposals(second),[]);
  await session.mergeFacts(await second.exportFacts());
  assert.deepEqual(await pendingAuthorityProposals(session),[]);
});
