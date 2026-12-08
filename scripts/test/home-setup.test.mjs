import test from 'node:test';
import assert from 'node:assert/strict';
import {homeAuthorityPolicy,validHomeAuthorityPolicy,homeInitializationPayload} from '../../contract/home-setup.mjs';
import {configureHomeAuthority} from '../../docs/tutorial/shared/helpers/home-setup.mjs';
const owner='11'.repeat(1952), other='22'.repeat(1952);
const personal={format:'tendriller-home-setup/v1',kind:'personal',scope:'account',pageId:'page',applicationId:'app'};
const org={...personal,kind:'organization',scope:'org:test'};
test('Home root uses owner-only personal controller; organization requires explicit independent quorum choice',()=>{
  assert.deepEqual(homeAuthorityPolicy(personal,owner),{format:'chronolog-authority/v1',controllers:[owner],threshold:1});
  assert.throws(()=>homeAuthorityPolicy(personal,owner,{controllers:[other],threshold:1}));
  assert.throws(()=>homeAuthorityPolicy(org,owner));
  const policy=homeAuthorityPolicy(org,other,{controllers:[owner],threshold:2});
  assert.deepEqual(policy.controllers,[owner,other]);
  assert.equal(validHomeAuthorityPolicy(org,policy,other),true);
  for(const choice of [{controllers:[owner],threshold:1},{controllers:[other,other],threshold:2},{controllers:[other],threshold:3},{controllers:['aa'],threshold:1}]) assert.throws(()=>homeAuthorityPolicy(org,owner,choice));
  assert.equal(validHomeAuthorityPolicy(personal,policy,owner),false);
  assert.equal(validHomeAuthorityPolicy(org,{...policy,controllers:[other,owner]},owner),false);
  assert.equal(validHomeAuthorityPolicy(org,{...policy,trustedPublisher:owner},owner),false);
  assert.deepEqual(homeInitializationPayload(org,'root'),{pageId:'page',applicationId:'app',scope:'org:test',logId:'root'});
});
function doc(){
  class Element{constructor(tag){this.tag=tag;this.children=[];this.value='';this.listeners={};}setAttribute(){}append(...children){this.children.push(...children);}addEventListener(type,fn){this.listeners[type]=fn;}remove(){this.removed=true;}focus(){} }
  return {body:new Element('body'),createElement:tag=>new Element(tag)};
}
test('old Home roots require explicit recreation rather than compatibility authority',async()=>{
  await assert.rejects(configureHomeAuthority({}),{code:'HOME_NATIVE_ROOT_REQUIRED'});
});

test('team setup waits for explicit consent, validates shared approval, and never reprompts an existing root',async()=>{
  const document=doc(),configuration={homeSetup:org,page_url:'https://home.example/'};
  const fetch=async url=>{assert.equal(String(url),'https://home.example/_tendril/log/page');return {ok:true,json:async()=>({logId:null})};};
  const pending=configureHomeAuthority(configuration,{document,fetch});
  await new Promise(resolve=>setImmediate(resolve));
  const form=document.body.children[0];
  const descendants=node=>[node,...node.children.flatMap(descendants)];
  const fields=descendants(form);
  const input=fields.find(field=>field.tag==='input'),keys=fields.find(field=>field.tag==='textarea');
  assert.equal(input.value,'1');
  assert.equal(configuration.homeAuthority,undefined,'the default never authorizes setup without a click');
  input.value='2';
  form.listeners.submit({preventDefault(){}});
  assert.equal(form.removed,undefined);
  keys.value=other;input.value='2';form.listeners.submit({preventDefault(){}});
  await pending;
  assert.deepEqual(configuration.homeAuthority,{controllers:[other],threshold:2});
  const reopened=doc();await configureHomeAuthority({homeSetup:org,page_url:configuration.page_url},{document:reopened,fetch:async()=>({ok:true,json:async()=>({logId:'aa'.repeat(32)})})});
  assert.equal(reopened.body.children.length,0);
});

test('owner-signed Home initialization retains exact genesis and proof across uncertain replies',async()=>{
  const {createSigningIdentity,openApplicationDevice,decodeRecord,verifyRecord,authorityPolicyOf,outboxPolicyOf}=await import('@chronolog/peer-session');
  const {MemoryBytesStore}=await import('@chronolog/peer-session/kernel');
  const {openPageGenesis}=await import('../../session/admission.mjs');
  const {authorityRecordBytes}=await import('../../contract/authority.mjs');
  const device=await openApplicationDevice({store:new MemoryBytesStore(),create:true}), host=await createSigningIdentity();
  const setup={...personal,applicationId:'33'.repeat(32)},attempts=[];
  const metadata={homeSetup:setup,genesis:null,hostAttestationKey:host.publicKey,admissionAccounts:['owner']};
  const peers={application:async()=>metadata,initialize:async input=>{
    attempts.push(input);if(attempts.length===1)throw new Error('reply uncertain');
    const proof=decodeRecord(authorityRecordBytes(input.initializationProof));await verifyRecord('tendriller-home-genesis/v1',proof,device.identity.publicKey);
    assert.equal(proof.payload.pageId,setup.pageId);assert.equal(proof.payload.applicationId,setup.applicationId);
    return {...metadata,genesis:input.genesis};
  }};
  try {
    const options={store:device.store,identity:device.identity,wrapKey:device.wrapKey,peers,applicationId:setup.applicationId};
    await assert.rejects(openPageGenesis(options),/reply uncertain/);
    const opened=await openPageGenesis(options);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.deepEqual(authorityPolicyOf(opened.genesis).controllers,[device.identity.publicKey]);
    assert.deepEqual(outboxPolicyOf(opened.genesis).channels,['invitations','messages']);
    assert.equal(opened.created,true);
  } finally {await device.close();}
});

test('Home first-device grant is usable at one signature, retained on reopen, and pending until organization quorum',async()=>{
  const {createSigningIdentity,openApplicationDevice,createApplicationSession,defineApplication}=await import('@chronolog/peer-session');
  const {MemoryBytesStore}=await import('@chronolog/peer-session/kernel');
  const {createPageGenesis,initializeHomeAuthority}=await import('../../session/admission.mjs');
  const host=await createSigningIdentity(), sessions=[], devices=[];
  try {
    for(const threshold of [1,2]){
      const first=await openApplicationDevice({store:new MemoryBytesStore(),create:true}),second=await openApplicationDevice({store:new MemoryBytesStore(),create:true});
      devices.push(first,second);
      const created=await createPageGenesis({identity:first.identity,wrapKey:first.wrapKey.publicKey,hostKey:host.publicKey,
        authorityPolicy:{format:'chronolog-authority/v1',controllers:[first.identity.publicKey,second.identity.publicKey].sort(),threshold},
        outbox:{format:'chronolog-outbox/v1',authority:'self',channels:['invitations','messages']}});
      const opts={definition:defineApplication({id:'home-bootstrap',version:'1',commands:{},queries:{}}),genesis:created.genesisBytes,casNodes:created.casNodes,epochKeys:new Map([[0,created.epoch0Key]])};
      const session=await createApplicationSession({device:first,...opts});sessions.push(session);
      const result=await initializeHomeAuthority(session);
      assert.equal(result.authorized,threshold===1);
      const initial=await session.exportFacts();
      assert.equal((await initializeHomeAuthority(session)).authorized,threshold===1);
      assert.equal((await session.exportFacts()).publicOps.length,initial.publicOps.length);
      if(threshold===2){
        const controller=await createApplicationSession({device:second,...opts});sessions.push(controller);
        await controller.mergeFacts(initial);
        const endorsement=await controller.authority.endorse({operationId:'second-controller',command:result.command});
        assert.equal((await endorsement.operation.materialized()).outcome,'accepted');
        await session.mergeFacts(await controller.exportFacts());
        assert.equal((await initializeHomeAuthority(session)).authorized,true);
        await controller.close();
      }
      await session.close();
    }
  } finally {for(const session of sessions.reverse())await session.close();for(const device of devices)await device.close();}
});

test('initial bootstrap proposal enters the same source-pinned native governance editor',async()=>{
  const {createLogGenesis,createSigningIdentity,authorityCommandId}=await import('@chronolog/peer-session');
  const {homeInitialDeviceCommand}=await import('../../session/admission.mjs');
  const {homeAuthorityProposal}=await import('../../docs/tutorial/shared/helpers/home-authority.mjs');
  const owner=await createSigningIdentity(),controller=await createSigningIdentity();
  const created=await createLogGenesis({creator:{publicKey:owner.publicKey,wrapKey:'aa'.repeat(1184)},privateLog:false,
    authority:{format:'chronolog-authority/v1',controllers:[owner.publicKey,controller.publicKey].sort(),threshold:2}});
  const command=homeInitialDeviceCommand(created.genesis),id=authorityCommandId(created.logId,command);
  assert.deepEqual(homeAuthorityProposal(created.logId,{source:created.logId,command}),{source:created.logId,generation:id,command});
  assert.throws(()=>homeAuthorityProposal('00'.repeat(32),{source:created.logId,command}),/different Home/);
});
