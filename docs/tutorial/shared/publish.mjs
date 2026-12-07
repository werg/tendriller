import { readdir, readFile } from 'node:fs/promises';
import { publishPrivateRelease } from '@tendriller/core/private-publication';
import { preparePublication } from '@tendriller/core/publication';

/** Raw bytes per asset upload request (base64 in JSON stays under the host's 8 MiB). */
const UPLOAD_BYTES = 5 * 1024 * 1024;

/** Store the release's files the host does not hold yet (`log/assets`). */
export async function uploadReleaseAssets(host, files, assets) {
  const types = new Map(files.map(f => [f.hash, f.type]));
  const { missing } = await host.request('/log/assets', { method: 'POST', body: { have: assets.map(a => a.hash) } });
  const wanted = new Set(missing);
  let batch = [], bytes = 0, uploaded = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await host.request('/log/assets', { method: 'POST', body: { assets: batch } });
    uploaded += batch.length;
    batch = []; bytes = 0;
  };
  for (const asset of assets) {
    if (!wanted.has(asset.hash)) continue;
    const size = Math.floor(asset.bytes.length * 3 / 4);
    if (bytes + size > UPLOAD_BYTES) await flush();
    batch.push({ hash: asset.hash, bytes: asset.bytes, type: types.get(asset.hash) ?? 'application/octet-stream' });
    bytes += size;
  }
  await flush();
  return uploaded;
}

/**
 * Publish the built files under `root` as the page's release on `branch` (default `main`): the
 * host stores the files it does not hold yet, then the release is a `release` fact on the page's
 * log (through `session`, the page's log session: needs `bind`), which the host serves once it
 * settles. Before the page has a log, the host serves it as the page's bootstrap release (a
 * browser-first page's first deploy) until the log names one.
 */
export async function publishPage(context, { root, session, derivation, branch } = {}) {
  if (derivation) {
    throw Object.assign(Error('Release provenance (a derivation claim) is not on the page log yet; publish without it.'), { code: 'publish_provenance_unported' });
  }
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
  const { files, assets, treeRoot } = await preparePublication(entries);
  const entry = 'index.html';
  const uploaded = await uploadReleaseAssets(context.host, files, assets);
  const page = await context.host.request('/log/page');
  let version = null;
  if (page.logId === null) {
    ({ version } = await context.host.request('/log/bootstrap-release', {
      method: 'POST', body: { ...(branch ? { branch } : {}), entry, files, treeRoot },
    }));
  } else {
    if (!session?.publishRelease) {
      throw Object.assign(Error('This page has a log: publish through its session (start tendril agent run, or publish from the attached CLI).'), { code: 'OWNER_UNREACHABLE' });
    }
    await session.publishRelease({
      branch: branch ?? 'main', treeRoot, entry,
      files: Object.fromEntries(files.map(f => [f.path, { hash: f.hash, size: f.size, type: f.type }])),
    });
  }
  const pageUrl = context.page.pageUrl;
  const branchUrl = branch && pageUrl ? `${pageUrl.replace(/\/+$/u, '')}/~${branch}/` : pageUrl;
  return {
    page_url: pageUrl,
    ...(branch ? { branch, url: branchUrl } : {}),
    treeRoot,
    ...(version !== null ? { version, bootstrap: true } : {}),
    uploaded,
    served: true,
    next: 'Open this ready page. The owner signs in and the page syncs through its log.',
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
    ...(publicResult ? { publicTreeRoot: publicResult.treeRoot } : {}),
  };
}
