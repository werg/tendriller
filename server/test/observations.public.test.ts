import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { encodeRecord } from '@chronolog/authority';
import { bytesToHex, createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { createTestPage } from './public-fixture';
import { inDO } from './helpers';
import { syncRequest } from './sync-v3';

it('retains independently verified sharing facts through revocation, bootstrap and host restart', async () => {
  const page = await createTestPage();
  const device = await openApplicationDevice({store:new MemoryBytesStore(),create:true});
  const sourceDevice = await openApplicationDevice({store:new MemoryBytesStore(),create:true});
  const created = await createLogGenesis({privateLog:true,hostPublicKey:JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey,
    creator:{publicKey:device.identity.publicKey,wrapKey:device.wrapKey.publicKey,reader:true,writer:true,administrator:true}});
  const sourceCreated = await createLogGenesis({privateLog:false,
    creator:{publicKey:sourceDevice.identity.publicKey,wrapKey:sourceDevice.wrapKey.publicKey,reader:true,writer:true,administrator:true}});
  const init=await page.ownerApi('POST','peers/enrollment',{action:'initialize',genesis:authorityRecord(created.genesisBytes),casNodes:created.casNodes.map(n=>({hash:n.hash,bytes:bytesToHex(n.bytes)}))});
  expect(init.status).toBe(200);
  const id=(await (await page.api('GET','')).json() as {id:string}).id;
  const target=await createApplicationSession({device,genesis:created.genesisBytes,casNodes:created.casNodes,epochKeys:new Map([[0,created.epoch0Key!]]),wasmModule:quickJsWasm});
  const source=await createApplicationSession({device:sourceDevice,genesis:sourceCreated.genesisBytes,casNodes:sourceCreated.casNodes,wasmModule:quickJsWasm});
  const newcomer=await openApplicationDevice({store:new MemoryBytesStore(),create:true});
  const upload=async()=>{
    const facts=await target.exportFacts({includePrivateCas:false});
    const result=await syncRequest(page.ownerSync,'control',[...facts.publicOps,...facts.evidence.map(e=>encodeRecord(e))],{casPush:facts.casNodes});
    expect(result.status).toBe(200);expect(result.rejected).toEqual([]);expect(result.casRejected.every(r=>r.code==='unreferenced')).toBe(true);
  };
  const host=()=>inDO(id,async t=>{
    const {readControlState}=await import('../src/control-replay');
    const state=await readControlState(t);
    return {readers:state!.control.roster.readers,evidence:state!.control.verifiedFactEvidence,root:state!.control.stateRoot};
  });
  try {
    await target.observations.trustDevices({source:source.logId,policy:{topic:'$devices',writer:true}});
    const grant=await source.observations.authorizeDevice({target:target.logId,publicKey:newcomer.identity.publicKey,wrapKey:newcomer.wrapKey.publicKey});
    await target.observations.admitDevice({...grant,publicKey:newcomer.identity.publicKey,wrapKey:newcomer.wrapKey.publicKey});
    await upload();
    expect((await host()).readers).toContain(newcomer.identity.publicKey);
    await source.observations.revokeDevice(grant.generation);
    await target.observations.receive(await source.observations.share('grant-'+grant.generation,target.logId));
    await upload();
    const before=await host();
    expect(before.readers).not.toContain(newcomer.identity.publicKey);
    expect(before.evidence.filter(e=>e.kind==='observation')).toHaveLength(2);
    await page.restart();
    expect(await host()).toEqual(before);
    const bootstrap=await page.ownerApi('GET','application?bootstrap=1');
    expect(bootstrap.status).toBe(200);
    const body=await bootstrap.text();
    for(const fact of before.evidence.filter(e=>e.kind==='observation')) {
      const ref=(fact.payload as {certificate:string}).certificate;
      expect(body).toContain(ref.slice('cas:sha256-'.length));
    }
  } finally {await source.close();await target.close();}
},60000);

it('verifies a real private-witness proof in workerd and retains its large verifier CAS node across restart', async () => {
  const fixture=(await import('./fixtures/device-proof.json')).default;
  const packed=Uint8Array.from(atob(fixture.data),c=>c.charCodeAt(0));
  const decoded=await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).json() as {
    genesis:number[];ops:number[][];casNodes:{hash:string;bytes:number[];partition:'public'}[];
    certificate:import('@chronolog/peer-session/kernel').ObservationCertificate;proofCas:{hash:string;bytes:number[];partition:'public'}[];
  };
  const page=await createTestPage();
  const init=await page.ownerApi('POST','peers/enrollment',{action:'initialize',genesis:authorityRecord(Uint8Array.from(decoded.genesis)),casNodes:decoded.casNodes.map(n=>({hash:n.hash,bytes:bytesToHex(Uint8Array.from(n.bytes))}))});
  expect(init.status).toBe(200);
  const id=(await (await page.api('GET','')).json() as {id:string}).id;
  const {observationProofModules}=await import('../src/observation-proof');
  const target=await createApplicationSession({device:await openApplicationDevice({store:new MemoryBytesStore(),create:true}),genesis:Uint8Array.from(decoded.genesis),casNodes:decoded.casNodes.map(n=>({...n,bytes:Uint8Array.from(n.bytes)})),wasmModule:quickJsWasm,observationProofModules});
  try {
    await target.observations.receive({certificate:decoded.certificate,casNodes:decoded.proofCas.map(n=>({...n,bytes:Uint8Array.from(n.bytes)}))});
    const facts=await target.exportFacts({includePrivateCas:false});
    const pushed=await syncRequest(page.ownerSync,'control',[...facts.evidence.map(e=>encodeRecord(e)),...decoded.ops.slice(0,1).map(raw=>Uint8Array.from(raw))],{casPush:facts.casNodes});
    expect(pushed.status).toBe(200);expect(pushed.rejected).toEqual([]);expect(pushed.casRejected.every(r=>r.code==='unreferenced')).toBe(true);
    const written=await syncRequest(page.ownerSync,'control',decoded.ops.slice(1).map(raw=>Uint8Array.from(raw)));
    expect(written.status).toBe(200);expect(written.rejected).toEqual([]);
    const publicKey=(decoded.certificate.projection as {publicKey:string}).publicKey;
    const inspect=()=>inDO(id,async t=>{
      const {readControlState}=await import('../src/control-replay');
      const state=await readControlState(t);
      return {reader:state!.control.roster.readers.includes(publicKey),evidence:state!.control.verifiedFactEvidence.length,
        largest:t.db.one<{bytes:number}>('SELECT MAX(length(bytes)) AS bytes FROM control_cas')!.bytes};
    });
    const before=await inspect();expect(before.reader).toBe(true);expect(before.evidence).toBe(1);expect(before.largest).toBeGreaterThan(512*1024);
    await page.restart();expect(await inspect()).toEqual(before);
  } finally {await target.close();}
},60000);
