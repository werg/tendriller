// Exercise the installed public package and the production host's trusted
// static verifier map in an engine-style workerd bundle.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createWorkerdWasmPlugin } from '@chronolog/peer-session/workerd-plugin';
import { packedEngineModules } from '../packed-engine-modules.mjs';

const root = resolve(import.meta.dirname, '../..');
const ENTRY = `
import { observationProofModules } from './server/src/observation-proof.ts';
import { replayBlindHostControl } from './server/src/control-replay.ts';
import { CONTROL_CAS_LIMITS } from './server/src/authority.ts';
import {
  ContentAddressedStore, MemoryBytesStore, casRef, parseCasRef,
  createDeviceRegistryProofVerifier, putDeviceRegistryProjectionProof,
  putObservationCertificate, verifyPublicObservation, decodeSignedOperation, verifySignedOperation,
  DEVICE_REGISTRY_VERIFIER_CAS_REF,
} from '@chronolog/peer-session/kernel';

const require = (condition, message) => { if (!condition) throw new Error(message); };
const bytes = value => Uint8Array.from(atob(value), character => character.charCodeAt(0));
const rejects = (run, code) => {
  try { run(); } catch (error) {
    require(String(error).includes(code), 'Wrong proof rejection: ' + String(error));
    return;
  }
  throw new Error('Accepted invalid proof: ' + code);
};
export default {
  async fetch(request) {
    const input = await request.json();
    const originalCompile = WebAssembly.compile;
    let compilationAttempted = false;
    WebAssembly.compile = () => { compilationAttempted = true; throw new Error('Runtime proof compilation forbidden'); };
    try {
      const verifier = await createDeviceRegistryProofVerifier(undefined, { precompiledModules: observationProofModules });
      const results = [];
      for (const fixture of input.fixtures) {
        const proof = { receipt: bytes(fixture.receipt), journal: bytes(fixture.journal) }, expected = fixture.expected;
        const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        require(casRef(await cas.put(bytes(input.verifier), [], 'public')) === DEVICE_REGISTRY_VERIFIER_CAS_REF, 'Wrong raw verifier');
        const refs = await putDeviceRegistryProjectionProof(cas, proof);
        const certificate = {
          format: 'chronolog-observation/v1', source: expected.source,
          projection: { kind: 'device-authorized', target: expected.target, publicKey: expected.publicKey, wrapKey: expected.wrapKey },
          coverage: expected.coverage, result: { present: true, value: expected.valid },
          proof: { profile: 'risc0-device-registry/v2', ...refs, verifierRef: DEVICE_REGISTRY_VERIFIER_CAS_REF },
        };
        const ref = await putObservationCertificate(cas, certificate);
        const options = { ref, cas, fuelBudget: 2_000_000, maxMemoryBytes: 16 * 1024 * 1024,
          sandboxOptions: { observationProofModules } };
        const verified = await verifyPublicObservation(options);
        require(expected.valid === true && verified.status === 'observation-verified'
          && verified.certificate.result.present === true && verified.certificate.result.value === true, 'Positive observation required');
        require(verified.disclosure.permitted && verified.disclosure.disclosure === 'predicate', 'Missing predicate disclosure');
        const publicNodes = await cas.collectSubgraph([parseCasRef(ref)], { allowedPartition: 'public' });
        require(publicNodes.every(node => node.bytes.byteLength <= CONTROL_CAS_LIMITS.nodeBytes), 'Proof node exceeds host CAS admission bound');
        require(publicNodes.length <= CONTROL_CAS_LIMITS.nodes && publicNodes.reduce((total, node) => total + node.bytes.byteLength, 0) <= CONTROL_CAS_LIMITS.totalBytes,
          'Proof closure exceeds the fresh host CAS budget');
        const cold = new ContentAddressedStore({ store: new MemoryBytesStore() });
        await cold.putManyVerified(publicNodes);
        require(JSON.stringify(await verifyPublicObservation({ ...options, cas: cold })) === JSON.stringify(verified), 'Cold proof mismatch');
        if (fixture.target) {
          const publicCas = [...fixture.target.casNodes.map(node => ({ hash: node.hash, bytes: Uint8Array.from(node.bytes) })),
            ...publicNodes];
          const publicOps = await Promise.all(fixture.target.ops.map(raw => verifySignedOperation(decodeSignedOperation(Uint8Array.from(raw)))));
          const state = await replayBlindHostControl({ genesisBytes: Uint8Array.from(fixture.target.genesis), publicCas, publicOps,
            checkpoints: [{ kind: 'observation', payload: { logId: expected.target, certificate: ref }, data: null }] });
          require(state.control.roster.readers.includes(expected.publicKey), 'Production host did not admit the proved device');
        }
        rejects(() => verifier.verify({ ...proof, receipt: bytes(fixture.unresolved) }, expected), 'DEVICE_PROOF_INVALID');
        const altered = proof.receipt.slice(); altered[32] ^= 1;
        rejects(() => verifier.verify({ ...proof, receipt: altered }, expected), 'DEVICE_PROOF_INVALID');
        const target = expected.target.slice(0, -1) + (expected.target.endsWith('0') ? '1' : '0');
        rejects(() => verifier.verify(proof, { ...expected, target }), 'DEVICE_PROOF_QUERY_MISMATCH');
        results.push({ fixture: fixture.name, publicObservation: true, coldPublicCas: true, hostCasBounds: true,
          rejectsUnresolvedReceipt: true, rejectsTampering: true, rejectsWrongTarget: true,
          ...(fixture.target ? { productionControlReplay: true } : {}) });
      }
      require(!compilationAttempted, 'Static verifier attempted runtime compilation');
      return Response.json({ compilationAttempted, results });
    } catch (error) {
      return Response.json({ error: String(error?.stack ?? error), compilationAttempted }, { status: 500 });
    } finally { WebAssembly.compile = originalCompile; }
  },
};
`;

test('real private-proof observations verify in workerd through the production static module map', { timeout: 120_000 }, async t => {
  const fixtures = await Promise.all(['projection', 'admission'].map(async name => {
    const directory = join(root, 'test/artifacts/device-proof', name);
    const [receipt, journal, unresolved, expected] = await Promise.all(['receipt.bin', 'journal.json', 'unresolved-receipt.bin', 'expected.json']
      .map(file => readFile(join(directory, file))));
    assert.ok(receipt.length > 32 && receipt.length <= 1024 * 1024, `${name}: final succinct receipt required`);
    assert.equal(receipt.readUInt32LE(0), 1);
    assert.deepEqual(JSON.parse(journal), JSON.parse(expected));
    assert.equal(JSON.parse(expected).valid, true, `${name}: positive authorization fixture required`);
    return { name, receipt: receipt.toString('base64'), journal: journal.toString('base64'),
      unresolved: unresolved.toString('base64'), expected: JSON.parse(expected),
      ...(name === 'admission' ? { target: JSON.parse(await readFile(join(directory, 'target.json'), 'utf8')) } : {}) };
  }));
  const verifier = await readFile(new URL(import.meta.resolve('@chronolog/peer-session/device-registry-verifier.wasm')));
  const directory = await mkdtemp(join(tmpdir(), 'workerd-proof-'));
  let host;
  t.after(async () => { await host?.dispose(); await rm(directory, { recursive: true, force: true }); });
  const entry = join(root, `.workerd-proof-entry-${process.pid}.mjs`), out = join(directory, 'out');
  await writeFile(entry, ENTRY);
  const wasm = new Set();
  try {
    await build({
      entryPoints: [entry], outfile: join(out, 'worker.mjs'), bundle: true, platform: 'browser',
      conditions: ['workerd', 'worker', 'browser', 'import', 'default'], format: 'esm', target: 'es2022',
      external: ['cloudflare:workers'], logLevel: 'error',
      plugins: [createWorkerdWasmPlugin({ outDir: out, rootDir: root, onAsset: name => wasm.add(name) })],
    });
  } finally { await rm(entry, { force: true }); }
  assert.ok([...wasm].some(name => name.startsWith('device-registry-verifier-metered.')), 'Static verifier must ship beside the Worker');
  await writeFile(join(out, 'wasm-assets.json'), JSON.stringify([...wasm].sort()));
  host = new Miniflare({ ...convertV4MiniflareOptions({ workers: [{ name: 'workerd-proof', ...await packedEngineModules(out),
    compatibilityDate: '2026-11-01', compatibilityFlags: ['nodejs_compat'] }] }),
  resourceTmpPath: join(directory, 'tmp'), enableDevRegistry: false, logRequests: false });
  const response = await host.dispatchFetch('http://workerd-proof/', { method: 'POST',
    body: JSON.stringify({ verifier: verifier.toString('base64'), fixtures }) });
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(result.compilationAttempted, false);
  assert.deepEqual(result.results, ['projection', 'admission'].map(fixture => ({ fixture, publicObservation: true, coldPublicCas: true, hostCasBounds: true,
    rejectsUnresolvedReceipt: true, rejectsTampering: true, rejectsWrongTarget: true,
    ...(fixture === 'admission' ? { productionControlReplay: true } : {}) })));
});
