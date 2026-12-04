import assert from 'node:assert/strict';
import test from 'node:test';
import {attachChildHomeUnlock,attachHomeUnlockResponder,buildHomeBounceUrl,takeHomeUnlockFragment,HOME_UNLOCK_SOURCE} from '../../session/home-unlock.mjs';

const logId='a'.repeat(64),source='b'.repeat(64),id='c'.repeat(64),sourceGroup='d'.repeat(64);
const packet={certificate:{source},casNodes:[]};
const until=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,5));}throw Error('Timed out');};
function world({approve=true,administrator=true}={}){
  const homeOrigin='https://home.example',childOrigin='https://child.example';
  const homeListeners=new Set(),childListeners=new Set(),calls=[],messages=[];
  let openedUrl,blocked=false;
  const child={location:{hash:'',pathname:'/',search:''},history:{replaceState(){child.location.hash='';}},
    addEventListener(_type,fn){childListeners.add(fn);},removeEventListener(_type,fn){childListeners.delete(fn);},
    confirm(message){messages.push(message);return approve;},
    postMessage(data,origin){assert.equal(origin,childOrigin);if(blocked)return;for(const fn of [...childListeners])fn({data,origin:homeOrigin,source:home});}};
  const home={location:{origin:homeOrigin},open(url){openedUrl=url;child.location.hash=new URL(url).hash;return child;},
    addEventListener(_type,fn){homeListeners.add(fn);},removeEventListener(_type,fn){homeListeners.delete(fn);},
    postMessage(data,origin){assert.equal(origin,homeOrigin);for(const fn of [...homeListeners])fn({data,origin:childOrigin,source:child});}};
  child.opener=home;
  const session={extensions:{subscribe(){return()=>{};},async call(name,args){
    if(name==='admission.state')return{phase:'admitted',administrator,logId};
    if(name==='groups.status')return [{ id:sourceGroup, label:"journal", homeShareable:true }];
    if(name==='admission.sharing.verifyStep')return {status:'verified'};
    calls.push({name,args});if(name==='admission.sharing.identity')return {logId,publicKey:'11'.repeat(1952),wrapKey:'22'.repeat(1184)};assert.equal(name,'admission.sharing.enroll');return{bridgeId:id};
  }}};
  const responder=attachHomeUnlockResponder({targetWindow:home,isAllowedOrigin:(origin,log)=>origin===childOrigin&&log===logId});
  return{home,child,homeOrigin,childOrigin,session,responder,calls,messages,homeListeners,childListeners,
    opened:()=>openedUrl,block:()=>{blocked=true;},deliver:(data,{origin=homeOrigin,sender=home}={})=>{for(const fn of [...childListeners])fn({data,origin,source:sender});}};
}

test('Home transport never responds with bearer secrets and discards retired credential fragments',()=>{
  const w=world();let called=false;
  for(const fn of w.homeListeners)fn({origin:w.childOrigin,source:{postMessage(){called=true;}},data:{source:HOME_UNLOCK_SOURCE,type:'request',logId,nonce:'11'.repeat(16)}});
  assert.equal(called,false);
  w.child.location.hash='#home-unlock='+Buffer.from(JSON.stringify({secret:'ee'.repeat(32)})).toString('base64url');
  assert.equal(takeHomeUnlockFragment(w.child),null);assert.equal(w.child.location.hash,'');
  w.responder.close();
});

test('Home bounce is an allowlisted routing hint, never a credential or proof',async()=>{
  const w=world();
  const url=buildHomeBounceUrl({homeUrl:w.homeOrigin,logId,returnUrl:w.childOrigin+'/app'});
  const result=await w.responder.handleBounceHash(new URL(url).hash);
  assert.equal(result.redirectUrl,w.childOrigin+'/app#home-origin='+encodeURIComponent(w.homeOrigin));
  assert.equal(JSON.stringify(result).includes('secret'),false);
  const bad=buildHomeBounceUrl({homeUrl:w.homeOrigin,logId,returnUrl:'https://evil.example/'});
  assert.equal((await w.responder.handleBounceHash(new URL(bad).hash)).reason,'origin_denied');
  assert.throws(()=>buildHomeBounceUrl({homeUrl:w.homeOrigin,logId,returnUrl:'javascript:alert(1)'}));
  w.responder.close();
});

test('receive-bridge enrollment confirms exact Home root and keeps proof out of URL',async()=>{
  const w=world();
  const pending=w.responder.enrollPage(w.childOrigin,{logId,id,source,sourceGroup,packet,timeoutMs:2000});
  const fragment=takeHomeUnlockFragment(w.child);
  const payload=JSON.parse(Buffer.from(fragment.split('=')[1],'base64url'));
  assert.equal(payload.version,2);assert.equal(payload.id,id);assert.equal(payload.sourceGroup,sourceGroup);
  assert.equal(Object.hasOwn(payload,'secret'),false);assert.equal(Object.hasOwn(payload,'packet'),false);
  const attached=attachChildHomeUnlock(w.session,w.child,fragment);
  assert.equal((await pending).bridgeId,id);
  assert.deepEqual(w.calls,[{name:'admission.sharing.enroll',args:[{id,source,sourceGroup,packet,groups:['default',sourceGroup]}]}]);
  assert.match(w.messages[0],new RegExp(source));assert.ok(w.messages[0].includes(w.homeOrigin));
  attached.close();w.responder.close();
});

test('enrollment rejects spoofed Window/origin/nonce and mismatched bridge bindings',async()=>{
  const w=world();w.block();
  const pending=w.responder.enrollPage(w.childOrigin,{logId,id,source,sourceGroup,packet,timeoutMs:2000});
  const fragment=takeHomeUnlockFragment(w.child),payload=JSON.parse(Buffer.from(fragment.split('=')[1],'base64url'));
  const attached=attachChildHomeUnlock(w.session,w.child,fragment);
  await until(()=>w.childListeners.size===2);
  const data={source:HOME_UNLOCK_SOURCE,type:'enroll-evidence',logId,nonce:payload.nonce,bridge:{id,source,sourceGroup,packet}};
  w.deliver(data,{origin:'https://evil.example'});w.deliver(data,{sender:{}});w.deliver({...data,nonce:'00'.repeat(16)});
  w.deliver({...data,bridge:{...data.bridge,id:'00'.repeat(32)}});
  assert.equal(w.calls.length,0);
  w.deliver(data);assert.equal((await pending).bridgeId,id);assert.equal(w.calls.length,1);
  attached.close();w.responder.close();
});

test('known-root enrollment still requires explicit approval and an administrator',async()=>{
  for(const settings of [{approve:false},{administrator:false}]){
    const w=world(settings),pending=w.responder.enrollPage(w.childOrigin,{logId,id,source,sourceGroup,packet,timeoutMs:2000});
    const attached=attachChildHomeUnlock(w.session,w.child,takeHomeUnlockFragment(w.child));
    await assert.rejects(pending,/not approved|Administrator access/);assert.equal(w.calls.length,0);
    attached.close();w.responder.close();
  }
});

test('closing enrollment clears pending listeners and old bearer API inputs are rejected',async()=>{
  const w=world();
  await assert.rejects(w.responder.enrollPage(w.childOrigin,{logId,id,source,sourceGroup,packet,secret:'aa'.repeat(32)}),/retired/);
  const pending=w.responder.enrollPage(w.childOrigin,{logId,id,source,sourceGroup,packet,timeoutMs:2000});
  assert.equal(w.homeListeners.size,1);w.responder.close();await assert.rejects(pending,/cancelled/);assert.equal(w.homeListeners.size,0);
});


test('malformed enrollment cannot fall through to an ordinary sharing request',async()=>{
  const w=world();
  const attached=attachChildHomeUnlock(w.session,w.child,'#home-enroll=not-json');
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(w.calls,[]);assert.deepEqual(w.messages,[]);
  assert.equal(w.homeListeners.size,0);assert.equal(w.childListeners.size,0);
  attached.close();w.responder.close();
});


test('enrollment hands over only after exact Home descriptor activation acknowledgement',async()=>{
  const w=world(),pending=w.responder.enrollPage(w.childOrigin,{logId,id,source,sourceGroup,packet,timeoutMs:2000});
  const fragment=takeHomeUnlockFragment(w.child),payload=JSON.parse(Buffer.from(fragment.split('=')[1],'base64url'));
  const attached=attachChildHomeUnlock(w.session,w.child,fragment),enrolled=await pending;
  assert.equal(enrolled.bridgeId,id);assert.equal(typeof enrolled.finish,'function');
  assert.equal(w.calls.length,1,'bridge preparation alone does not self-admit');
  const ready={source:HOME_UNLOCK_SOURCE,type:'enroll-ready',logId,nonce:payload.nonce,bridgeId:id,homeSource:source};
  w.deliver(ready,{origin:'https://evil.example'});w.deliver(ready,{sender:{}});w.deliver({...ready,nonce:'00'.repeat(16)});
  w.deliver({...ready,homeSource:'00'.repeat(32)});w.deliver({...ready,bridgeId:'00'.repeat(32)});
  assert.equal(w.calls.length,1);
  enrolled.finish();await until(()=>w.calls.some(call=>call.name==='admission.sharing.identity'));
  assert.equal(w.childListeners.size,1,'only sharing listener remains after one-time enrollment acknowledgement');
  attached.close();w.responder.close();assert.equal(w.childListeners.size,0);
});
