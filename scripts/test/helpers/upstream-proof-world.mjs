import assert from 'node:assert/strict';
import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { authorityRecord } from '../../../contract/authority.mjs';
import { preparePublication } from '../../../session/publication.mjs';

export async function upstreamProofWorld(t, { privateLog = false } = {}) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({ creator: { publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey,
    reader: true, writer: true, administrator: true, publisher: true }, privateLog });
  const session = await createApplicationSession({ device, genesis: created.genesisBytes, casNodes: created.casNodes, ...(privateLog ? { epochKeys: new Map([[0, created.epoch0Key]]) } : {}) });
  t.after(() => session.close());
  const publish = async text => {
    const bytes = new TextEncoder().encode(text), prepared = await preparePublication([{ path: 'index.html', type: 'text/html', bytes }]);
    const op = await session.submit({ visibility: 'public', updates: [{ topic: '$publications', input: {
      action: 'publish', branch: 'main', entry: 'index.html', files: prepared.files, treeRoot: prepared.treeRoot,
    } }] });
    assert.equal((await op.materialized()).outcome, 'accepted');
    const facts = await session.exportFacts({ includePrivateCas: false });
    const branch = session.topic('$publications').branches.main, current = branch.current;
    return { bytes, descriptor: { format: 'tendriller-upstream-release/v1', logId: session.logId, branch: 'main',
      revision: branch.revision, servedVersion: branch.revision, treeRoot: current.treeRoot, entry: current.entry,
      files: current.files, commitSha: null, derivation: null,
      witness: { format: 'tendriller-publication-witness/v1', genesis: authorityRecord(created.genesisBytes),
        operations: facts.publicOps.map(authorityRecord), casNodes: facts.casNodes.map(n => ({ hash: n.hash, bytes: authorityRecord(n.bytes) })), observationRefs: [] },
    } };
  };
  const release = await publish('<!doctype html><title>Verified source</title>');
  return { ...release, session, publish, spec: { url: 'https://source.example/', logId: session.logId, branch: 'main' } };
}
