import { expect, it } from 'vitest';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { encodeRecord, evidenceDigest } from '@chronolog/authority';
import { bytesToHex, createApplicationSession, createSigningIdentity, destroySigningPrivateKey, openApplicationDevice } from '@chronolog/peer-session';
import {
  MemoryBytesStore, parseCasRef, readBlobDag, putDeviceRegistryProjectionProof,
  putObservationCertificate, runEphemeralHostedSession, type ObservationCertificate,
} from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../contract/authority.mjs';
import { observationProofModules } from '../src/observation-proof';
import { createTestPage } from './public-fixture';
import { inDO } from './helpers';
import { syncRequest } from './sync-v3';

type EncodedNode = { hash: string; bytes: string; partition: 'public' };
type Packet = { certificate: ObservationCertificate; casNodes: EncodedNode[] };
type Fixture = {
  genesis: string; ops: string[]; casNodes: EncodedNode[];
  certificate: ObservationCertificate; proofCas: EncodedNode[]; revocation: Packet;
};
const decode = (value: string) => Uint8Array.from(atob(value), character => character.charCodeAt(0));
const node = (value: EncodedNode) => ({ ...value, bytes: decode(value.bytes) });

it('verifies a real ML-DSA private-witness proof, rejects forgery and retracts authority after signed revocation', async () => {
  const fixture = (await import('./fixtures/device-proof.json')).default;
  expect(fixture.format).toBe('chronolog-proof-test-fixture/v2');
  const packed = decode(fixture.data);
  const decoded = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'))).json() as Fixture;
  if (!('proof' in decoded.certificate) || decoded.certificate.projection.kind !== 'device-authorized') throw new Error('proof fixture required');
  const publicKey = decoded.certificate.projection.publicKey;
  const verifierHash = parseCasRef(decoded.certificate.proof.verifierRef);
  const verifierNode = decoded.proofCas.find(value => value.hash === verifierHash);
  expect(verifierNode).toBeDefined();
  const verifierBytes = decode(verifierNode!.bytes).byteLength;
  expect(verifierBytes).toBeGreaterThan(64 * 1024);

  const page = await createTestPage();
  const initialized = await page.ownerApi('POST', 'peers/enrollment', {
    action: 'initialize', genesis: authorityRecord(decode(decoded.genesis)),
    casNodes: decoded.casNodes.map(value => ({ hash: value.hash, bytes: bytesToHex(decode(value.bytes)) })),
  });
  expect(initialized.status).toBe(200);
  const id = (await (await page.api('GET', '')).json() as { id: string }).id;
  const target = await createApplicationSession({
    device: await openApplicationDevice({ store: new MemoryBytesStore(), create: true }),
    genesis: decode(decoded.genesis), casNodes: decoded.casNodes.map(node),
    wasmModule: quickJsWasm, observationProofModules,
  });
  const inspect = () => inDO(id, async t => {
    const { readControlState } = await import('../src/control-replay');
    const { loadControlCasRows, loadControlOpRows, publicHistory } = await import('../src/history-archive');
    const stored = (await readControlState(t))!;
    const state = stored.control;
    // The control replica intentionally folds only control_ops. Public application
    // ops live in the mailbox; a hosted reader replays both authenticated stores.
    const publicOps = (await loadControlOpRows(t)).map(row => row.raw);
    for await (const row of publicHistory(t, stored.logId)) publicOps.push(row.raw);
    const signer = await createSigningIdentity();
    let app: unknown;
    try {
      const { value, delta } = await runEphemeralHostedSession({
        genesisBytes: stored.genesisBytes, signer, publicOps, encryptedEnvelopes: [],
        publicCasNodes: await loadControlCasRows(t), evidence: state.verifiedFactEvidence,
        wasmModule: quickJsWasm, observationProofModules, maxSnapshotBytes: 0,
      }, async session => session.topic('app'));
      expect(delta.newPublicOps).toHaveLength(0);
      expect(delta.newEvidence).toHaveLength(0);
      app = value;
    } finally { destroySigningPrivateKey(signer.privateKey); }
    return {
      writer: state.roster.writers.includes(publicKey),
      app,
      observations: state.verifiedFactEvidence.filter(value => value.kind === 'observation').length,
      root: state.stateRoot,
      verifierBytes: t.db.one<{ bytes: number }>('SELECT length(bytes) AS bytes FROM control_cas WHERE hash = ?', verifierHash)?.bytes ?? 0,
    };
  });
  const inspectHosted = async () => {
    const facts = await target.exportFacts({ includePrivateCas: false });
    const signer = await createSigningIdentity();
    try {
      const { value, delta } = await runEphemeralHostedSession({
        genesisBytes: decode(decoded.genesis), signer, publicOps: facts.publicOps,
        encryptedEnvelopes: [], publicCasNodes: facts.casNodes, evidence: facts.evidence,
        wasmModule: quickJsWasm, observationProofModules, maxSnapshotBytes: 0,
      }, async session => ({ writer: session.isWriter(publicKey), app: session.topic('app') }));
      expect(delta.newPublicOps).toHaveLength(0);
      return value;
    } finally { destroySigningPrivateKey(signer.privateKey); }
  };
  try {
    const before = await inspect();
    expect(before.writer).toBe(false);
    const beforeFacts = await target.exportFacts({ includePrivateCas: false });
    const legacy = { ...decoded.certificate, proof: { ...decoded.certificate.proof, profile: 'risc0-device-registry/v1' } };
    await expect(target.observations.receive({ certificate: legacy as unknown as ObservationCertificate, casNodes: [] })).rejects.toThrow();

    // Rehash the corrupted full-width receipt into an otherwise well-formed CAS
    // packet. Rejection must reach proof verification, not a stale content hash.
    await target.cas.putManyVerified(decoded.proofCas.map(node));
    const receiptBytes = await readBlobDag(target.cas, parseCasRef(decoded.certificate.proof.receiptRef), 'public', { maxBytes: 1024 * 1024 });
    const journal = await readBlobDag(target.cas, parseCasRef(decoded.certificate.proof.journalRef), 'public', { maxBytes: 32768 });
    if (receiptBytes === null || journal === null) throw new Error('proof fixture closure missing');
    const receipt = receiptBytes.slice();
    receipt[Math.floor(receipt.length / 2)]! ^= 1;
    const badRefs = await putDeviceRegistryProjectionProof(target.cas, { receipt, journal });
    const forged = { ...decoded.certificate, proof: { ...decoded.certificate.proof, ...badRefs } };
    const forgedRef = await putObservationCertificate(target.cas, forged);
    const forgedCas = await target.cas.collectSubgraph([parseCasRef(forgedRef)], { allowedPartition: 'public' });
    await expect(target.observations.receive({ certificate: forged, casNodes: forgedCas })).rejects.toThrow();
    expect((await target.exportFacts({ includePrivateCas: false })).evidence).toEqual(beforeFacts.evidence);
    const badEvidence = { kind: 'observation', payload: { logId: target.logId, certificate: forgedRef }, data: null };
    const refused = await syncRequest(page.ownerSync, 'control', [encodeRecord(badEvidence)], { casPush: forgedCas });
    expect(refused.status).toBe(200);
    expect(refused.reply!.accepted).toBe(0);
    expect(refused.rejected).toEqual([{ id: await evidenceDigest(badEvidence), code: 'policy' }]);
    expect(await inspect()).toMatchObject({ writer: before.writer, app: before.app, observations: before.observations, root: before.root });

    await target.observations.receive({ certificate: decoded.certificate, casNodes: decoded.proofCas.map(node) });
    expect(target.isWriter(publicKey), 'verified evidence alone does not grant target permissions').toBe(false);
    await target.mergeFacts({ publicOps: decoded.ops.map(decode), encryptedEnvelopes: [], casNodes: [], retentions: [], evidence: [] });
    expect(target.isWriter(publicKey)).toBe(true);
    expect(target.topic('app')).toBe('proof-admitted write');
    expect(await inspectHosted()).toEqual({ writer: true, app: 'proof-admitted write' });
    const facts = await target.exportFacts({ includePrivateCas: false });
    const admitted = await syncRequest(page.ownerSync, 'control', [
      ...facts.evidence.map(value => encodeRecord(value)), decode(decoded.ops[0]!),
    ], { casPush: facts.casNodes });
    expect(admitted.status).toBe(200);
    expect(admitted.rejected).toEqual([]);
    expect(admitted.casRejected.every(value => value.code === 'unreferenced')).toBe(true);
    const written = await syncRequest(page.ownerSync, 'control', decoded.ops.slice(1).map(decode));
    expect(written.status).toBe(200);
    expect(written.rejected).toEqual([]);
    const granted = await inspect();
    expect(granted).toMatchObject({ writer: true, app: 'proof-admitted write', observations: 1, verifierBytes });
    await page.restart();
    expect(await inspect()).toEqual(granted);

    await target.observations.receive({ certificate: decoded.revocation.certificate, casNodes: decoded.revocation.casNodes.map(node) });
    expect(target.isWriter(publicKey)).toBe(false);
    expect(target.topic('app'), 'the dependent write retracts with source authority').toBe(null);
    expect(await inspectHosted()).toEqual({ writer: false, app: null });
    const revokedFacts = await target.exportFacts({ includePrivateCas: false });
    const revoked = await syncRequest(page.ownerSync, 'control', revokedFacts.evidence.map(value => encodeRecord(value)), { casPush: revokedFacts.casNodes });
    expect(revoked.status).toBe(200);
    expect(revoked.rejected).toEqual([]);
    const retired = await inspect();
    expect(retired).toMatchObject({ writer: false, app: null, observations: 2, verifierBytes });
    await page.restart();
    expect(await inspect()).toEqual(retired);
  } finally { await target.close(); }
}, 60_000);
