import { readdir, readFile } from 'node:fs/promises';
import { bytesToHex, computeCasHash, decodeSignedOperation, encodeSignedOperation, genesisLogId, hexToBytes, operationIdDigest, privatePublicationsTopic } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '@tendriller/core/authority';
import { prepareEncryptedRelease } from '@tendriller/core/private-publication';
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
export async function publishPage(context, { root, session, derivation, branch, runtime = 'external' } = {}) {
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
  const graph = computeCasHash(new TextEncoder().encode(JSON.stringify({ treeRoot, derivation: derivation ?? null, branch: branch ?? null })), []);
  const previous = session
    ? ((await session.query('$publications', branch ? { branch } : {}))?.value ?? null)
    : await context.host.peers.publication(undefined, branch ? { branch } : {}).catch(() => null);
  const prevRev = previous?.revision ?? 0;
  const branchTag = branch ? `-b-${branch}` : '';
  const name = `publication-v3-${graph}${branchTag}-r${prevRev}.json`;
  const input = {
    action: 'publish',
    ...(branch ? { branch } : {}),
    entry: 'index.html',
    files,
    ...(provenance ?? { treeRoot }),
    ...(previous && prevRev > 0 ? { expectedRevision: prevRev } : {}),
  };
  let opHex = await context.readPrivate(name, true);
  if (!opHex) {
    if (session) {
      for (const bytes of blobs) await session.content.put(bytes, { visibility: 'public' });
      if (session.cas?.put) await session.cas.put(tree.bytes, tree.links, 'public');
      else if (typeof session.extensions?.call === 'function') await session.extensions.call('cas.put', [tree.bytes, tree.links, 'public']);
      const op = await session.submit({ operationId: `publish-${graph}${branchTag}-r${prevRev}`, visibility: 'public', awaitMaterialized: true, updates: [{ topic: '$publications', input }] });
      const rawOp = typeof session.extensions?.call === 'function'
        ? await session.extensions.call('publication.publicOp', [op.id])
        : (await (typeof session.exportFactsById === 'function' ? session.exportFactsById('public', [op.id]) : session.exportFacts())).publicOps.find(raw => bytesToHex(operationIdDigest(decodeSignedOperation(raw).coreBytes)) === op.id);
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
        operationId: `publish-${graph}${branchTag}-r${prevRev}`,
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
  const pageUrl = context.page.pageUrl;
  const branchUrl = branch && pageUrl ? `${pageUrl.replace(/\/+$/u, '')}/~${branch}/` : pageUrl;
  return {
    page_url: pageUrl,
    ...(branch ? { branch, url: branchUrl } : {}),
    publicationId: receipt.opId,
    revision: receipt.revision,
    version: receipt.version,
    treeRoot,
    ...(derivation ? { derivation } : {}),
    // Under a finalizing history schedule (signed-frontier, quorums) the host serves a release once
    // history closes over it; until then the page keeps serving the previous one (or waits).
    served: receipt.served !== false,
    ...(receipt.served === false ? {
      waiting: 'history_admission',
      next: `Not served yet: this page serves a release once its history frontier closes over it. When this agent signs the frontier, keep tendril agent run running (it closes history over each release); otherwise the frontier signer runs tendril --page <slug> admission close --through ${Date.now()} and admission submit <checkpoint>.`,
    } : { next: 'Open this ready signed page. The owner signs in and syncs directly with peers over Chronolog.' }),
  };
}

/**
 * Two-layer private publication:
 * 1. Publishes the generic public shell & preloaded shared dependencies (`publicRoot`) via `$publications` (when provided).
 * 2. Encrypts the bespoke app files, CSS, private params, and external encrypted content blobs under
 *    the target Chronolog key group (`default` or a restricted branch group), uploads opaque ciphertext
 *    blobs to `/_tendril/blobs/<cipherHash>` (and mirrors them in `session.content` for P2P recovery),
 *    and submits the signed encrypted release manifest to `chronolog.publications.<group>`.
 */
export async function publishEncryptedPage(context, {
  session,
  publicRoot,
  encryptedFiles = [],
  externalBlobs = [],
  entry = 'app.mjs',
  css = [],
  params,
  group = 'default',
  branch = 'main',
  commitSha,
  message,
  derivation,
  runtime = 'external',
} = {}) {
  if (!session) throw Error('publishEncryptedPage requires an open Chronolog session with the target group key.');
  let publicResult = null;
  if (publicRoot) {
    publicResult = await publishPage(context, { root: publicRoot, session, derivation, runtime });
  }
  let prepared;
  if (typeof session.currentEpoch === 'function' && typeof session.epochKey === 'function') {
    let epoch = await Promise.resolve(session.currentEpoch(group));
    if (epoch < 0 && group === 'default' && typeof session.rotateEpoch === 'function') {
      await session.rotateEpoch();
      epoch = await Promise.resolve(session.currentEpoch(group));
    }
    const epochKey = epoch >= 0 ? await Promise.resolve(session.epochKey(epoch, group)) : null;
    if (!(epochKey instanceof Uint8Array)) {
      throw Object.assign(Error(`Missing epoch key for group ${group} epoch ${epoch}.`), { code: 'private_pub_key_missing' });
    }
    const logId = session.logId || session.applicationId || context.page.applicationId;
    prepared = await prepareEncryptedRelease({
      files: encryptedFiles,
      externalBlobs,
      entry,
      css,
      params,
      logId,
      group,
      epoch,
      epochKey,
      commitSha,
      message,
    });
  } else if (typeof session.extensions?.call === 'function') {
    prepared = await session.extensions.call('privatePub.prepare', [{
      files: encryptedFiles,
      externalBlobs,
      entry,
      css,
      params,
      group,
      commitSha,
      message,
    }]);
    for (const u of prepared.uploads ?? []) {
      if (!(u.bytes instanceof Uint8Array)) u.bytes = new Uint8Array(u.bytes);
    }
  } else {
    throw Object.assign(Error(`Cannot seal encrypted release for group ${group}: session exposes neither epochKey() nor privatePub.prepare extension.`), { code: 'private_pub_key_missing' });
  }

  for (const upload of prepared.uploads) {
    if (context.host?.blobs?.put) {
      await context.host.blobs.put(upload.cipherHash, upload.bytes);
    }
    if (session.content?.put) {
      await session.content.put(upload.bytes, { visibility: 'public', mediaType: 'application/octet-stream' }).catch(() => {});
    }
  }

  const pubTopic = privatePublicationsTopic(group);
  const previous = (await session.query(pubTopic, { branch }))?.value ?? null;
  const prevRev = previous?.revision ?? 0;
  const op = await session.submit({
    operationId: `priv-pub-${group.slice(0, 12)}-${branch}-${prepared.plainRootHash.slice(0, 16)}-r${prevRev}`,
    awaitMaterialized: true,
    updates: [{
      topic: pubTopic,
      input: {
        action: 'publish',
        branch,
        release: prepared.release,
        ...(prevRev > 0 ? { expectedRevision: prevRev } : {}),
      },
    }],
  });
  const outcome = await op.materialized();
  if (outcome.outcome !== 'accepted') {
    throw Object.assign(Error(`Encrypted publication rejected (${outcome.rejectionCode ?? outcome.outcome})`), { code: outcome.rejectionCode ?? 'private_publication_rejected' });
  }
  const pageUrl = context.page.pageUrl;
  const branchUrl = branch && branch !== 'main' && pageUrl ? `${pageUrl.replace(/\/+$/u, '')}/#~${branch}` : pageUrl;
  return {
    page_url: pageUrl,
    url: branchUrl,
    encrypted: true,
    group,
    branch,
    opId: op.id,
    revision: prevRev + 1,
    plainRootHash: prepared.plainRootHash,
    bundleCipherHash: prepared.release.bundle.cipherHash,
    ...(publicResult ? { publicVersion: publicResult.version, publicPublicationId: publicResult.publicationId } : {}),
  };
}
