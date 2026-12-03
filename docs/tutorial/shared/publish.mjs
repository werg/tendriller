import { readdir, readFile } from 'node:fs/promises';
import { bytesToHex, computeCasHash, decodeSignedOperation, encodeSignedOperation, genesisLogId, hexToBytes, operationIdDigest } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '@tendriller/core/authority';
import { publishPrivateRelease } from '@tendriller/core/private-publication';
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
 * 1. Publishes the generic public shell and preloaded shared dependencies (`publicRoot`) through
 *    `$publications` (when given).
 * 2. Publishes the bespoke app (files, CSS, private params, on-demand `externalBlobs`) as a private
 *    release of the target key group (`default` or a restricted branch group): its files are that
 *    group's private content, its record goes to `chronolog.publications.<group>`, and the host
 *    keeps the opaque ciphertext for the page's readers because public `$publications` retains it
 *    (`@tendriller/core/private-publication`).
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
  derivation,
  runtime = 'external',
} = {}) {
  if (!session) throw Error('publishEncryptedPage requires an open Chronolog session with the target group key.');
  let publicResult = null;
  if (publicRoot) {
    publicResult = await publishPage(context, { root: publicRoot, session });
  }
  const { createCasMirrorClient } = await import('@chronolog/peer-session/mirror');
  const mirror = context.host?.base && context.host?.fetch
    ? createCasMirrorClient(context.host.base, { fetch: context.host.fetch })
    : null;
  const published = await publishPrivateRelease(session, {
    files: [...encryptedFiles, ...externalBlobs],
    entry,
    css,
    params: params ?? {},
    group,
    branch,
    ...(derivation ? { derivation, runtime, signer: context.signer } : {}),
    ...(mirror ? { mirror } : {}),
  });
  const pageUrl = context.page.pageUrl;
  const branchUrl = branch && branch !== 'main' && pageUrl ? `${pageUrl.replace(/\/+$/u, '')}/#~${branch}` : pageUrl;
  return {
    page_url: pageUrl,
    url: branchUrl,
    encrypted: true,
    group,
    branch,
    opId: published.opId,
    revision: published.revision,
    treeRoot: published.treeRoot,
    retainOpId: published.retainOpId,
    ...(publicResult ? { publicVersion: publicResult.version, publicPublicationId: publicResult.publicationId } : {}),
  };
}
