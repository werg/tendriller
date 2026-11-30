import { readdir, readFile } from 'node:fs/promises';
import { bytesToHex, computeCasHash, decodeSignedOperation, encodeSignedOperation, genesisLogId, hexToBytes, operationIdDigest } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '@tendriller/core/authority';
import { preparePublication } from '@tendriller/core/publication';

/**
 * Signed Chronolog code publication.
 * Signs a public-control `$publications` operation (`chronolog/publications`) naming the
 * release's files (`hash`: SHA-256 of the bytes, what the host stores and readers verify) and
 * their `chronolog-tree/v1` `treeRoot` (`@tendriller/core/publication`), and uploads only
 * referenced asset bytes not yet stored on the host. A release built from source passes its
 * `derivation` (`createSourceRepo(session).derivation()`): the op then carries this agent's
 * signed `publication` claim binding derivation -> treeRoot, which anyone may re-derive and
 * challenge. With a live `session` the op, files and tree travel through it, so its peers and
 * the host mirror receive every CAS node the release names.
 */
export async function publishPage(context, { root, session, derivation, runtime = 'external' } = {}) {
  const { publicationProvenance } = await import('@chronolog/peer-session/kernel');
  const entries = [];
  async function visit(base, prefix = '') {
    for (const item of await readdir(base, { withFileTypes: true })) {
      const path = prefix + item.name;
      if (item.isSymbolicLink()) throw Error('Authored output may not contain symbolic links');
      if (item.isDirectory()) await visit(new URL(item.name + '/', base), path + '/');
      else if (item.isFile()) entries.push({ path, bytes: new Uint8Array(await readFile(new URL(item.name, base))) });
    }
  }
  await visit(root);
  const { files, assets, tree, blobs, treeRoot } = await preparePublication(entries);
  const provenance = derivation ? await publicationProvenance({ derivation, treeRoot, runtime }, context.signer) : null;
  const graph = computeCasHash(new TextEncoder().encode(JSON.stringify({ treeRoot, derivation: derivation ?? null })), []);
  const previous = await context.host.peers.publication().catch(() => null);
  const name = `publication-v3-${graph}-r${previous?.revision ?? 0}.json`;
  const input = {
    action: 'publish',
    entry: 'index.html',
    files,
    ...(provenance ?? { treeRoot }),
    ...(previous ? { expectedRevision: previous.revision } : {}),
  };
  let opHex = await context.readPrivate(name, true);
  if (!opHex) {
    if (session) {
      for (const bytes of blobs) await session.content.put(bytes, { visibility: 'public' });
      await session.cas.put(tree.bytes, tree.links, 'public');
      const op = await session.submit({ operationId: `publish-${graph}-r${previous?.revision ?? 0}`, visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input }] });
      const facts = await session.exportFacts();
      const rawOp = facts.publicOps.find(raw => bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes)) === op.id);
      if (!rawOp) throw Error(`Signed publication op ${op.id} was not found in exported publicOps`);
      opHex = authorityRecord(rawOp);
    } else {
      const { signOperationCore } = await import('@chronolog/peer-session/kernel');
      const metadata = await context.host.peers.application();
      const targetLogId = metadata.genesis
        ? bytesToHex(genesisLogId(authorityRecordBytes(metadata.genesis, 1024 * 1024)))
        : metadata.selection.id;
      const signed = await signOperationCore({
        version: 1,
        logId: hexToBytes(targetLogId),
        author: hexToBytes(context.signer.publicKey),
        operationId: `publish-${graph}-r${previous?.revision ?? 0}`,
        authorTimestampMs: BigInt(Date.now()),
        nonce: crypto.getRandomValues(new Uint8Array(16)),
        visibility: 'public',
        updates: [{ topic: '$publications', input }],
      }, context.signer.privateKey);
      opHex = authorityRecord(encodeSignedOperation(signed));
    }
    await context.savePrivate(name, opHex);
  }
  const receipt = await context.host.peers.publish(opHex, assets);
  return {
    page_url: context.page.pageUrl,
    publicationId: receipt.opId,
    version: receipt.version,
    treeRoot,
    ...(derivation ? { derivation } : {}),
    next: 'Open this ready signed page. The owner signs in and syncs directly with peers over Chronolog.',
  };
}
