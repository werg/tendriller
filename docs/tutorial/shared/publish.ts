import { readdir, readFile } from 'node:fs/promises';
import type { Tracer } from '@tendriller/core/contract';
import { preparePublication, publishPageRelease, uploadReleaseAssets } from '@tendriller/core/publication';
import { refuseLinkKey } from './helpers/public-links.ts';

export type Release = Parameters<typeof publishPageRelease>[0];
export type PublishingSession = NonNullable<Release['session']>;
/** What publishing reads of a page context (`local.ts` `pageContext`). */
export interface PublishContext {
  readonly page: { readonly pageUrl?: string | null };
  readonly host: { request: Release['request'] };
}
export interface PrivateFile {
  readonly path: string;
  readonly bytes: Uint8Array | ArrayBuffer;
  readonly type?: string;
}

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = <T>(name: string, run: () => T): T => {
  const scope = globalThis as Record<symbol, Tracer | undefined>;
  const tracer = scope[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

export interface PublishPageOptions {
  root: URL;
  session?: PublishingSession;
  branch?: string;
}

/**
 * Publish the built files under `root` as the page's release on `branch` (default `main`): the
 * host stores the files it does not hold yet, then the release is a `release` fact on the page's
 * log (through `session`, the page's log session: needs `bind`), which the host serves once it
 * settles. Before the page has a log, the host serves it as the page's bootstrap release (a
 * browser-first page's first deploy) until the log names one.
 */
export async function publishPage(context: PublishContext, { root, session, branch }: PublishPageOptions) {
  const { publish } = await prepareEntries(context, await readRoot(root));
  return publish(session, branch);
}

async function readRoot(root: URL): Promise<{ path: string; bytes: Uint8Array }[]> {
  const entries: { path: string; bytes: Uint8Array }[] = [];
  async function visit(base: URL, prefix = ''): Promise<void> {
    for (const item of await readdir(base, { withFileTypes: true })) {
      const path = prefix + item.name;
      if (item.isSymbolicLink()) throw Error('Authored output may not contain symbolic links');
      if (item.isDirectory()) await visit(new URL(item.name + '/', base), path + '/');
      else if (item.isFile()) entries.push({ path, bytes: new Uint8Array(await readFile(new URL(item.name, base))) });
    }
  }
  await traceSpan('publish:read-files', () => visit(root));
  return entries;
}

// A standard build already holds these exact files in memory. Prepare
// locally while setup runs, retaining all network effects for publication.
export async function preparePagePublisher(context: PublishContext, files: Iterable<readonly [path: string, bytes: Uint8Array]>) {
  return (await prepareEntries(context, Array.from(files, ([path, bytes]) => ({ path, bytes })))).publish;
}

async function prepareEntries(context: PublishContext, entries: Parameters<typeof preparePublication>[0]) {
  refuseLinkKey(entries, context.page.pageUrl);
  const { files, assets, treeRoot } = await traceSpan('publish:prepare', () => preparePublication(entries));
  return {
    treeRoot,
    /** Store the files on the host ahead of `publish`, which then only states the release. */
    upload: () => uploadReleaseAssets((path, init) => context.host.request(path, init), files, assets),
    publish: (session?: PublishingSession, branch?: string, stored?: number, unlessCurrent = false) =>
      publishPrepared(context, { session, branch, files, assets, treeRoot, stored, unlessCurrent }),
  };
}

async function publishPrepared(
  context: PublishContext,
  { session, branch, files, assets, treeRoot, stored, unlessCurrent }: { session?: PublishingSession; branch?: string; stored?: number; unlessCurrent?: boolean } & Pick<Release, 'files' | 'assets' | 'treeRoot'>,
) {
  const { uploaded, version = null, unchanged = false } = await publishPageRelease({
    request: (path, init) => context.host.request(path, init), session, files, assets, treeRoot, ...(branch ? { branch } : {}), ...(stored === undefined ? {} : { uploaded: stored }), ...(unlessCurrent ? { unlessCurrent } : {}),
  });
  const pageUrl = context.page.pageUrl;
  const branchUrl = branch && pageUrl ? `${pageUrl.replace(/\/+$/u, '')}/~${branch}/` : pageUrl;
  return {
    page_url: pageUrl,
    ...(branch ? { branch, url: branchUrl } : {}),
    treeRoot,
    ...(unchanged ? { unchanged } : {}),
    ...(version !== null ? { version, bootstrap: true } : {}),
    uploaded,
    served: true,
    next: 'Open this ready page. The owner signs in and the page syncs through its log.',
  };
}

/** The files of a release the host already has: which release, and how many were new to it. */
export interface StoredFiles { readonly treeRoot: string; readonly uploaded: number }

/** Store a release's files on the host ahead of the publication that names them (`publishEncryptedPage`'s `stored`). */
export async function storePageFiles(context: PublishContext, files: Iterable<readonly [path: string, bytes: Uint8Array]>): Promise<StoredFiles> {
  const { treeRoot, upload } = await prepareEntries(context, Array.from(files, ([path, bytes]) => ({ path, bytes })));
  return { treeRoot, uploaded: await upload() };
}

export interface PublishEncryptedPageOptions {
  session?: PublishingSession & { readonly extensions?: { call?(name: string, args: unknown[]): Promise<unknown> } };
  publicRoot?: URL;
  encryptedFiles?: readonly PrivateFile[];
  externalBlobs?: readonly PrivateFile[];
  entry?: string;
  css?: readonly string[];
  params?: Readonly<Record<string, unknown>>;
  group?: string;
  branch?: string;
  /** The shell's files, where `storePageFiles` stored them. */
  stored?: StoredFiles | null;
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
 *    An update of the app usually leaves the shell as it was: then its release stands, and nothing
 *    more is written to the log (`publicUnchanged`).
 */
export async function publishEncryptedPage(
  context: PublishContext,
  {
    session,
    publicRoot,
    encryptedFiles = [],
    externalBlobs = [],
    entry = 'app.mjs',
    css = [],
    params,
    group = 'default',
    branch = 'main',
    stored: storedBefore = null,
  }: PublishEncryptedPageOptions = {},
) {
  if (!session?.extensions?.call) throw Error('publishEncryptedPage requires the page’s session (start tendril agent run).');
  const files = [...encryptedFiles, ...externalBlobs].map(file => ({
    path: file.path, bytes: file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes), ...(file.type ? { type: file.type } : {}),
  }));
  // The shell's files go to the host meanwhile: nothing names them before the shell's release does
  const shell = publicRoot ? await prepareEntries(context, await readRoot(publicRoot)) : null;
  const stored = shell && storedBefore?.treeRoot === shell.treeRoot ? Promise.resolve(storedBefore.uploaded) : shell?.upload();
  stored?.catch(() => {}); // reported below, once the private release is in
  // The private release first: a member's page switches to the new shell only once the private
  // release it opens is on the device (the loader's followPrivateRelease), so the release must be in
  // the log before the shell's update reaches the page
  const published = (await session.extensions.call('privatePub.publish', [{ files, entry, css, params: params ?? {}, group, branch }])) as {
    group: string;
    revision: unknown;
    treeRoot: string;
    unchanged?: boolean;
  };
  const publicResult = shell ? await shell.publish(session, undefined, await stored, true) : null;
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
    ...(publicResult ? { publicTreeRoot: publicResult.treeRoot, ...(publicResult.unchanged ? { publicUnchanged: true } : {}) } : {}),
  };
}
