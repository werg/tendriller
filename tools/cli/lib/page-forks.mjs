// A fork keeps one exact private intent through allocation, seeding and publication retries.
// The active source participant seals its copy to this agent (session/log-forks.mjs).
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pageSource, buildAndPublishWorkspacePage, importSharedKitModule, INSTANCE_FORMAT } from './templates.mjs';
import { savePrivateJson } from './workspace.mjs';
import { withSession } from './session.mjs';

const fail = (code, message) => Object.assign(Error(message), { code });
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const optionalJson = path => readFile(path, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

/** Copy authored source, never runtime stores, credentials, build output or symlinks. */
export async function copyForkSource(workspace, sourceSlug, targetSlug, provenance) {
  if (!SLUG.test(sourceSlug ?? '') || !SLUG.test(targetSlug ?? '') || sourceSlug === targetSlug) throw fail('invalid_fork_source', 'Choose different source and target page slugs.');
  const source = await pageSource(workspace.root, sourceSlug);
  const destination = join(workspace.root, 'pages', targetSlug);
  await mkdir(destination, { recursive: true });
  const writeOnce = async (path, bytes) => {
    await mkdir(join(path, '..'), { recursive: true });
    try { await writeFile(path, bytes, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await readFile(path);
      if (digest(existing) !== digest(bytes)) throw fail('fork_source_changed', `A fork retry would replace ${relative(workspace.root, path)}. Keep the existing copy and complete publication explicitly.`);
    }
  };
  if (source.kind === 'instance') {
    // A fork follows the same app template, but never takes over the source's
    // agent-session id (which would make session start reuse the wrong page).
    const { session: _session, syncedAt: _syncedAt, createdAt: _createdAt, ...instance } = source.instance;
    await writeOnce(join(destination, 'instance.json'), Buffer.from(JSON.stringify(instance, null, 2) + '\n'));
  } else {
    const skip = new Set(['dist', 'node_modules', 'configuration.json', 'fork.json']);
    let bytes = 0;
    const copy = async (directory, prefix = '') => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || skip.has(entry.name)) continue;
        const from = join(directory, entry.name), path = join(prefix, entry.name);
        if (entry.isSymbolicLink() || (await lstat(from)).isSymbolicLink()) throw fail('fork_source_symlink', `Fork source contains a symbolic link at ${path}.`);
        if (entry.isDirectory()) await copy(from, path);
        else if (entry.isFile()) {
          const content = await readFile(from); bytes += content.length;
          if (bytes > 64 * 1024 * 1024) throw fail('fork_source_too_large', 'Authored fork source exceeds 64 MiB; remove generated files before retrying.');
          await writeOnce(join(destination, path), content);
        }
      }
    };
    await copy(source.directory);
  }
  await writeOnce(join(destination, 'fork.json'), Buffer.from(JSON.stringify({ format: 'tendriller-page-fork/v1', ...provenance }, null, 2) + '\n'));
  return { kind: source.kind === 'instance' ? INSTANCE_FORMAT : 'source', directory: destination };
}

/**
 * Create an independent copy of a page (session/log-forks.mjs): the source page seals what it
 * can read to this agent, the copy keeps it in its private directory, and the agent seeds the
 * copy's new log from it when it first opens the page. Build and publish the copy.
 */
export async function forkWorkspacePage(workspace, sourceRef, targetSlug, {
  name, mode = 'closed', starter = 'state', announce = false, keepParentWriters = false, publish = true, signal,
  attach,
} = {}) {
  signal?.throwIfAborted();
  if (!SLUG.test(targetSlug ?? '') || !['closed', 'open'].includes(mode)) throw fail('invalid_fork_request', 'Use page fork SOURCE NEW-SLUG, optionally --clean.');
  if (mode === 'open' || starter === 'follow' || keepParentWriters) throw fail('fork_follow_unported', 'A copy that follows its parent is not available on the page log yet. Make an independent copy (optionally --clean).');
  if (announce) throw fail('fork_announce_unported', 'Announcing a copy on its parent is not available on the page log yet.');
  if (!['state', 'clean'].includes(starter)) throw fail('invalid_fork_request', 'Choose --clean or the default copy of current data.');
  const sourcePage = await workspace.page(sourceRef);
  if (sourcePage.slug === targetSlug) throw fail('invalid_fork_target', 'A fork needs a different page slug.');
  const intentPath = join(workspace.paths.secret, 'fork-intents', targetSlug, 'request.json');
  const request = { sourceId: sourcePage.id, sourceApplicationId: sourcePage.application.id, targetSlug, name: name ?? `${sourcePage.name ?? sourcePage.slug} (Fork)`, mode, starter };
  const retained = await optionalJson(intentPath);
  if (retained && JSON.stringify(retained) !== JSON.stringify(request)) throw fail('fork_intent_mismatch', 'This target already has a different fork intent. Retry its original source, name and starting data.');
  if (!retained) {
    let occupied = null;
    try { occupied = await workspace.page(targetSlug); } catch (error) { if (error.code !== 'page_unknown') throw error; }
    if (occupied) throw fail('fork_target_exists', 'The target slug already names a page. Choose a new slug.');
    await savePrivateJson(intentPath, request);
  }
  if (typeof attach !== 'function') throw fail('fork_participant_required', 'Attach the active source page participant to capture its current state.');
  const page = await workspace.createPage(targetSlug, { name: request.name }, { signal });
  const context = await workspace.pageContext(targetSlug, { signal });
  let kept = await context.readPrivate('fork-seed.json', true);
  if (!kept) {
    const { agentLogIdentity } = await importSharedKitModule(workspace.root, 'native-page.mjs');
    const identity = await agentLogIdentity(context);
    const requestId = `cli-fork-${digest(Buffer.from(`${sourcePage.id}:${page.id}`)).slice(0, 48)}`;
    const { sealed, skipped } = await withSession(options => attach(sourcePage.slug, options), ({ session: source }) => {
      if (typeof source.extensions?.call !== 'function') throw fail('OWNER_UNREACHABLE', 'This needs the source page owner (tendril agent run).');
      return source.extensions.call('page.branch.prepare', [{ requestId, publicKey: identity.publicKeyHex,
        wrapKey: Buffer.from(identity.wrapPublicKey).toString('hex'), starter, mode: 'closed' }]);
    }, { signal });
    kept = { format: 'tendriller-page-fork-seed/v1', context: `${requestId}/${identity.publicKeyHex}`, skipped,
      sealed: { ...sealed, ct: Buffer.from(sealed.ct).toString('hex') } };
    await context.savePrivate('fork-seed.json', kept);
  }
  await copyForkSource(workspace, sourcePage.slug, targetSlug, {
    sourcePageId: sourcePage.id, starter, sourceSlug: sourcePage.slug,
    ...(sourcePage.page_url ? { sourcePageUrl: sourcePage.page_url } : {}),
  });
  let publication;
  if (publish) publication = await buildAndPublishWorkspacePage(workspace, targetSlug, { context, attach, signal });
  return {
    slug: targetSlug, id: page.id, page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}),
    application: page.application, mode, starter, skipped: kept.skipped ?? [],
    published: Boolean(publication), ...(publication ? { publication } : {}),
    next: publish ? 'Open the copy. Your agent creates its log with the copied data when it first opens it (tendril agent run).'
      : `tendril page publish ${targetSlug}`,
  };
}

/** Merging pages is not on the page log yet (docs/design/CUTOVER.md). */
export async function mergeWorkspacePages() {
  throw fail('fork_merge_unported', 'Merging pages is not available on the page log yet.');
}
