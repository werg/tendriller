import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { encodeRecord } from '@chronolog/authority';
import { bytesToHex, createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import {
  attachCloudParticipant, readStoredCloudParticipant, registerCloudParticipantRole,
  runCloudParticipantSession,
} from '../src/cloud-participants';
import { createTestPage } from './public-fixture';
import { inDO } from './helpers';
import { syncRequest } from './sync-v3';

it('retains independently verified sharing facts through cloud execution, revocation, bootstrap and host restart', async () => {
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
  const newcomer=await inDO(id,async t=>{
    registerCloudParticipantRole({kind:'sharing-test',defaultLabel:'Sharing test',description:'Verifies observation-derived cloud authority',
      requiredRole:'writer',needsAppHistory:false,defaultConfig:{}});
    const participant=await attachCloudParticipant(t,{id:'sharing-test',kind:'sharing-test',accountId:crypto.randomUUID()});
    return {identity:{publicKey:participant.publicKey},wrapKey:{publicKey:participant.wrapPublicKey}};
  });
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
    await inDO(id, async t => {
      const hosted = await runCloudParticipantSession(t, 'sharing-test', async session => {
        const facts = await session.exportFacts({ includePrivateCas: false });
        return { writer: session.isWriter(newcomer.identity.publicKey),
          observations: facts.evidence.filter(e => e.kind === 'observation').length };
      });
      expect(hosted.value).toEqual({ writer: true, observations: 1 });
      expect(hosted.controlOpsAdded).toBe(0);
      expect(hosted.envelopesAdded).toBe(0);
    });
    await source.observations.revokeDevice(grant.generation);
    const revokedPacket = await source.observations.share('grant-'+grant.generation,target.logId);
    await inDO(id, async t => {
      const hosted = await runCloudParticipantSession(t, 'sharing-test', async session => {
        await session.observations.receive(revokedPacket);
        return session.isWriter(newcomer.identity.publicKey);
      });
      expect(hosted.value).toBe(false);
      expect(hosted.controlOpsAdded).toBe(0);
      expect(hosted.envelopesAdded).toBe(0);
    });
    // The host learns the revocation from the evidence-only hosted delta before
    // any outside replica uploads it. A duplicate upload cannot change that verdict.
    expect((await host()).readers).not.toContain(newcomer.identity.publicKey);
    await target.observations.receive(revokedPacket);
    await upload();
    const before=await host();
    expect(before.readers).not.toContain(newcomer.identity.publicKey);
    expect(before.evidence.filter(e=>e.kind==='observation')).toHaveLength(2);
    await inDO(id, async t => {
      let called = false;
      await expect(runCloudParticipantSession(t, 'sharing-test', async () => { called = true; }))
        .rejects.toMatchObject({ status: 403, code: 'participant_not_active' });
      expect(called).toBe(false);
      expect(readStoredCloudParticipant(t, 'sharing-test')).toBeNull();
    });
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
