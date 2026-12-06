// Full Home receive-bridge lifecycle: no stored bearer secret or shared member principal.
import test from 'node:test';
import assert from 'node:assert/strict';
import {hydrateObservation} from '../../session/evidence-exchange.mjs';
import {keyringWorld,until} from './helpers/keyring-world.mjs';
import {authorizeHomeDevice,exportHomeGrant,revokeHomeDevice} from './helpers/native-home.mjs';

test('ordinary Home agent attachment directs enrollment to the authorized browser without granting key access',async()=>{
  const {homeCommand}=await import('../../tools/cli/lib/home.mjs');
  const page={id:'my-home',bare_url:'https://home.example/'};
  const workspace={config:{pages:{home:page}},client:async()=>({home:{get:async()=>({home:{account:page,orgs:[]}})}})};
  let detached=false,attached=0;
  const attach=async()=>{attached++;return {session:{
    groups:{visibility:async()=>({canRead:false,group:'ab'.repeat(32),policy:{members:['owner'],agents:false},members:[]})},
    query:async()=>({value:{members:[]}}),
  },async detach(){detached=true;}};};
  await assert.rejects(homeCommand(workspace,['link','child'],{},{attach}),error=>error.code==='home_access_unavailable' && error.message.includes(page.bare_url) && error.message.includes('Connect Home access'));
  assert.equal(attached,1,'no child attachment or enrollment occurs');
  assert.equal(detached,true);
});

test('Home replaces interrupted bridges, supports peerless device admission and retracts access after revocation', {timeout:120_000},async t=>{
  const {homeCommand}=await import('../../tools/cli/lib/home.mjs');
  const {createPhysicalSession}=await import('../../collaboration/test/physical-fixture.mjs');
  const {prepareHomeBridge}=await import('../../session/home-sharing.mjs');
  const domain=await import('../../docs/tutorial/templates/home/domain.mjs');
  const home=await createPhysicalSession({authorityPolicy:true,definition:domain.definition,imports:{'app/home':domain.imports['app/home']},topics:{home:domain.topics.home}});
  const w=await keyringWorld();
  try {
    await home.groups.create({topics:{homeAccess:domain.topics.homeAccess},imports:{'app/home-access':domain.imports['app/home-access']},memberPolicy:{members:['owner'],agents:false},members:[home.identity.publicKey]});
    const child=await w.participant();
    await until(()=>child.admission.state.administrator,'child ready');
    const pages={home:{id:'my-home'},child:{id:'my-child',bare_url:'https://child.example/'}};
    const workspace={config:{pages},page:async slug=>pages[slug],client:async()=>({home:{get:async()=>({home:{account:pages.home,orgs:[]}})}})};
    let interrupted=false,detached=0;
    const attach=async(_,id)=>({session:id===pages.home.id?home:{applicationId:'endpoint',extensions:{async call(name,args){if(interrupted && name==='admission.sharing.enroll')throw Error('Child unavailable');return child.admission.call(name,...args);}}},async detach(){detached++;}});
    const run=action=>homeCommand(workspace,[action,'child'],{},{attach});
    const read=async()=>(await home.query('homeAccess',{query:'entry',arguments:{logId:child.session.logId}})).value;
    assert.equal((await run('link')).bridgeReady,true);
    const first=await read();assert.equal(first.pending,false);assert.equal('secret' in first,false);assert.equal('keyring' in first,false);
    interrupted=true;await assert.rejects(run('rotate'),/Child unavailable/u);
    const pending=await read();assert.equal(pending.pending,true);assert.notEqual(pending.bridgeId,first.bridgeId);
    interrupted=false;await run('rotate');
    const active=await read();assert.equal(active.bridgeId,pending.bridgeId,'retry retains the exact prepared bridge');assert.equal(active.pending,false);assert.equal(detached,6);
    await child.admission.refresh();child.admission.close();
    const late=await w.participant();await late.admission.refresh();
    await until(()=>late.admission.state.phase==='waiting-admission','source policy blocks parallel host admission');
    const identity=await late.admission.call('admission.sharing.identity');
    const grant=await authorizeHomeDevice(home,{target:child.session.logId,...identity});
    const source=await prepareHomeBridge(home,child.session.logId);
    // Any witness holder can export target ciphertexts; only the held source key opens them.
    async function openBridge(target, {publicKey, wrapKey, generation}) {
      const capsule = await target.admission.call('admission.sharing.bridge',{id:active.bridgeId});
      try {
        return await hydrateObservation(capsule.packet, {
          step:(packet,options)=>home.observations.verifyStep(packet,options),
          cancelVerification:token=>home.observations.cancelVerification(token),
          requestNodes:hashes=>target.session.observations.readNodes(hashes),
        }, () => home.openReceiveBridge({target:target.session.logId,capsule,device:{publicKey,wrapKey,generation}}));
      } finally {
        if (capsule.packet.transfer) await target.session.observations.releasePrepared(capsule.packet.transfer);
      }
    }
    const exportBridge = late.session.exportReceiveBridge.bind(late.session);
    let exportAttempts = 0;
    const pendingEvidence = t.mock.method(late.session, 'exportReceiveBridge', id => {
      if (++exportAttempts === 1) throw Error('OBSERVATION_CONTRIBUTOR_NOT_ADMITTED');
      return exportBridge(id);
    });
    const capsule=await openBridge(late,{...identity,generation:grant.generation});
    assert.equal(exportAttempts, 2, 'missing contributor evidence triggers a fresh sync and one verified export');
    pendingEvidence.mock.restore();
    const raced=await w.participant();await raced.admission.refresh();
    const racedIdentity=await raced.admission.call('admission.sharing.identity');
    const racedGrant=await authorizeHomeDevice(home,{target:child.session.logId,...racedIdentity});
    const racedCapsule=await openBridge(raced,{...racedIdentity,generation:racedGrant.generation});
    await revokeHomeDevice(home,racedGrant.generation);
    const racedRevocation=await exportHomeGrant(home,{generation:racedGrant.generation,target:child.session.logId,...racedIdentity});
    const racedEpoch=await prepareHomeBridge(home,child.session.logId);
    await assert.rejects(raced.admission.call('admission.sharing.unlock',{capsule:racedCapsule,packet:racedRevocation,sourcePacket:racedEpoch.packet}));
    assert.equal(raced.session.isReader(racedIdentity.publicKey),false,'a revocation delivered with an older capsule is consumed before key admission');
    await raced.close();
    await child.close();
    assert.equal((await late.admission.call('admission.sharing.unlock',{capsule,sourcePacket:source.packet})).phase,'admitted');
    assert.equal(late.session.member(identity.publicKey).admittedBy,identity.publicKey);
    assert.equal(late.session.member(identity.publicKey).observation.projection.query.generation,grant.generation);
    const label=source.packet.certificate.result.value.mailboxVerifyKey;
    assert.equal(late.session.isMember(label),false);assert.equal(late.session.isReader(label),false);
    const sourceEpoch=source.packet.certificate.result.value.epoch;
    await home.rotateEpoch({group:source.sourceGroup});
    const changed=await prepareHomeBridge(home,child.session.logId);assert.ok(changed.packet.certificate.result.value.epoch>sourceEpoch);
    await late.admission.call('admission.sharing.receive',await exportHomeGrant(home,{generation:grant.generation,target:child.session.logId,...identity}),changed.packet);
    assert.equal(late.session.isAdministrator(identity.publicKey),true,'device authorization does not depend on continued bridge availability');
    assert.ok((await late.session.keysNeedsRotation()).staleMembers.includes(label));
    await assert.rejects(openBridge(late,{...identity,generation:grant.generation}),/RECEIVE_BRIDGE_UNAVAILABLE/u);
    assert.equal((await (await late.session.command('say','after bridge retirement')).materialized()).outcome,'accepted');
    const held=(await late.session.query('$keys',{member:label})).value;
    assert.equal(Object.hasOwn(held.memberEpochs,String(held.currentEpoch)),false,'fresh target epochs exclude old bridge');
    await revokeHomeDevice(home,grant.generation);
    await late.admission.call('admission.sharing.receive',await exportHomeGrant(home,{generation:grant.generation,target:child.session.logId,...identity}),(await prepareHomeBridge(home,child.session.logId)).packet);
    assert.equal(late.session.isWriter(identity.publicKey),false);assert.equal(late.admission.state.phase,'removed');
    await assert.rejects(late.admission.call('admission.sharing.unlock',{capsule,sourcePacket:source.packet}));
    assert.equal(late.session.isWriter(identity.publicKey),false,'retained old capsules cannot resurrect authorization');
  } finally {await w.close();await home.close();}
});
