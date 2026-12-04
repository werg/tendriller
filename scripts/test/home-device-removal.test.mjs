import test from 'node:test';
import assert from 'node:assert/strict';
import {createApplicationSession,openApplicationDevice,createLogGenesis} from '@chronolog/peer-session';
import {MemoryBytesStore} from '@chronolog/peer-session/kernel';
import {removeHomeDevice} from '../../session/home-device-removal.mjs';
import {pendingAuthorityProposals} from '../../session/authority-proposals.mjs';

for(const threshold of [1,2]) test(`Home removal revokes connected access with ${threshold} required approval(s)`,async t=>{
  const [owner,other,member]=await Promise.all([0,1,2].map(()=>openApplicationDevice({store:new MemoryBytesStore(),create:true})));
  const root=await createLogGenesis({creator:{publicKey:owner.identity.publicKey,wrapKey:owner.wrapKey.publicKey,reader:true,writer:true,administrator:true},privateLog:false,
    authority:{format:'chronolog-authority/v1',controllers:[owner.identity.publicKey,other.identity.publicKey].sort(),threshold}});
  const home=await createApplicationSession({device:owner,genesis:root.genesisBytes,casNodes:root.casNodes});t.after(()=>home.close());
  const manager=await createApplicationSession({device:other,genesis:root.genesisBytes,casNodes:root.casNodes});t.after(()=>manager.close());
  const issue={action:'issue',epoch:'root',grant:{nonce:'13'.repeat(16),device:member.identity.publicKey,publicKey:member.identity.publicKey,wrapKey:member.wrapKey.publicKey,capabilities:['member'],audiences:'any',outbox:[]}};
  const grant=await home.authority.endorse({operationId:'issue',command:issue});await grant.operation.materialized();
  await manager.mergeFacts(await home.exportFacts());
  if(threshold===2){await (await manager.authority.endorse({operationId:'approve-issue',command:issue})).operation.materialized();await home.mergeFacts(await manager.exportFacts());}
  const second=await home.authority.endorse({operationId:'another-page',command:{...issue,grant:{...issue.grant,publicKey:other.identity.publicKey,nonce:'24'.repeat(16)}}});await second.operation.materialized();
  if(threshold===2){await manager.mergeFacts(await home.exportFacts());await (await manager.authority.endorse({operationId:'approve-another',command:{...issue,grant:{...issue.grant,publicKey:other.identity.publicKey,nonce:'24'.repeat(16)}}})).operation.materialized();await home.mergeFacts(await manager.exportFacts());}
  await home.admitMember({publicKey:member.identity.publicKey,wrapKey:member.wrapKey.publicKey,reader:true,writer:true});
  assert.equal(home.isMember(member.identity.publicKey),true);
  const removeMembership=async key=>{assert.equal((await (await home.removeMember(key,{rotateEpoch:false})).materialized()).outcome,'accepted');return {removed:key};};
  const removal=await removeHomeDevice(home,member.identity.publicKey,removeMembership);
  assert.equal(home.isMember(member.identity.publicKey),false);
  assert.equal(removal.removed,member.identity.publicKey);
  assert.equal(removal.pendingAccess.length,threshold===2?1:0);
  if(threshold===2){
    await manager.mergeFacts(await home.exportFacts());
    const [request]=await pendingAuthorityProposals(manager);
    assert.equal(request.command.action,'retireDevice');
    await (await manager.authority.endorse({operationId:'approve-remove',command:request.command})).operation.materialized();
    await home.mergeFacts(await manager.exportFacts());
  }
  assert.equal(await home.authority.query({kind:'grant',generation:grant.id}),null);
  assert.equal(await home.authority.query({kind:'grant',generation:second.id}),null,'all page keys in the group are retired');
  const retry=await removeHomeDevice(home,member.identity.publicKey,removeMembership);
  assert.deepEqual(retry.pendingAccess,[]);
  let mutated=false;
  const removeManager = () => removeHomeDevice(home,other.identity.publicKey,async()=>{mutated=true;return {};});
  if (threshold === 2) {
    await assert.rejects(removeManager(), /Add another Home manager/);
    assert.equal(mutated,false);
  } else {
    await removeManager();
    assert.equal(mutated,true);
    assert.deepEqual((await home.authority.query({kind:'controllers'})).controllers,[owner.identity.publicKey]);
  }
});
