// Portable IPC uses Chronolog's real node:sqlite ownership fence; these checks do
// not qualify the reducer SQL engine, WebRTC, or deployment.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,stat,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {listenLocalIpc,connectLocalIpc} from '../../session/ipc.mjs';
import {openExclusiveSqliteFence} from '@chronolog/peer-session/native';
import {probeCapabilities} from '../../contract/transport-probe.mjs';
import {packTarGz,unpackTarGz} from '../../contract/archive.mjs';
import {extractVerifiedTarGz} from '../../contract/release-verify.mjs';
import {createHash} from 'node:crypto';

for(const preferredTransport of ['auto','loopback-tcp'])test(`real ${preferredTransport} IPC connects, authenticates fallback and closes`,async t=>{
  const directory=await mkdtemp(join(await realpath(tmpdir()),'portable-ipc-'));
  let fence;
  t.after(async()=>{try{fence?.close();}finally{await rm(directory,{recursive:true,force:true});}});
  fence=openExclusiveSqliteFence(join(directory,'owner.sqlite'));
  const listener=await listenLocalIpc(directory,socket=>{socket.on('error',()=>{});socket.end('ready');},{preferredTransport,fence});
  const {socket,descriptor}=await connectLocalIpc(directory);
  try {
    const chunks=[];socket.on('data',chunk=>chunks.push(chunk));
    await once(socket,'close');assert.equal(Buffer.concat(chunks).toString(),'ready');
    if(preferredTransport==='loopback-tcp'){
      assert.equal(descriptor.transport,'loopback-tcp');
      assert.equal(listener.verifyLoopbackToken(descriptor.token),true);
      assert.equal(listener.verifyLoopbackToken('0'.repeat(64)),false);
    }else assert.equal(descriptor.transport,process.platform==='win32'?'windows-named-pipe':'unix-socket');
    if(process.platform!=='win32')assert.equal((await stat(join(directory,'endpoint.json'))).mode&0o777,0o600);
  } finally {socket.destroy();await listener.close();}
});

test('extraction and physical IPC locks need no shell tools',async t=>{
  const directory=await mkdtemp(join(await realpath(tmpdir()),'portable-state-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const fence=openExclusiveSqliteFence(join(directory,'owner.sqlite'));
  try{assert.throws(()=>openExclusiveSqliteFence(join(directory,'owner.sqlite')),{code:'OWNER_BUSY'});}finally{fence.close();}
  const archive=packTarGz([{path:'nested/file.txt',bytes:'portable'}]);
  assert.equal(new TextDecoder().decode(unpackTarGz(archive).get('nested/file.txt')),'portable');
  const result=extractVerifiedTarGz(archive,join(directory,'extract'),{expectedSha256:createHash('sha256').update(archive).digest('hex')});
  assert.deepEqual(result.written,['nested/file.txt']);
});

test('capability probe never infers a working SQL engine from WebAssembly presence',async t=>{
  const directory=await mkdtemp(join(await realpath(tmpdir()),'portable-probe-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const report=await probeCapabilities({projectPath:directory,checkNetwork:false});
  assert.equal(report.runtime.sqlEngineValidated,false);
  assert.equal(report.runtime.sqlDefaultEngine,typeof WebAssembly==='object'?'unknown':'unavailable');
  assert.equal(report.networking.wssRelay443,'unknown');assert.equal(report.networking.https443,'unknown');
});

test('failed IPC descriptor publication closes the listening socket',async t=>{
  const directory=await mkdtemp(join(await realpath(tmpdir()),'portable-listen-failure-'));
  let fence;
  t.after(async()=>{try{fence?.close();}finally{await rm(directory,{recursive:true,force:true});}});
  const {mkdir}=await import('node:fs/promises');
  await mkdir(join(directory,'endpoint.json'));
  const servers=()=>process.getActiveResourcesInfo().filter(type=>type==='TCPServerWrap').length;
  const before=servers();
  fence=openExclusiveSqliteFence(join(directory,'owner.sqlite'));
  await assert.rejects(listenLocalIpc(directory,socket=>socket.destroy(),{preferredTransport:'loopback-tcp',fence}));
  // libuv destroys the closed server resource after its close callback.
  for(let turn=0;turn<16 && servers()>before;turn++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(servers(),before);
});

test('HTTP service discovery is never mistaken for a WebSocket relay endpoint',async()=>{
  const {probeTransports}=await import('../../contract/transport-probe.mjs');
  const original=globalThis.WebSocket;let sockets=0;
  globalThis.WebSocket=class{constructor(){sockets++;throw Error('must not probe HTTP-only route');}};
  try {
    const report=await probeTransports({serviceOrigin:'https://service.test',fetcher:async()=>new Response('{}')});
    assert.equal(report.https443.reachable,true);
    assert.equal(report.wssRelay443,'unknown');assert.equal(report.wssRelayProbe,'requires-authenticated-relay-target');
    assert.equal(sockets,0);
  }finally{globalThis.WebSocket=original;}
});
