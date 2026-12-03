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

it('rejects the retained classical private-witness proof before importing its evidence in workerd', async () => {
  const fixture = (await import('./fixtures/device-proof.json')).default;
  const packed = Uint8Array.from(atob(fixture.data), c => c.charCodeAt(0));
  const decoded = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).json() as {
    certificate: import('@chronolog/peer-session/kernel').ObservationCertificate;
    proofCas: { hash: string; bytes: number[]; partition: 'public' }[];
  };
  const { createDeviceRegistryProofVerifier } = await import('@chronolog/peer-session/kernel');
  await expect(createDeviceRegistryProofVerifier(new Uint8Array())).rejects.toMatchObject({ code: 'DEVICE_PROOF_PROFILE_UNSUPPORTED' });
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({ privateLog: false,
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true } });
  const target = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm });
  try {
    expect(device.identity.publicKey).toHaveLength(3904);
    expect(device.wrapKey.publicKey).toHaveLength(2432);
    const before = await target.exportFacts({ includePrivateCas: false });
    await expect(target.observations.receive({ certificate: decoded.certificate,
      casNodes: decoded.proofCas.map(node => ({ ...node, bytes: Uint8Array.from(node.bytes) })) })).rejects.toMatchObject({ code: 'DEVICE_PROOF_PROFILE_UNSUPPORTED' });
    const after = await target.exportFacts({ includePrivateCas: false });
    expect(after.evidence).toEqual(before.evidence);
    expect(after.publicOps).toEqual(before.publicOps);
  } finally { await target.close(); }
}, 60000);
