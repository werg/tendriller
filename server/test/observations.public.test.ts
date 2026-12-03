import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { encodeRecord, evidenceDigest } from '@chronolog/authority';
import { bytesToHex, createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { computeCasHash, encodeCasNode, MemoryBytesStore, type ObservationCertificate } from '@chronolog/peer-session/kernel';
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
    await target.observations.receive(await source.observations.share('grant-'+grant.generation,target.logId));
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

it('refuses unqualified v1 and v2 private-witness proof packets without admitting a device', async () => {
  const { createDeviceRegistryProofVerifier } = await import('@chronolog/peer-session/kernel');
  await expect(createDeviceRegistryProofVerifier(new Uint8Array())).rejects.toMatchObject({ code: 'DEVICE_PROOF_PROFILE_UNSUPPORTED' });
  const page = await createTestPage();
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const newcomer = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({ privateLog: true, hostPublicKey: JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey,
    creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, reader: true, writer: true, administrator: true } });
  expect((await page.ownerApi('POST', 'peers/enrollment', { action: 'initialize', genesis: authorityRecord(created.genesisBytes),
    casNodes: created.casNodes.map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })) })).status).toBe(200);
  const id = (await (await page.api('GET', '')).json() as { id: string }).id;
  const target = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key!]]), wasmModule: quickJsWasm });
  const inspect = () => inDO(id, async t => {
    const { readControlState } = await import('../src/control-replay');
    const state = (await readControlState(t))!.control;
    return { readers: state.roster.readers, evidence: state.verifiedFactEvidence, root: state.stateRoot };
  });
  try {
    const source = 'ab'.repeat(32);
    await target.observations.trustDevices({ source, policy: { topic: '$devices', writer: true } });
    const facts = await target.exportFacts({ includePrivateCas: false });
    expect((await syncRequest(page.ownerSync, 'control', facts.publicOps, { casPush: facts.casNodes })).rejected).toEqual([]);
    const before = await inspect();
    const beforeFacts = await target.exportFacts({ includePrivateCas: false });
    expect(before.readers).not.toContain(newcomer.identity.publicKey);
    for (const profile of ['risc0-device-registry/v1', 'risc0-device-registry/v2']) {
      const links = ['01'.repeat(32), '02'.repeat(32), '03'.repeat(32)];
      const certificate = {
        format: 'chronolog-observation/v1', source,
        proof: { profile, receiptRef: `cas:sha256-${links[0]}`, journalRef: `cas:sha256-${links[1]}`, verifierRef: `cas:sha256-${links[2]}` },
        projection: { kind: 'device-authorized', target: target.logId, publicKey: newcomer.identity.publicKey, wrapKey: newcomer.wrapKey.publicKey },
        coverage: [], result: { present: true, value: true },
      };
      await expect(target.observations.receive({ certificate: certificate as unknown as ObservationCertificate, casNodes: [] }))
        .rejects.toMatchObject({ code: 'DEVICE_PROOF_PROFILE_UNSUPPORTED' });
      expect(target.isReader(newcomer.identity.publicKey)).toBe(false);
      // A caller bypassing the SDK sends the same claim to the blind host. Its CAS content
      // hashes correctly, but an unsupported proof profile never becomes verified evidence.
      const payload = new TextEncoder().encode(JSON.stringify(certificate));
      const hash = computeCasHash(payload, links), bytes = encodeCasNode(payload, links);
      const evidence = { kind: 'observation', payload: { logId: target.logId, certificate: `cas:sha256-${hash}` }, data: null };
      const pushed = await syncRequest(page.ownerSync, 'control', [encodeRecord(evidence)], { casPush: [{ hash, bytes }] });
      expect(pushed.status).toBe(200);
      expect(pushed.reply!.accepted).toBe(0);
      expect(pushed.rejected).toEqual([{ id: await evidenceDigest(evidence), code: 'policy' }]);
      expect(await inspect()).toEqual(before);
    }
    const afterFacts = await target.exportFacts({ includePrivateCas: false });
    expect(afterFacts.evidence).toEqual(beforeFacts.evidence);
    expect(afterFacts.publicOps).toEqual(beforeFacts.publicOps);
    await page.restart();
    expect(await inspect()).toEqual(before);
  } finally { await target.close(); }
}, 60000);
