import assert from 'node:assert/strict';
import test from 'node:test';
import { attachHomeSharingResponder, requestHomeSharing } from '../../session/home-sharing.mjs';

const logId = 'a'.repeat(64), source = 'b'.repeat(64);
const device = { logId, publicKey: 'c'.repeat(3904), wrapKey: 'd'.repeat(2432) };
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
  return { child, home, requests, replies };
}
function reply(w, type, packet) {
  const request = w.requests.at(-1);
  w.child.postMessage({ ...request, type, packet, secret: 'e'.repeat(64), source, generation: 'f'.repeat(32) });
}

test('retains evidence before and during admission, including the final revocation', async () => {
  const w = windows(), calls = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const session = { extensions: { async call(method, args) {
    if (method.endsWith('identity')) return device;
    calls.push([method, args]);
    if (method.endsWith('unlock')) await pending;
  } } };
  const transport = requestHomeSharing(session, 'https://home.example', { targetWindow: w.child, homeWindow: w.home });
  try {
    await tick();
    reply(w, 'evidence', { id: 'early-incomparable' });
    reply(w, 'admission', { id: 'admission' });
    reply(w, 'evidence', { id: 'revocation' });
    assert.equal(calls.length, 1);
    release();
    await transport.ready;
    await tick();
    assert.deepEqual(calls.map(([m, a]) => [m.split('.').at(-1), m.endsWith('unlock') ? a[0].packet.id : a[0].id]), [
      ['unlock', 'admission'], ['receive', 'early-incomparable'], ['receive', 'revocation'],
    ]);
  } finally { transport.close(); }
});

test('close settles a pending authorization, including before identity arrives', async () => {
  const w = windows();
  let release;
  const session = { extensions: { call: () => new Promise(resolve => { release = resolve; }) } };
  const transport = requestHomeSharing(session, 'https://home.example', { targetWindow: w.child, homeWindow: w.home });
  transport.close(); release(device);
  await assert.rejects(transport.ready, /cancelled/);
});

test('child input cannot override the allowlisted target or invoke a different source action', async () => {
  const w = windows(), issued = [];
  const responder = attachHomeSharingResponder({ targetWindow: w.home, isAllowedOrigin: (origin, id) => origin === 'https://child.example' && id === logId,
    getPageSecret: () => 'e'.repeat(64), session: {
      groups:{visibility:async()=>({canRead:true,everyone:false,group:'9'.repeat(64)})},
      onChange: () => () => {}, query: async topic => ({ value: topic==='$exports'?{projection:{kind:'query',topic:'$keys',input:{kind:'currentEpoch',group:'9'.repeat(64)}},recipients:[logId]}:{ grants: {} } }),
      observations: { authorizeDevice: async input => { issued.push(input); return { source, generation: 'f'.repeat(32) }; }, share: async () => ({ id: 'proof',certificate:{source,result:{value:{group:'9'.repeat(64),epoch:1,keyCommitment:'8'.repeat(64),mailboxVerifyKey:'7'.repeat(3904),rotateOnRemove:true}}} }) },
    } });
  try {
    const request = { channel: 'tendriller-sharing/v1', type: 'request', logId, nonce: '1'.repeat(32), device: { ...device, target: source, action: 'revoke', generation: '2'.repeat(32) } };
    w.home.postMessage({ ...request, device: { ...device, publicKey: 'c'.repeat(64) } });
    w.home.postMessage({ ...request, device: { ...device, wrapKey: 'd'.repeat(64) } });
    await tick();
    assert.equal(issued.length, 0, 'classical key shapes cannot obtain a Home grant');
    w.home.postMessage(request);
    await until(()=>w.replies.length===1);
    assert.deepEqual(issued, [{ publicKey: device.publicKey, wrapKey: device.wrapKey, target: logId }]);
    assert.equal(w.replies.length, 1);
    w.home.postMessage(request); // Lost initial response is recoverable without a second grant.
    await until(()=>w.replies.length===2);
    assert.equal(issued.length, 1);
    assert.equal(w.replies.length, 2);
  } finally { responder.close(); }
});

test('coalesces cold witness retries and delivers a source revocation arriving during the initial send', async () => {
  const w=windows(), shares=[];
  let changed, epoch=1, release;
  const blocked=new Promise(resolve=>{release=resolve;});
  const responder=attachHomeSharingResponder({targetWindow:w.home,isAllowedOrigin:()=>true,getPageSecret:()=> 'e'.repeat(64),session:{
    groups:{visibility:async()=>({canRead:true,everyone:false,group:'9'.repeat(64)})},
    onChange:fn=>{changed=fn;return()=>{};},
    query:async topic=>({value:topic==='$exports'?{projection:{kind:'query',topic:'$keys',input:{kind:'currentEpoch',group:'9'.repeat(64)}},recipients:[logId]}:{grants:{}}}),
    observations:{authorizeDevice:async()=>({source,generation:'f'.repeat(32)}),async share(name){
      const at=epoch;shares.push({name,epoch:at});
      if(name.startsWith('grant-') && shares.filter(s=>s.name.startsWith('grant-')).length===1)await blocked;
      return {certificate:{source,result:{value:{group:'9'.repeat(64),epoch:at,keyCommitment:'8'.repeat(64),mailboxVerifyKey:'7'.repeat(3904),rotateOnRemove:true}}}};
    }},
  }});
  try{
    const request={channel:'tendriller-sharing/v1',type:'request',logId,nonce:'1'.repeat(32),device};
    w.home.postMessage(request);
    await until(()=>shares.some(s=>s.name.startsWith('grant-')));
    assert.equal(shares.filter(s=>s.name.startsWith('grant-')).length,1);
    w.home.postMessage(request);w.home.postMessage(request);
    epoch=2;changed();release();
    await until(()=>w.replies.some(r=>r.packet?.certificate.result.value.epoch===2));
    assert.ok(w.replies.some(r=>r.type==='admission'));
    assert.ok(w.replies.some(r=>r.packet?.certificate.result.value.epoch===2),'latest evidence is delivered without another source change or child request');
    assert.equal(shares.filter(s=>s.name.startsWith('grant-')).length,2,'one computation per source revision');
    const count=shares.length;w.home.postMessage(request);await tick();
    assert.equal(shares.length,count,'unchanged retry reuses immutable witness');
  }finally{release();responder.close();}
});
