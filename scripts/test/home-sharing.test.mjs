import assert from 'node:assert/strict';
import test from 'node:test';
import { attachHomeSharingResponder, requestHomeSharing } from '../../session/home-sharing.mjs';

const logId = 'a'.repeat(64), source = 'b'.repeat(64);
const device = { logId, publicKey: 'c'.repeat(3904), wrapKey: 'd'.repeat(2368) };
const authorityMock = (issued, exportProof) => ({
  query: async q => q.kind === 'devices' ? [{generation:'f'.repeat(64),wrapKey:device.wrapKey,capabilities:['member']}] : true,
  endorse: async input => { issued.push(input); return {id:'f'.repeat(64),operation:{materialized:async()=>({outcome:'accepted'})}}; },
  prepare: exportProof,
});
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  const deadline=Date.now()+10000;
  while(!predicate()){assert.ok(Date.now()<deadline,'transport condition timed out');await new Promise(resolve=>setTimeout(resolve,5));}
}
function windows() {
  const childListeners = new Set(), homeListeners = new Set(), requests = [], replies = [];
  const child = {
    addEventListener: (_, f) => childListeners.add(f), removeEventListener: (_, f) => childListeners.delete(f),
    postMessage(data) { replies.push(data); for (const f of childListeners) f({ data, origin: 'https://home.example', source: home }); },
  };
  const home = {
    addEventListener: (_, f) => homeListeners.add(f), removeEventListener: (_, f) => homeListeners.delete(f),
    postMessage(data) { requests.push(data); for (const f of homeListeners) f({ data, origin: 'https://child.example', source: child }); },
  };
  return { child, home, requests, replies, homeListeners };
}
function reply(w, type, packet) {
  const request = w.requests.at(-1);
  w.child.postMessage({ ...request, type, packet, capsule:packet, sourcePacket:{id:'source-epoch'} });
}

test('consumes earlier evidence before admission and retains revocation arriving during admission', async () => {
  const w = windows(), calls = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const session = { extensions: { async call(method, args) {
    if (method.endsWith('identity')) return device;
    if (method.endsWith('verifyStep')) return {status:'verified'};
    calls.push([method, args]);
    if (method.endsWith('unlock')) await pending;
  } } };
  const transport = requestHomeSharing(session, 'https://home.example', { targetWindow: w.child, homeWindow: w.home });
  try {
    await tick();
    reply(w, 'evidence', { id: 'early-incomparable' });
    reply(w, 'admission', { id: 'admission' });
    await until(()=>calls.length===2);
    reply(w, 'evidence', { id: 'revocation' });
    release();
    await transport.ready;
    await tick();
    assert.deepEqual(calls.map(([m, a]) => [m.split('.').at(-1), m.endsWith('unlock') ? a[0].capsule.id : a[0].id]), [
      ['receive', 'early-incomparable'], ['unlock', 'admission'], ['receive', 'revocation'],
    ]);
    assert.equal(calls.find(([m])=>m.endsWith('unlock'))[1][0].requestId,w.requests[0].nonce);
    assert.match(w.requests[0].nonce,/^[0-9a-f]{32}$/u);
  } finally { transport.close(); }
});

test('incomplete original source history settles Home authorization without retrying its packet', async () => {
  const w=windows(), factIds=['e'.repeat(64)];
  let verifications=0, consumed=false;
  const session={extensions:{async call(name){
    if(name.endsWith('identity'))return device;
    if(name.endsWith('verifyStep')){verifications++;return {status:'requires-inputs',source,factIds};}
    if(name.endsWith('unlock'))consumed=true;
  }}};
  const transport=requestHomeSharing(session,'https://home.example',{targetWindow:w.child,homeWindow:w.home});
  const settled=assert.rejects(transport.ready,error=>{
    assert.equal(error.code,'OBSERVATION_INPUTS_REQUIRED');
    assert.equal(error.source,source);
    assert.deepEqual(error.factIds,factIds);
    return true;
  });
  try{
    await tick();reply(w,'admission',{id:'incomplete'});
    await settled;
    assert.equal(verifications,1);
    assert.equal(consumed,false);
    assert.equal(w.requests.at(-1).type,'detach','terminal verification releases the source transfer owner');
  }finally{transport.close();}
});

test('close settles a pending authorization, including before identity arrives', async () => {
  const w = windows();
  let release;
  const session = { extensions: { call: () => new Promise(resolve => { release = resolve; }) } };
  const transport = requestHomeSharing(session, 'https://home.example', { targetWindow: w.child, homeWindow: w.home });
  transport.close();
  await assert.rejects(transport.ready, /cancelled/);
  release(device);
});

test('revocation queued during hydration is incorporated before the older admission is consumed', async () => {
  const w=windows(), events=[];
  let release, verifying=false;
  const blocked=new Promise(resolve=>{release=resolve;});
  const session={extensions:{async call(name,args){
    if(name.endsWith('identity'))return device;
    if(name.endsWith('verifyStep')){
      if(args[0].id==='admission'){verifying=true;await blocked;}
      return {status:'verified'};
    }
    if(name.endsWith('receive'))events.push('revocation');
    if(name.endsWith('unlock')){assert.deepEqual(events,['revocation']);events.push('admission');}
  }}};
  const transport=requestHomeSharing(session,'https://home.example',{targetWindow:w.child,homeWindow:w.home});
  try{
    await tick();reply(w,'admission',{id:'admission'});
    await until(()=>verifying);
    reply(w,'evidence',{id:'revocation'});
    release();await transport.ready;
    assert.deepEqual(events,['revocation','admission']);
  }finally{release();transport.close();}
});

test('child input cannot override the allowlisted target or invoke a different source action', async () => {
  const w = windows(), issued = [];
  const responder = attachHomeSharingResponder({ targetWindow: w.home, isAllowedOrigin: (origin, id) => origin === 'https://child.example' && id === logId,
    getPageBridge: () => ({bridgeId:'e'.repeat(64),sourceGroup:'9'.repeat(64)}), session: {
      groups:{visibility:async()=>({canRead:true,everyone:false,group:'9'.repeat(64)})},
      onChange: () => () => {}, query: async topic => ({ value: topic==='$exports'?{projection:{kind:'query',topic:'$keys',input:{kind:'currentEpoch',group:'9'.repeat(64)}},recipients:[logId]}:{ grants: {} } }),
      extensions:{call:async()=>({logId:source})},
      authority:authorityMock(issued,async()=>({certificate:{source,result:{value:true}}})),
      observations: { share: async () => ({ id: 'proof',certificate:{source,result:{value:{group:'9'.repeat(64),epoch:1,keyCommitment:'8'.repeat(64),mailboxVerifyKey:'7'.repeat(3904),rotateOnRemove:true}}} }) },
    } });
  try {
    const request = { channel: 'tendriller-sharing/v1', type: 'request', logId, nonce: '1'.repeat(32), device: { ...device, target: source, action: 'revoke', generation: '2'.repeat(32) } };
    w.home.postMessage({ ...request, device: { ...device, publicKey: 'c'.repeat(64) } });
    w.home.postMessage({ ...request, device: { ...device, wrapKey: 'd'.repeat(64) } });
    await tick();
    assert.equal(issued.length, 0, 'classical key shapes cannot obtain a Home grant');
    w.home.postMessage(request);
    await until(()=>w.replies.length===1);
    assert.deepEqual(issued, [], 'an allowlisted child never creates native authority');
    assert.equal(w.replies[0].type,'bridge-request');
    assert.equal(w.replies.length, 1);
    w.home.postMessage(request); // Lost initial response is recoverable without a second grant.
    await until(()=>w.replies.length===2);
    assert.equal(issued.length, 0);
    assert.equal(w.replies.length, 2);
  } finally { responder.close(); }
});

test('coalesces cold witness retries and delivers a source revocation arriving during the initial send', async () => {
  const w=windows(), shares=[], released=[];
  let changed, epoch=1, release;
  const blocked=new Promise(resolve=>{release=resolve;});
  async function share(name){
    const at=epoch;shares.push({name,epoch:at});
    if(name==='authority' && shares.filter(s=>s.name==='authority').length===1)await blocked;
    return {transfer:{lease:String(shares.length).padStart(64,'0'),root:'cas:sha256-'+source},certificate:{source,result:{value:{group:'9'.repeat(64),epoch:at,keyCommitment:'8'.repeat(64),mailboxVerifyKey:'7'.repeat(3904),rotateOnRemove:true}}}};
  }
  const responder=attachHomeSharingResponder({targetWindow:w.home,isAllowedOrigin:()=>true,getPageBridge:()=>({bridgeId:'e'.repeat(64),sourceGroup:'9'.repeat(64)}),session:{
    groups:{visibility:async()=>({canRead:true,everyone:false,group:'9'.repeat(64)})},
    onChange:fn=>{changed=fn;return()=>{};},
    query:async topic=>({value:topic==='$exports'?{projection:{kind:'query',topic:'$keys',input:{kind:'currentEpoch',group:'9'.repeat(64)}},recipients:[logId]}:{grants:{}}}),
    extensions:{call:async()=>({logId:source})},
    authority:authorityMock([],()=>share('authority')),
    observations:{prepare:()=>share('epoch'),verifyStep:async()=>({status:'verified'}),releasePrepared:async transfer=>{released.push(transfer.lease);}},
    openReceiveBridge:async()=>({recipient:device.publicKey}),
  }});
  try{
    const request={channel:'tendriller-sharing/v1',type:'request',logId,nonce:'1'.repeat(32),device};
    w.home.postMessage(request);
    await until(()=>w.replies.some(r=>r.type==='bridge-request'));
    const bridge={...request,type:'bridge',capsule:{packet:{certificate:{projection:{kind:'query',topic:'$keys',input:{kind:'receiveBridge',id:'e'.repeat(64)}}}}}};
    w.home.postMessage(bridge);
    await until(()=>shares.some(s=>s.name==='authority'));
    assert.equal(shares.filter(s=>s.name==='authority').length,1);
    w.home.postMessage(bridge);w.home.postMessage(bridge);
    epoch=2;changed();release();
    await until(()=>w.replies.some(r=>r.packet?.certificate.result.value.epoch===2));
    assert.ok(w.replies.some(r=>r.type==='admission'));
    assert.ok(w.replies.some(r=>r.packet?.certificate.result.value.epoch===2),'latest evidence is delivered without another source change or child request');
    assert.equal(shares.filter(s=>s.name==='authority').length,2,'one computation per source revision');
    const count=shares.length;w.home.postMessage(request);await tick();
    assert.equal(shares.length,count,'a retry requests the current target bridge before recomputing delivery');
    for(const fn of w.homeListeners)fn({data:{...request,type:'detach'},origin:'https://child.example',source:{}});
    await tick();assert.equal(released.length,0,'another window cannot cancel retained transfers');
    w.home.postMessage({...request,type:'detach'});
    await until(()=>released.length===count);
    changed();await tick();assert.equal(shares.length,count,'cancelled transfer receives no later publications');
  }finally{release();responder.close();}
});


test('closed Home windows settle promptly and status callbacks cannot break verification', async () => {
  const w = windows(), states=[];
  const session={extensions:{call:async name=>name.endsWith('identity')?device:{status:'verified'}}};
  const transport=requestHomeSharing(session,'https://home.example',{targetWindow:w.child,homeWindow:w.home,onState:phase=>{states.push(phase);throw Error('UI callback failed');}});
  await tick();
  reply(w,'pending');
  assert.deepEqual(states,['opening','waiting-approval']);
  w.home.closed=true;
  await assert.rejects(transport.ready,/HOME_WINDOW_CLOSED/);
  assert.equal(states.at(-1),'error');
  transport.close();
});

test('session abort settles Home opening while identity is still unavailable',async()=>{
  const w=windows(),abort=new AbortController();let release;
  const transport=requestHomeSharing({signal:abort.signal,extensions:{call:()=>new Promise(resolve=>{release=resolve;})}},'https://home.example',{targetWindow:w.child,homeWindow:w.home});
  abort.abort();
  await assert.rejects(transport.ready,/cancelled/);
  release(device);
});
