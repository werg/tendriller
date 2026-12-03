// Every byte is synthetic test material; the proof binds the existing target genesis.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  ContentAddressedStore, MemoryBytesStore, parseCasRef,
  createDeviceRegistryProofVerifier, putDeviceRegistryProjectionProof,
  createDeviceRegistryGenesis, createReplayCheckpoint, createObservationCertificate,
  putObservationCertificate, verifyPublicObservation, observationVerificationBudget,
  decodeLogGenesis, encodeLogGenesis, genesisLogId, decodeSignedOperation, verifySignedOperation,
  DEVICE_REGISTRY_VERIFIER_CAS_REF,
} from '@chronolog/peer-session/kernel';

if (process.argv.length !== 3) throw new Error('Usage: node scripts/make-sharing-proof-fixture.mjs /path/to/chronolog/proofs/device-registry/fixtures/admission');
const base = resolve(process.argv[2]);
const read = name => readFile(resolve(base, name));
const json = async name => JSON.parse((await read(name)).toString());
const hex = bytes => Buffer.from(bytes).toString('hex');
const base64 = bytes => Buffer.from(bytes).toString('base64');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const target = await json('target.json'), witness = await json('witness.json');
const journal = await read('journal.json'), receipt = await read('receipt.bin');
const statement = JSON.parse(journal.toString());
assert.equal(statement.format, 'chronolog-device-registry-projection/v2');
assert.equal(statement.valid, true);
assert.deepEqual(statement, await json('expected.json'));
assert.equal(hex(genesisLogId(Uint8Array.from(target.genesis))), statement.target);
const targetGenesis = decodeLogGenesis(Uint8Array.from(target.genesis));
for (const name of ['target', 'publicKey', 'wrapKey']) assert.equal(witness[name], statement[name]);
assert.ok(receipt.length > 0 && receipt.length <= 1024 * 1024, 'qualified receipt size');

const verifierBytes = await readFile(new URL(import.meta.resolve('@chronolog/peer-session/device-registry-verifier.wasm')));
// A stale, unqualified package or a receipt for another target must stop generation.
const verifier = await createDeviceRegistryProofVerifier(verifierBytes);
assert.deepEqual(verifier.verify({ receipt, journal }, statement), statement);
const provenance = JSON.parse(await readFile(new URL('provenance.json', import.meta.resolve('@chronolog/peer-session/kernel')), 'utf8'));
assert.equal(provenance.dirty, false);

const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
assert.equal('cas:sha256-' + await cas.put(verifierBytes, [], 'public'), DEVICE_REGISTRY_VERIFIER_CAS_REF);
const refs = await putDeviceRegistryProjectionProof(cas, { receipt, journal });
const projection = { kind: 'device-authorized', target: statement.target, publicKey: statement.publicKey, wrapKey: statement.wrapKey };
const certificate = {
  format: 'chronolog-observation/v1', source: statement.source, projection,
  coverage: statement.coverage, result: { present: true, value: true },
  proof: { profile: 'risc0-device-registry/v2', ...refs, verifierRef: DEVICE_REGISTRY_VERIFIER_CAS_REF },
};
const proofRef = await putObservationCertificate(cas, certificate);
await verifyPublicObservation({ ref: proofRef, cas, fuelBudget: observationVerificationBudget(targetGenesis.limits.maxFuel), maxMemoryBytes: targetGenesis.limits.maxMemoryBytes });
const collect = ref => cas.collectSubgraph([parseCasRef(ref)], { allowedPartition: 'public', maxNodes: 100_000, maxBytes: 64 * 1024 * 1024 });
const encodeNode = node => ({ hash: node.hash, bytes: base64(node.bytes), partition: node.partition });
const proofCas = (await collect(proofRef)).map(encodeNode);

// Independently signed later history revokes the very same proved device. Keep it
// separate so the positive host path receives only the private-witness proof.
const sourceGenesisBytes = Uint8Array.from(witness.genesis);
const sourceGenesis = decodeLogGenesis(sourceGenesisBytes);
assert.equal(hex(genesisLogId(sourceGenesisBytes)), statement.source);
const fixed = await createDeviceRegistryGenesis({ cas, administrator: sourceGenesis.initialTopics.$admission.administrator, salt: sourceGenesis.salt });
assert.deepEqual(encodeLogGenesis(fixed), sourceGenesisBytes);
const signed = witness.operations.map(op => ({ coreBytes: Uint8Array.from(op.core), signature: Uint8Array.from(op.signature) }));
signed.push(decodeSignedOperation(Uint8Array.from(target.revocation)));
const inputs = await Promise.all(signed.map(verifySignedOperation));
const signedById = new Map(inputs.map((op, index) => [hex(op.opId), signed[index]]));
const checkpoint = await createReplayCheckpoint({ genesis: sourceGenesisBytes, cas, inputs, signedOperation: async id => signedById.get(id) ?? null });
const revocation = await createObservationCertificate(checkpoint.derivation, projection, { cas });
assert.equal(revocation.source, statement.source);
assert.deepEqual(revocation.result, { present: true, value: false });
assert.ok(statement.coverage.every(id => revocation.coverage.includes(id)));
assert.ok(revocation.coverage.length > statement.coverage.length);
const revocationRef = await putObservationCertificate(cas, revocation);
await verifyPublicObservation({ ref: revocationRef, cas, fuelBudget: observationVerificationBudget(sourceGenesis.limits.maxFuel), maxMemoryBytes: 64 * 1024 * 1024 });

const payload = {
  genesis: base64(Uint8Array.from(target.genesis)),
  ops: target.ops.map(op => base64(Uint8Array.from(op))),
  casNodes: target.casNodes.map(node => encodeNode({ ...node, bytes: Uint8Array.from(node.bytes) })),
  certificate, proofCas,
  revocation: { certificate: revocation, casNodes: (await collect(revocationRef)).map(encodeNode) },
};
const fixture = {
  format: 'chronolog-proof-test-fixture/v2', encoding: 'gzip-base64',
  source: provenance.source, sourceTree: provenance.sourceTree,
  receiptSha256: sha256(receipt), journalSha256: sha256(journal),
  data: gzipSync(JSON.stringify(payload)).toString('base64'),
};
const out = resolve(import.meta.dirname, '../server/test/fixtures/device-proof.json');
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(fixture) + '\n');
console.log(JSON.stringify({ file: out, source: fixture.source, receiptBytes: receipt.length, fixtureBytes: Buffer.byteLength(JSON.stringify(fixture)) }));
