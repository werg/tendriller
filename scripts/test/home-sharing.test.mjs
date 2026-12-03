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
function reply(w, type, packet, options = {}) {
  const request = w.requests.at(-1);
  w.child.postMessage({ ...request, type, packet, secret: 'e'.repeat(64), source, generation: 'f'.repeat(32), ...options });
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

test('one slow unlock coalesces exact cloned retries without delaying changed custody evidence', async () => {
  const w = windows(), calls = [];
  const packet = { certificate: { source, result: { value: true } }, casNodes: [{ partition: 'public', hash: '1'.repeat(64), bytes: new Uint8Array([3, 5, 8]) }] };
  const custodyPacket = { certificate: { source, result: { value: { epoch: 0 } } }, casNodes: [{ partition: 'public', hash: '2'.repeat(64), bytes: new Uint8Array([13, 21]) }] };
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
    reply(w, 'admission', structuredClone(packet), { custodyPacket: structuredClone(custodyPacket) });
    for (let i = 0; i < 17; i++) reply(w, 'admission', structuredClone(packet), { custodyPacket: structuredClone(custodyPacket) });
    const changed = structuredClone(custodyPacket);
    changed.certificate.result.value.epoch = 1;
    reply(w, 'evidence', structuredClone(packet), { custodyPacket: changed });
    assert.equal(calls.length, 1, 'unlock is still genuinely in flight');
    release();
    await transport.ready;
    await tick();
    assert.deepEqual(calls.map(([method]) => method.split('.').at(-1)), ['unlock', 'receive']);
    assert.deepEqual(calls[1][1], [packet, changed], 'the next verification is the distinct custody evidence');
    reply(w, 'evidence', structuredClone(packet), { custodyPacket: structuredClone(changed) });
    await tick();
    assert.equal(calls.length, 2, 'one completed pair suppresses a late exact retry');
  } finally { release(); transport.close(); }
});

test('identical early evidence cannot suppress the credential-bearing admission', async () => {
  const w = windows(), calls = [];
  const packet = { certificate: { source }, casNodes: [] };
  const transport = requestHomeSharing({ extensions: { async call(method, args) {
    if (method.endsWith('identity')) return device;
    calls.push([method, args]);
  } } }, 'https://home.example', { targetWindow: w.child, homeWindow: w.home });
  try {
    await tick();
    reply(w, 'evidence', structuredClone(packet));
    reply(w, 'admission', structuredClone(packet), { secret: '9'.repeat(64), generation: '8'.repeat(32) });
    await until(() => calls.length === 1);
    await transport.ready;
    await tick();
    assert.equal(calls[0][0], 'admission.sharing.unlock');
    assert.equal(calls[0][1][0].secret, '9'.repeat(64));
    assert.equal(calls[0][1][0].generation, '8'.repeat(32));
    assert.equal(calls.length, 1, 'the completed pair can skip the now-redundant early evidence');
  } finally { transport.close(); }
});

test('coalescing preserves every graph byte and failed-delivery retry', async () => {
  const w = windows(), calls = [], errors = [];
  const packet = { certificate: { source, result: { value: true } }, disclosure: { computationRef: 'same-declared-ref' }, casNodes: [{ partition: 'public', hash: '1'.repeat(64), bytes: new Uint8Array([1, 2, 3]) }] };
  let release, attempts = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const session = { extensions: { async call(method, args) {
    if (method.endsWith('identity')) return device;
    calls.push([method, args]);
    if (method.endsWith('unlock')) {
      await pending;
      if (++attempts === 1) throw Error('dependency temporarily unavailable');
    }
  } } };
  const transport = requestHomeSharing(session, 'https://home.example', { targetWindow: w.child, homeWindow: w.home, onError: error => errors.push(error.message) });
  try {
    await tick();
    reply(w, 'admission', structuredClone(packet));
    reply(w, 'admission', structuredClone(packet));
    // Both are queued before admission; declared refs do not stand in for bytes.
    const changed = structuredClone(packet);
    changed.casNodes[0].bytes[2] ^= 1;
    reply(w, 'admission', changed, { secret: '9'.repeat(64) });
    release();
    await until(() => errors.length === 1);
    assert.equal(calls.length, 1, 'the failed delivery remains queued for its normal retry');
    await transport.ready;
    await until(() => calls.length === 3);
    assert.deepEqual(calls.map(([method]) => method.split('.').at(-1)), ['unlock', 'unlock', 'receive']);
    assert.deepEqual(calls[1][1][0].packet, packet, 'retry verifies the originally failed bytes');
    assert.deepEqual(calls[2][1][0], changed, 'same claimed refs with changed bytes are not dropped');
    assert.deepEqual(errors, ['dependency temporarily unavailable']);
  } finally { release(); transport.close(); }
});

test('a later window listener cannot mutate the packet recorded as successfully delivered', async () => {
  const w = windows(), calls = [];
  const packet = { certificate: { source, result: { value: true } }, casNodes: [{ partition: 'public', hash: '1'.repeat(64), bytes: new Uint8Array([1, 2, 3]) }] };
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const transport = requestHomeSharing({ extensions: { async call(method, args) {
    if (method.endsWith('identity')) return device;
    // The real owner RPC clones its input before awaiting the Worker result.
    calls.push([method, structuredClone(args)]);
    if (method.endsWith('unlock')) await pending;
  } } }, 'https://home.example', { targetWindow: w.child, homeWindow: w.home });
  try {
    await tick();
    reply(w, 'admission', packet);
    packet.certificate.result.value = false;
    packet.casNodes[0].bytes[2] ^= 1;
    release();
    await transport.ready;
    reply(w, 'evidence', structuredClone(packet));
    await tick();
    assert.equal(calls.length, 2, 'the changed graph was never verified by the initial RPC');
    assert.equal(calls[0][1][0].packet.certificate.result.value, true);
    assert.deepEqual(calls[0][1][0].packet.casNodes[0].bytes, new Uint8Array([1, 2, 3]));
    assert.equal(calls[1][0], 'admission.sharing.receive');
    assert.deepEqual(calls[1][1][0], packet);
  } finally { release(); transport.close(); }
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
