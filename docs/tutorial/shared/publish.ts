import { readdir, readFile } from 'node:fs/promises';
import { preparePublication, publishPageRelease } from '@tendriller/core/publication';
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

interface Tracer {
  span<R>(name: string, run: () => R): R;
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
  const publish = await prepareEntries(context, entries);
  return publish(session, branch);
}

// A standard build already holds these exact files in memory. Prepare
// locally while setup runs, retaining all network effects for publication.
export function preparePagePublisher(context: PublishContext, files: Iterable<readonly [path: string, bytes: Uint8Array]>) {
  return prepareEntries(context, Array.from(files, ([path, bytes]) => ({ path, bytes })));
}

async function prepareEntries(context: PublishContext, entries: Parameters<typeof preparePublication>[0]) {
  refuseLinkKey(entries, context.page.pageUrl);
  const { files, assets, treeRoot } = await traceSpan('publish:prepare', () => preparePublication(entries));
  return (session?: PublishingSession, branch?: string) => publishPrepared(context, { session, branch, files, assets, treeRoot });
}

async function publishPrepared(
  context: PublishContext,
  { session, branch, files, assets, treeRoot }: { session?: PublishingSession; branch?: string } & Pick<Release, 'files' | 'assets' | 'treeRoot'>,
) {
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
  }: PublishEncryptedPageOptions = {},
) {
  if (!session?.extensions?.call) throw Error('publishEncryptedPage requires the page’s session (start tendril agent run).');
  const files = [...encryptedFiles, ...externalBlobs].map(file => ({
    path: file.path, bytes: file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes), ...(file.type ? { type: file.type } : {}),
  }));
  // The private release first: a member's page switches to the new shell only once the private
  // release it opens is on the device (the loader's followPrivateRelease), so the release must be in
  // the log before the shell's update reaches the page
  const published = (await session.extensions.call('privatePub.publish', [{ files, entry, css, params: params ?? {}, group, branch }])) as {
    group: string;
    revision: unknown;
    treeRoot: string;
    unchanged?: boolean;
  };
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
