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
