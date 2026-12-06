/** Publication authority is an independently replayed source statement, never HTTP metadata. */
import { authorityRecordBytes } from '../contract/authority.mjs';
import { publicationFileHash } from './publication.mjs';

export const UPSTREAM_WITNESS_LIMITS = Object.freeze({ records: 4096, nodes: 8192, bytes: 16 * 1024 * 1024 });
const receipts = new WeakMap();
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const stable = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const freeze = value => { if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); } return value; };

export async function replayUpstreamRelease(upstream, descriptor) {
  if (!/^[0-9a-f]{64}$/u.test(upstream.logId ?? '')) throw fail('UPSTREAM_SOURCE_PIN_REQUIRED');
  if (descriptor.logId !== upstream.logId) throw fail('UPSTREAM_LOG_ID_MISMATCH');
  const witness = descriptor.witness;
  if (witness?.format !== 'tendriller-publication-witness/v1' || !Array.isArray(witness.operations) || !Array.isArray(witness.casNodes) || !Array.isArray(witness.observationRefs)) throw fail('UPSTREAM_HISTORY_REQUIRED');
  if (witness.operations.length > UPSTREAM_WITNESS_LIMITS.records || witness.casNodes.length > UPSTREAM_WITNESS_LIMITS.nodes || witness.observationRefs.length > 128) throw fail('UPSTREAM_WITNESS_LIMIT');
  let total = 0;
  const decode = record => {
    const bytes = authorityRecordBytes(record, UPSTREAM_WITNESS_LIMITS.bytes);
    total += bytes.byteLength;
    if (total > UPSTREAM_WITNESS_LIMITS.bytes) throw fail('UPSTREAM_WITNESS_LIMIT');
    return bytes;
  };
  const core = await import('@chronolog/peer-session/kernel');
  const { bytesToHex } = await import('@chronolog/peer-session');
  const genesisBytes = decode(witness.genesis), genesis = core.decodeLogGenesis(genesisBytes);
  if (bytesToHex(core.genesisLogId(genesisBytes)) !== upstream.logId) throw fail('UPSTREAM_LOG_ID_MISMATCH');
  if (genesis.privateLog) throw fail('UPSTREAM_PUBLIC_REPLAY_REQUIRED');
  const cas = new core.ContentAddressedStore({ store: new core.MemoryBytesStore() });
  await core.seedStandardModules(cas);
  const operations = witness.operations.map(record => core.decodeSignedOperation(decode(record)));
  await cas.putManyVerified(witness.casNodes.map(node => ({ hash: node.hash, bytes: decode(node.bytes), partition: 'public' })));
  const packets = [], topics = {};
  try {
    for (const topic of ['$publications', '$reducers', '$builders']) {
      const certificate = await core.createSequenceObservation({ genesis, operations, cas,
        observationRefs: witness.observationRefs, projection: { kind: 'json-path', topic, path: [] },
        partition: 'log', fuelBudget: 500_000_000, maxMemoryBytes: 256 * 1024 * 1024 });
      topics[topic] = certificate.result.present ? certificate.result.value : null;
      const ref = await core.putObservationCertificate(cas, certificate);
      packets.push({ certificate, casNodes: await cas.collectSubgraph([core.parseCasRef(ref)], {
        allowedPartition: 'public', maxNodes: UPSTREAM_WITNESS_LIMITS.nodes, maxBytes: UPSTREAM_WITNESS_LIMITS.bytes,
      }) });
    }
  } catch (error) {
    throw fail('UPSTREAM_REPLAY_FAILED', `Source publication history could not be independently replayed: ${error?.message ?? error}`);
  }
  const publications = topics.$publications;
  const branch = publications?.branches?.[upstream.branch];
  const current = branch?.current;
  if (!current || !Array.isArray(current.files) || !current.files.length) throw fail('UPSTREAM_RELEASE_MISSING');
  // HTTP routing hints may locate bytes, but every release field is checked against source replay.
  const expected = { branch: upstream.branch, revision: branch.revision, treeRoot: current.treeRoot ?? null,
    entry: current.entry, files: current.files, commitSha: current.commitSha ?? null, derivation: current.derivation ?? null };
  for (const [key, value] of Object.entries(expected)) {
    if (stable(descriptor[key] ?? null) !== stable(value ?? null)) throw fail('UPSTREAM_RELEASE_MISMATCH', `Unverified publication field: ${key}`);
  }
  return { topics, branch, current, packets };
}

/** A local verifier receipt binds every returned field; it is not a transferable trust flag. */
export function bindUpstreamDescriptor(remote, binding) {
  const descriptor = freeze(remote);
  receipts.set(descriptor, { ...binding, fingerprint: stable(descriptor) });
  return descriptor;
}

/** Reconcile source evidence with everything already known by this target before publication. */
export async function assertUpstreamApplicable(session, upstream, descriptor) {
  const receipt = receipts.get(descriptor);
  if (!receipt || receipt.fingerprint !== stable(descriptor) || receipt.source !== upstream.logId || receipt.url !== upstream.url) throw fail('UPSTREAM_VERIFICATION_REQUIRED');
  if (descriptor.kind === 'home-bundle') return;
  if (!session?.observations?.connect || !session.observations.receive || !session.observations.reconcile || !session.observations.get) throw fail('UPSTREAM_OBSERVATION_SESSION_REQUIRED');
  for (const packet of receipt.packets) {
    const projection = packet.certificate.projection;
    const name = `upstream_${(await publicationFileHash(new TextEncoder().encode(stable([upstream.logId, projection])))).slice(0, 40)}`;
    const relationships = await session.topic('$observations');
    const existing = relationships?.[name] ? await session.observations.get(name) : null;
    if (!existing) {
      const configured = await session.observations.connect({ name, source: upstream.logId, projection });
      if ((await configured.materialized()).outcome !== 'accepted') throw fail('UPSTREAM_RELATIONSHIP_REJECTED');
    } else if (existing.source !== upstream.logId || stable(existing.projection) !== stable(projection) || !existing.enabled) {
      throw fail('UPSTREAM_RELATIONSHIP_MISMATCH');
    }
    await session.observations.receive(packet);
    await session.observations.reconcile();
    const current = await session.observations.get(name);
    if (current?.status !== 'verified' || current.permitted !== true || stable(current.result) !== stable(packet.certificate.result)) throw fail('UPSTREAM_KNOWLEDGE_CHANGED', 'Known source evidence changed the publication; inspect the upstream again.');
  }
}
