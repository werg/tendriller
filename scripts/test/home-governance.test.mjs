import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTHORITY_PROGRAM_REF, AUTHORITY_INTERPRETATION_REF, OUTBOX_PROGRAM_REF,
  authorityPolicyOf, outboxPolicyOf, createApplicationSession, createLogGenesis,
  createSigningIdentity, MemoryBytesStore, openApplicationDevice,
} from '@chronolog/peer-session';
import {createPageGenesis, openPageGenesis, initializeHomeAuthority, installPrivateReducers} from '../../session/admission.mjs';
import * as domain from '../../docs/tutorial/templates/home/domain.mjs';

const device = () => openApplicationDevice({store:new MemoryBytesStore(),create:true});
const accepted = async operation => {
  const result = await operation.materialized();
  assert.equal(result.outcome,'accepted',result.rejectionCode);
  return result;
};

test('complete private Home pins governance, initializes grants and delivery, and preserves administrator guards', {timeout:90_000}, async () => {
  const owner=await device(), receiver=await device(), steward=await device(), host=await createSigningIdentity();
  const sessions=[];
  const setup={format:'tendriller-home-setup/v1',kind:'organization',scope:'org:test',pageId:'home-test',applicationId:'33'.repeat(32)};
  const metadata={homeSetup:setup,genesis:null,hostAttestationKey:host.publicKey,admissionAccounts:['owner']};
  const peers={application:async()=>metadata,initialize:async input=>({...metadata,genesis:input.genesis})};
  const nativeAuthority={format:'chronolog-authority/v1',controllers:[owner.identity.publicKey,steward.identity.publicKey].sort(),threshold:1};
  const outbox={format:'chronolog-outbox/v1',authority:'self',channels:['invitations','messages']};
  const options={identity:owner.identity,wrapKey:owner.wrapKey.publicKey,hostKey:host.publicKey,
    privateLog:true,privateReducers:true,imports:domain.imports,topics:domain.topics,nativeAuthority,outbox};
  try {
    await assert.rejects(createPageGenesis(options),/GENESIS_AUTHORITY_ADMISSION_COMPOSITION_REQUIRED/);
    await assert.rejects(createPageGenesis({...options,homeGovernance:{admission:{module:'unrelated'}}}),
      {code:'HOME_GOVERNANCE_COMPOSITION_INVALID'});
    const created=await openPageGenesis({store:owner.store,identity:owner.identity,wrapKey:owner.wrapKey,
      peers,applicationId:setup.applicationId,imports:domain.imports,topics:domain.topics,
      homeGovernance:domain.homeGovernance,homeAuthority:{controllers:[steward.identity.publicKey],threshold:1},agentGrant:domain.agentGrant,privateLog:true,privateReducers:true});
    const bindings=created.genesis.initialTopics.$reducers.topics;
    assert.deepEqual(authorityPolicyOf(created.genesis),nativeAuthority);
    assert.deepEqual(outboxPolicyOf(created.genesis),outbox);
    assert.equal(bindings.$authority.module,AUTHORITY_PROGRAM_REF);
    assert.equal(bindings.$outbox.module,OUTBOX_PROGRAM_REF);
    assert.equal(created.genesis.interpretation.module,AUTHORITY_INTERPRETATION_REF);
    assert.match(bindings.$admission.module,/^cas:sha256-[0-9a-f]{64}$/u);
    assert.equal(bindings.$admission.closedImports,true);
    for(const topic of ['$admission','$authority','$outbox'])assert.equal(created.genesis.initialTopics.$seals.reducers[topic],true);
    assert.equal(bindings.home,undefined,'private app programs do not appear in public governance');
    assert.ok(created.privateReducerSeed.topics.homeAccess);
    const sessionOptions={device:owner,definition:domain.definition,genesis:created.genesisBytes,
      casNodes:created.casNodes,epochKeys:new Map([[0,created.epoch0Key]])};
    const home=await createApplicationSession(sessionOptions);sessions.push(home);
    const grant=await initializeHomeAuthority(home);
    assert.equal(grant.authorized,true);
    await installPrivateReducers(home,created.privateReducerSeed);
    await accepted(await home.command('upsertLink',{id:'notes',title:'Private notes',url:'https://notes.example/',origin:'https://notes.example'}));
    const page='aa'.repeat(32),bridge='bb'.repeat(32);
    await accepted(await home.command('prepareHomeAccess',{logId:page,pageId:'notes',origin:'https://notes.example',sourceGroup:'cc'.repeat(32),bridgeId:bridge,expected:null}));
    const pending=(await home.query('homeAccessEntry',{logId:page})).value;
    assert.equal(pending.pending,true);
    await accepted(await home.command('activateHomeAccess',{logId:page,expected:pending.version,bridgeId:bridge}));
    assert.equal((await home.query('homeAccessEntry',{logId:page})).value.pending,false);

    const destination=await createLogGenesis({creator:{publicKey:receiver.identity.publicKey},privateLog:false,
      topics:{inbox:{module:'chronolog/outbox',config:{sources:{[home.logId]:['messages']}},initialState:{}}}});
    const target=await createApplicationSession({device:receiver,genesis:destination.genesisBytes,casNodes:destination.casNodes});
    sessions.push(target);
    const sent=await home.outbox.send({operationId:'complete-home-message',generation:grant.generation,target:target.logId,
      channel:'messages',recipientPublicKey:receiver.wrapKey.publicKey,recipientEpoch:0,messages:[{text:'From my private Home'}]});
    await accepted(sent.operation);
    const packet=await home.outbox.export(sent.operation.id,0);
    const opening=await target.outbox.open(packet);
    await accepted(await target.submit({updates:[{topic:'inbox',input:{command:'receive',arguments:opening}}]}));
    assert.equal(Object.keys((await target.query('inbox',{query:'messages',arguments:{}})).value).length,1);

    const member={publicKey:steward.identity.publicKey,wrapKey:steward.wrapKey.publicKey,subject:'agent',
      scopes:['steward'],reader:true,writer:false,administrator:false,publisher:true};
    await accepted(await home.submit({visibility:'public',updates:[{topic:'$admission',input:{action:'setMember',member}}]}));
    const escalation=await home.submit({visibility:'public',updates:[{topic:'$admission',input:{action:'setMember',member:{...member,administrator:true}}}]});
    assert.equal((await escalation.materialized()).rejectionCode,'steward_privilege_escalation_forbidden');
    const removal=await home.submit({visibility:'public',updates:[{topic:'$admission',input:{action:'removeMember',publicKey:owner.identity.publicKey}}]});
    assert.equal((await removal.materialized()).outcome,'rejected');
    assert.equal(home.isAdministrator(owner.identity.publicKey),true);
    assert.equal(home.isAdministrator(steward.identity.publicKey),false);
    // Controller power is explicitly appointed and independent of membership.
    // Its endorsements agree with the derived context; stewardship still bounds
    // application/messaging and cannot escalate membership privileges.
    const controller=await createApplicationSession({...sessionOptions,device:steward});sessions.push(controller);
    await controller.mergeFacts(await home.exportFacts());
    const endorsement=await controller.authority.endorse({operationId:'steward-controller-endorsement',command:{action:'issue',epoch:'root',
      grant:{nonce:'dd'.repeat(16),publicKey:steward.identity.publicKey,wrapKey:steward.wrapKey.publicKey,capabilities:['member'],
        audiences:'any',outbox:[{channel:'messages',sources:'self',destinations:'any'}]}}});
    await accepted(endorsement.operation);
    await home.mergeFacts(await controller.exportFacts());
    assert.equal(await home.authority.query({kind:'authorized',generation:endorsement.id,publicKey:steward.identity.publicKey,
      wrapKey:steward.wrapKey.publicKey,target:target.logId,capability:'member'}),true);
    await assert.rejects(controller.outbox.send({operationId:'steward-send-denied',generation:endorsement.id,target:target.logId,
      channel:'messages',recipientPublicKey:receiver.wrapKey.publicKey,recipientEpoch:0,messages:[{text:'Denied'}]}),
      /OUTBOX_SEND_REJECTED:steward_control_topics_only/);
    const appWrite=await controller.command('upsertLink',{id:'forbidden',title:'Denied',url:'https://denied.example/',origin:'https://denied.example'});
    assert.equal((await appWrite.materialized()).outcome,'rejected');
    assert.equal(controller.isWriter(steward.identity.publicKey),false);
    assert.equal(controller.isAdministrator(steward.identity.publicKey),false);
    await home.close();
    const reopenedDevice=await openApplicationDevice({store:owner.store});
    const reopened=await createApplicationSession({...sessionOptions,device:reopenedDevice});sessions.push(reopened);
    assert.equal((await initializeHomeAuthority(reopened)).authorized,true);
    assert.equal((await reopened.query('homeAccessEntry',{logId:page})).value.bridgeId,bridge);
    assert.equal((await reopened.query('directory',null)).value.links[0].title,'Private notes');
  } finally {
    for(const session of sessions.reverse())await session.close();
    for(const entry of [owner,receiver,steward])await entry.close();
  }
});
