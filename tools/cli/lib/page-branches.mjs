// A fork keeps one exact private intent through allocation, initialization and
// publication retries. The active source participant owns the source snapshot.
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pageSource, buildAndPublishWorkspacePage, INSTANCE_FORMAT } from './templates.mjs';
import { savePrivateJson } from './workspace.mjs';
import { withSession } from './session.mjs';

const fail = (code, message) => Object.assign(Error(message), { code });
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const HEX = /^[0-9a-f]{64}$/u;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const optionalJson = path => readFile(path, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

export function selectedOperationIds(value) {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : String(value).split(',').map(id => id.trim()).filter(Boolean);
  if (!values.length || values.length > 1024 || values.some(id => !HEX.test(id))) throw fail('invalid_branch_selection', '--operations needs 1–1024 comma-separated original operation hashes.');
  return [...new Set(values)].sort();
}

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

/** Create, initialize, optionally announce, build and publish a new page fork. */
export async function forkWorkspacePage(workspace, sourceRef, targetSlug, {
  name, mode = 'closed', starter = mode === 'open' ? 'follow' : 'state', announce = false, keepParentWriters = false, publish = true, signal,
  attach,
} = {}) {
  signal?.throwIfAborted();
  const { decodePageFork, encodePageFork, forkPage, initializePageFork, initializePageForkPublications, initializePageForkSource } = await import('@tendriller/core/branches');
  if (!SLUG.test(targetSlug ?? '') || !['closed', 'open'].includes(mode)) throw fail('invalid_fork_request', 'Use page fork SOURCE NEW-SLUG, optionally --follow-parent or --clean.');
  if (starter === 'clean' && mode !== 'closed') throw fail('invalid_fork_request', '--clean starts a closed copy; it cannot follow the parent.');
  if (keepParentWriters && mode !== 'open') throw fail('invalid_fork_request', '--keep-parent-writers requires --follow-parent.');
  const sourcePage = await workspace.page(sourceRef);
  if (sourcePage.slug === targetSlug) throw fail('invalid_fork_target', 'A fork needs a different page slug.');
  const intentPath = join(workspace.paths.secret, 'fork-intents', targetSlug, 'request.json');
  const request = { sourceId: sourcePage.id, sourceApplicationId: sourcePage.application.id, targetSlug, name: name ?? `${sourcePage.name ?? sourcePage.slug} (Fork)`, mode, starter, announce, keepParentWriters };
  const retained = await optionalJson(intentPath);
  if (retained && JSON.stringify(retained) !== JSON.stringify(request)) throw fail('fork_intent_mismatch', 'This target already has a different fork intent. Retry its original source, name, mode and announcement choice.');
  if (!retained) {
    let occupied = null;
    try { occupied = await workspace.page(targetSlug); } catch (error) { if (error.code !== 'page_unknown') throw error; }
    if (occupied) throw fail('fork_target_exists', 'The target slug already names a page. Choose a new slug.');
    await savePrivateJson(intentPath, request);
  }
  if (typeof attach !== 'function') throw fail('fork_participant_required', 'Attach the active source page participant to capture its current state.');
  return withSession(options => attach(sourcePage.slug, options), async ({ session: source }) => {
    const page = await workspace.createPage(targetSlug, { name: request.name }, { signal });
    const context = await workspace.pageContext(targetSlug, { signal });
    const { createApplicationSession } = await import('@chronolog/peer-session');
    let saved = await context.readPrivate('fork-package.json', true);
    if (!saved) {
      const metadata = await context.host.peers.application({ signal });
      if (metadata.genesis !== null) throw fail('PAGE_FORK_TARGET_OCCUPIED', 'The target page already has application data.');
      // This workspace is the transport: it retains the package before initializing the target.
      const prepared = await forkPage(source, {
        publicKey: context.signer.publicKey, wrapKey: context.wrapKey.publicKey,
        ...(context.pqWrapKey?.publicKey ? { pqWrapKey: context.pqWrapKey.publicKey } : {}),
        hostKey: metadata.hostAttestationKey, accounts: metadata.admissionAccounts, subject: 'agent',
        paranoidRequired: metadata.paranoidRequired === true,
      }, { mode, starter, label: request.name, keepParentWriters, copyPrivatePublications: false, signal });
      saved = { record: Buffer.from(encodePageFork(prepared)).toString('hex') };
      await context.savePrivate('fork-package.json', saved);
    }
    if (!/^(?:[0-9a-f]{2})+$/u.test(saved.record ?? '')) throw fail('fork_package_invalid', 'The retained private fork package is damaged. Restore it; do not regenerate a replacement branch.');
    const prepared = decodePageFork(Uint8Array.from(Buffer.from(saved.record, 'hex')));
    const completed = await context.readPrivate('fork-initialized.json', true);
    if (completed && completed.logId !== prepared.logId) throw fail('fork_intent_mismatch', 'The initialized target differs from the retained branch.');
    if (!completed) {
      const device = await context.openDevice({ create: true });
      let child;
      try {
        child = await createApplicationSession({ device, applicationId: page.application.id,
          genesis: prepared.genesisBytes, casNodes: prepared.casNodes,
          ...(prepared.epoch0Key ? { epochKeys: new Map([[0, prepared.epoch0Key]]) } : {}) });
        await child.initializeBranchKeys(prepared.groupEpochKeys, { operationId: `fork-key-${prepared.originHash}` });
        await initializePageForkSource(child, prepared);
        await initializePageForkPublications(child, prepared);
        const facts = await child.exportFacts();
        await initializePageFork({ store: device.store, peers: context.host.peers, applicationId: page.application.id,
          prepared, publicOps: facts.publicOps, casNodes: facts.casNodes, signal });
      } finally { if (child) await child.close(); else await device.close(); }
      await context.savePrivate('fork-initialized.json', { logId: prepared.logId });
    }
    await copyForkSource(workspace, sourcePage.slug, targetSlug, {
      parentLogId: prepared.parentLogId, rootLogId: prepared.rootLogId, logId: prepared.logId,
      originHash: prepared.originHash, mode, sourceSlug: sourcePage.slug,
      ...(sourcePage.page_url ? { sourcePageUrl: sourcePage.page_url } : {}),
    });
    // Publishing this marker only after the device closes allows the resident
    // agent to open the completed child without racing its initialization.
    await context.savePrivate('initialized.json', { applicationId: page.application.id, publicKey: context.signer.publicKey, creator: 'agent' });
    let notice = { status: 'not-requested' };
    if (announce) {
      try {
        const registered = await source.registerBranch({ genesisBytes: prepared.genesisBytes, label: request.name }, { operationId: `page-fork-${prepared.logId}` });
        const outcome = await registered.materialized({ signal });
        notice = outcome.outcome === 'accepted' ? { status: 'announced', opId: registered.id }
          : { status: 'rejected', code: outcome.rejectionCode, next: `Enable branching on ${sourcePage.slug} and retry this same fork request.` };
      } catch (error) { notice = { status: 'failed', code: error.code ?? error.message, next: `The child is initialized. Enable branching on ${sourcePage.slug} and retry this same fork request.` }; }
    }
    let publication;
    if (publish) {
      publication = await buildAndPublishWorkspacePage(workspace, targetSlug, { context, attach, signal });
    }
    return {
      slug: targetSlug, id: page.id, page_url: page.page_url, ...(page.open_url ? { open_url: page.open_url } : {}),
      application: page.application, logId: prepared.logId, parentLogId: prepared.parentLogId,
      rootLogId: prepared.rootLogId, originHash: prepared.originHash, mode, starter,
      notice, published: Boolean(publication), ...(publication ? { publication } : {}),
      next: publish ? 'Open the fork. Your agent serves its local copy and admits your browser with the fork’s own keys.'
        : `tendril page publish ${targetSlug}`,
    };
  }, { signal });
}

/** A bounded snapshot merge. Future source operations need another explicit merge. A dry run writes nothing. */
export async function mergeWorkspacePages(workspace, sourceRef, targetRef, { operations, dryRun = false, operationId, attach, signal } = {}) {
  const [{ decodeRecord, encodeRecord }, { mergePages, previewPageMerge }] = await Promise.all([
    import('@chronolog/peer-session'), import('@tendriller/core/branches'),
  ]);
  const sourcePage = await workspace.page(sourceRef), targetPage = await workspace.page(targetRef);
  if (sourcePage.id === targetPage.id) throw fail('branch_same_page', 'Choose different source and destination pages.');
  const opIds = selectedOperationIds(operations);
  if (!dryRun && (typeof operationId !== 'string' || !operationId.length)) throw fail('merge_operation_required', 'Use --operation with a stable merge identity, or --dry-run to review source operations.');
  const request = { sourceId: sourcePage.id, targetId: targetPage.id, operationId, opIds: opIds ?? null };
  // A real merge retains its exact selection before touching the target, so a retry after a
  // lost reply merges the same operations. A dry run retains nothing.
  const path = dryRun ? null : join(workspace.paths.secret, 'merge-intents', `${digest(Buffer.from(`${targetPage.id}:${operationId}`))}.json`);
  const retained = path ? await optionalJson(path) : null;
  if (retained && (retained.format !== 'tendriller-private-merge/v1' || JSON.stringify(retained.request) !== JSON.stringify(request))) {
    throw fail('merge_intent_mismatch', 'This merge identity already names another source or selection. Retry its original request or choose a new --operation.');
  }
  let selection;
  if (retained) {
    if (!/^(?:[0-9a-f]{2})+$/u.test(retained.record ?? '')) throw fail('merge_intent_invalid', 'The retained private merge package is damaged. Restore it before retrying.');
    selection = decodeRecord(Uint8Array.from(Buffer.from(retained.record, 'hex')));
  } else {
    selection = await withSession(options => attach(sourcePage.slug, options), ({ session: source }) => previewPageMerge(source, { opIds }), { signal });
    if (path) await savePrivateJson(path, { format: 'tendriller-private-merge/v1', request, record: Buffer.from(encodeRecord(selection)).toString('hex') });
  }
  return withSession(options => attach(targetPage.slug, options), async ({ session: target }) => {
    const merged = await mergePages(null, target, { selection, dryRun, ...(opIds ? { opIds } : {}), ...(operationId ? { operationId } : {}), signal });
    if (!merged.operations.length) return { ...merged, next: 'No accepted source application operations are available for this selection.' };
    if (dryRun) return { ...merged, next: 'This simulates one atomic history inclusion against the destination’s current policy and reducers. Approval grants and later state changes can change its outcome.' };
    return { source: merged.source, destination: { logId: merged.destination.logId }, selected: merged.operations, atomic: true, result: merged.result };
  }, { signal });
}
