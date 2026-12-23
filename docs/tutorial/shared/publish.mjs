import { readdir, readFile } from 'node:fs/promises';
import { preparePublication, publishPageRelease } from '@tendriller/core/publication';
import { refuseLinkKey } from './helpers/public-links.mjs';

/** @typedef {Parameters<typeof publishPageRelease>[0]} Release */
/** @typedef {NonNullable<Release['session']>} PublishingSession */
/** What publishing reads of a page context (`local.mjs` `pageContext`). @typedef {{ readonly page: { readonly pageUrl?: string | null }, readonly host: { request: Release['request'] } }} PublishContext */
/** @typedef {{ readonly path: string, readonly bytes: Uint8Array | ArrayBuffer, readonly type?: string }} PrivateFile */

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
/**
 * @template T
 * @param {string} name
 * @param {() => T} run
 * @returns {T}
 */
const traceSpan = (name, run) => {
  const scope = /** @type {Record<symbol, { span<R>(name: string, run: () => R): R } | undefined>} */ (/** @type {unknown} */ (globalThis));
  const tracer = scope[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

/**
 * Publish the built files under `root` as the page's release on `branch` (default `main`): the
 * host stores the files it does not hold yet, then the release is a `release` fact on the page's
 * log (through `session`, the page's log session: needs `bind`), which the host serves once it
 * settles. Before the page has a log, the host serves it as the page's bootstrap release (a
 * browser-first page's first deploy) until the log names one.
 * @param {PublishContext} context
 * @param {{ root?: URL, session?: PublishingSession, derivation?: unknown, branch?: string }} [options] `root` is required.
 */
export async function publishPage(context, { root, session, derivation, branch } = {}) {
  if (derivation) {
    throw Object.assign(Error('Release provenance (a derivation claim) is not on the page log yet; publish without it.'), { code: 'publish_provenance_unported' });
  }
  /** @type {{ path: string, bytes: Uint8Array }[]} */ const entries = [];
  async function visit(/** @type {URL} */ base, prefix = '') {
    for (const item of await readdir(base, { withFileTypes: true })) {
      const path = prefix + item.name;
      if (item.isSymbolicLink()) throw Error('Authored output may not contain symbolic links');
      if (item.isDirectory()) await visit(new URL(item.name + '/', base), path + '/');
      else if (item.isFile()) entries.push({ path, bytes: new Uint8Array(await readFile(new URL(item.name, base))) });
    }
  }
  await traceSpan('publish:read-files', () => visit(/** @type {URL} */ (root)));
  const publish = await prepareEntries(context, entries);
  return publish(session, branch);
}

// A standard build already holds these exact files in memory. Prepare
// locally while setup runs, retaining all network effects for publication.
/**
 * @param {PublishContext} context
 * @param {Iterable<readonly [path: string, bytes: Uint8Array]>} files
 */
export function preparePagePublisher(context, files) {
  return prepareEntries(context, Array.from(files, ([path, bytes]) => ({ path, bytes })));
}

/**
 * @param {PublishContext} context
 * @param {Parameters<typeof preparePublication>[0]} entries
 */
async function prepareEntries(context, entries) {
  refuseLinkKey(entries, context.page.pageUrl);
  const { files, assets, treeRoot } = await traceSpan('publish:prepare', () => preparePublication(entries));
  return (/** @type {PublishingSession | undefined} */ session = undefined, /** @type {string | undefined} */ branch = undefined) => publishPrepared(context, { session, branch, files, assets, treeRoot });
}

/**
 * @param {PublishContext} context
 * @param {{ session?: PublishingSession, branch?: string } & Pick<Release, 'files' | 'assets' | 'treeRoot'>} release
 */
async function publishPrepared(context, { session, branch, files, assets, treeRoot }) {
  const { uploaded, version = null } = await publishPageRelease({
    request: (path, init) => context.host.request(path, init), session, files, assets, treeRoot, ...(branch ? { branch } : {}),
  });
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
 * 1. Publishes the bespoke app (files, CSS, private params, on-demand `externalBlobs`) as a private
 *    release of the target key group (`default` or a declared group): the page's owner (the agent
 *    program or the page Worker, `privatePub.publish`) seals each file as the group's private
 *    content and writes the release to the group's encrypted releases topic
 *    (`@tendriller/core/private-publication`).
 * 2. Then publishes the generic public shell and preloaded shared dependencies (`publicRoot`) as
 *    the page's public release (when given). In this order an open page learns of the private
 *    release before the shell update, and holds the switch until the release is on its device.
 * @param {PublishContext} context
 * @param {{
 *   session?: PublishingSession & { readonly extensions?: { call?(name: string, args: unknown[]): Promise<unknown> } },
 *   publicRoot?: URL, encryptedFiles?: readonly PrivateFile[], externalBlobs?: readonly PrivateFile[], entry?: string,
 *   css?: readonly string[], params?: Readonly<Record<string, unknown>>, group?: string, branch?: string, derivation?: unknown,
 * }} [options] `session` is required.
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
} = {}) {
  if (!session?.extensions?.call) throw Error('publishEncryptedPage requires the page’s session (start tendril agent run).');
  if (derivation) {
    throw Object.assign(Error('Release provenance (a derivation claim) is not on the page log yet; publish without it.'), { code: 'publish_provenance_unported' });
  }
  const files = [...encryptedFiles, ...externalBlobs].map(file => ({
    path: file.path, bytes: file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes), ...(file.type ? { type: file.type } : {}),
  }));
  // The private release first: a member's page switches to the new shell only once the private
  // release it opens is on the device (the loader's followPrivateRelease), so the release must be in
  // the log before the shell's update reaches the page
  const published = /** @type {{ group: string, revision: unknown, treeRoot: string, unchanged?: boolean }} */ (
    await session.extensions.call('privatePub.publish', [{ files, entry, css, params: params ?? {}, group, branch }]));
  let publicResult = null;
  if (publicRoot) publicResult = await publishPage(context, { root: publicRoot, session });
  const pageUrl = context.page.pageUrl;
  const branchUrl = branch && branch !== 'main' && pageUrl ? `${pageUrl.replace(/\/+$/u, '')}/#~${branch}` : pageUrl;
  return {
    page_url: pageUrl,
    url: branchUrl,
    encrypted: true,
    group: published.group,
    branch,
    revision: published.revision,
    treeRoot: published.treeRoot,
    ...(published.unchanged ? { unchanged: true } : {}),
    ...(publicResult ? { publicTreeRoot: publicResult.treeRoot } : {}),
  };
}
