// A fork keeps one exact private intent through allocation, seeding and publication retries.
// The active source participant seals its copy to this agent (session/log-forks.mjs).
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pageSource, buildAndPublishWorkspacePage, importSharedKitModule, initializeWorkspacePage, INSTANCE_FORMAT } from './page-publish.mjs';
import { bareUrlForPage, isPublicAccess, publicUrlGuidance } from './page-urls.mjs';
import { savePrivateJson } from './workspace.mjs';
import { withSession } from './session.mjs';

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {import('./page-publish.mjs').Attach} Attach */
/** @typedef {import('./page-listening.mjs').ListenPage} ListenPage */
/** @typedef {import('./page-listening.mjs').Listening} Listening */
/** @typedef {import('@tendriller/core/log-forks').FamilyPlace} FamilyPlace */
/** @typedef {{ factId: string, fact: string }} FamilyFact a signed command, hex encoded */
/** `fork-follow.json`. @typedef {{ parent: string, after: FamilyPlace, admitAuthors?: boolean }} FollowState */
/** `fork-seed.json`: the source's sealed copy, kept until the fork is published. @typedef {{ format: string, context: string, skipped?: unknown, sealed: { ct: string, [key: string]: unknown } }} ForkSeed */
/** @typedef {{ imported: number, known: number, refused: number, codes: Record<string, number> }} Tally */
/** @typedef {{ factId: string, ok: boolean, known?: boolean, code?: string }} ImportResult */

const fail = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const digest = (/** @type {Uint8Array} */ bytes) => createHash('sha256').update(bytes).digest('hex');
const optionalJson = (/** @type {string} */ path) => readFile(path, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

/** Copy authored source, never runtime stores, credentials, build output or symlinks. */
export async function copyForkSource(/** @type {Workspace} */ workspace, /** @type {string} */ sourceSlug, /** @type {string} */ targetSlug, /** @type {Record<string, unknown>} */ provenance) {
  if (!SLUG.test(sourceSlug ?? '') || !SLUG.test(targetSlug ?? '') || sourceSlug === targetSlug) throw fail('invalid_fork_source', 'Choose different source and target page slugs.');
  const source = await pageSource(workspace.root, sourceSlug);
  const destination = join(workspace.root, 'pages', targetSlug);
  await mkdir(destination, { recursive: true });
  const writeOnce = async (/** @type {string} */ path, /** @type {Uint8Array} */ bytes) => {
    await mkdir(join(path, '..'), { recursive: true });
    try { await writeFile(path, bytes, { flag: 'wx' }); }
    catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      const existing = await readFile(path);
      if (digest(existing) !== digest(bytes)) throw fail('fork_source_changed', `A fork retry would replace ${relative(workspace.root, path)}. Keep the existing copy and complete publication explicitly.`);
    }
  };
  if (source.kind === 'instance') {
    // A fork follows the same app template, but never takes over the source's
    // agent-session id (which would make session start reuse the wrong page).
    const { session: _session, syncedAt: _syncedAt, createdAt: _createdAt, ...instance } = /** @type {NonNullable<typeof source.instance>} an instance source has one */ (source.instance);
    await writeOnce(join(destination, 'instance.json'), Buffer.from(JSON.stringify(instance, null, 2) + '\n'));
  } else {
    const skip = new Set(['dist', 'node_modules', 'configuration.json', 'fork.json']);
    let bytes = 0;
    const copy = async (/** @type {string} */ directory, prefix = '') => {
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
export async function forkWorkspacePage(/** @type {Workspace} */ workspace, /** @type {string} */ sourceRef, /** @type {string} */ targetSlug, /** @type {{ name?: string, description?: string, mode?: string, starter?: string, announce?: boolean, keepParentWriters?: boolean, publish?: boolean, signal?: AbortSignal, attach?: Attach, agentHandle?: string, genesis?: import('./page-publish.mjs').GenesisOptions, listen?: ((page: ListenPage) => Promise<Listening>) | null, confirm?: ((page: ListenPage, listening: Listening) => Promise<Listening>) | null }} */ {
  name, description, mode = 'closed', starter = 'state', announce = false, keepParentWriters = false, publish = true, signal,
  attach, agentHandle, genesis = {}, listen = null, confirm = null,
} = {}) {
  signal?.throwIfAborted();
  if (!SLUG.test(targetSlug ?? '') || !['closed', 'open'].includes(mode)) throw fail('invalid_fork_request', 'Use page fork SOURCE NEW-SLUG, optionally --clean.');
  if (starter === 'follow') starter = 'state';
  if (!['state', 'clean'].includes(starter)) throw fail('invalid_fork_request', 'Choose --clean or the default copy of current data.');
  if (keepParentWriters && mode !== 'open') throw fail('invalid_fork_request', '--keep-parent-writers needs --follow-parent.');
  if (mode === 'open' && starter === 'clean') throw fail('invalid_fork_request', 'A copy that follows its parent starts from its current data: leave out --clean.');
  const sourcePage = await workspace.page(sourceRef);
  if (sourcePage.slug === targetSlug) throw fail('invalid_fork_target', 'A fork needs a different page slug.');
  const intentPath = join(workspace.paths.secret, 'fork-intents', targetSlug, 'request.json');
  const request = { sourceId: sourcePage.id, sourceApplicationId: sourcePage.application.id, targetSlug, name: name ?? `${sourcePage.name ?? sourcePage.slug} (Fork)`, mode, starter };
  const retained = await optionalJson(intentPath);
  if (retained && JSON.stringify(retained) !== JSON.stringify(request)) throw fail('fork_intent_mismatch', 'This target already has a different fork intent. Retry its original source, name and starting data.');
  if (!retained) {
    let occupied = null;
    try { occupied = await workspace.page(targetSlug); } catch (error) { if (/** @type {import('./workspace.mjs').CodedError} */ (error).code !== 'page_unknown') throw error; }
    if (occupied) throw fail('fork_target_exists', 'The target slug already names a page. Choose a new slug.');
    await savePrivateJson(intentPath, request);
  }
  if (typeof attach !== 'function') throw fail('fork_participant_required', 'Attach the active source page participant to capture its current state.');
  const page = await workspace.createPage(targetSlug, { name: request.name, ...(agentHandle !== undefined ? { agent_handle: agentHandle } : {}) }, { signal });
  const context = await workspace.pageContext(targetSlug, { signal });
  let kept = /** @type {ForkSeed | null} */ (await context.readPrivate('fork-seed.json', true));
  if (!kept) {
    const { agentLogIdentity } = await importSharedKitModule(workspace.root, 'native-page.mjs');
    const identity = await agentLogIdentity(context);
    const requestId = `cli-fork-${digest(Buffer.from(`${sourcePage.id}:${page.id}`)).slice(0, 48)}`;
    const { sealed, skipped, familyPlace } = await withSession(options => attach(sourcePage.slug, options), ({ session: source }) => {
      if (typeof source.extensions?.call !== 'function') throw fail('OWNER_UNREACHABLE', 'This needs the source page owner (tendril agent run).');
      return /** @type {Promise<{ sealed: { ct: Uint8Array, [member: string]: unknown }, skipped: unknown, familyPlace: unknown }>} */ (source.extensions.call('page.branch.prepare', [{ requestId, publicKey: identity.publicKeyHex,
        wrapKey: Buffer.from(identity.wrapPublicKey).toString('hex'), starter, mode }]));
    }, { signal });
    kept = { format: 'tendriller-page-fork-seed/v1', context: `${requestId}/${identity.publicKeyHex}`, skipped,
      sealed: { ...sealed, ct: Buffer.from(sealed.ct).toString('hex') } };
    await context.savePrivate('fork-seed.json', kept);
    // A following copy takes the parent's commands after the place it was copied at
    if (mode === 'open') await context.savePrivate(FOLLOW_FILE, { parent: sourcePage.slug, after: familyPlace ?? {}, admitAuthors: keepParentWriters });
  }
  await copyForkSource(workspace, sourcePage.slug, targetSlug, {
    sourcePageId: sourcePage.id, starter, sourceSlug: sourcePage.slug,
    ...(sourcePage.page_url ? { sourcePageUrl: sourcePage.page_url } : {}),
  });
  // The copy's genesis and first data (its log opens with the sealed seed): the agent opens, and a
  // publication signs, only an initialized page
  let initialized = null;
  // This agent hears the copy before anything of it is published (page-listening.mjs)
  let listening = listen ? await listen({ ...page, slug: targetSlug }) : null;
  if (!await context.readPrivate('initialized.json', true)) initialized = await initializeWorkspacePage(workspace, targetSlug, { context, genesis, signal, resume: true });
  if (listening && confirm) listening = await confirm({ ...page, slug: targetSlug }, listening);
  let publication, announced;
  if (publish) publication = await buildAndPublishWorkspacePage(workspace, targetSlug, { context, attach, signal });
  // Listed on the parent page (its id, name, optional description and origin; never the copy's keyed link)
  const trimmedDesc = typeof description === 'string' && description.trim() ? description.trim().slice(0, 240) : undefined;
  if (announce) announced = await announceOnParent(workspace, sourcePage.id, {
    id: page.id,
    name: request.name,
    ...(trimmedDesc ? { description: trimmedDesc } : {}),
  }, signal);
  const bareUrl = bareUrlForPage(page);
  const effectiveAccess = initialized?.access ?? genesis?.access;
  const publicAccess = isPublicAccess(effectiveAccess);
  return {
    slug: targetSlug, id: page.id, page_url: page.page_url,
    ...(page.open_url ? { open_url: page.open_url } : {}),
    ...(bareUrl ? { bare_url: bareUrl } : {}),
    ...(publicAccess ? { access: effectiveAccess } : {}),
    application: page.application, mode, starter, skipped: kept.skipped ?? [],
    ...(listening ? { listening } : {}), published: Boolean(publication), ...(publication ? { publication } : {}), ...(announced ? { announced } : {}),
    next: publish
      ? publicAccess
        ? `${publicUrlGuidance({ access: effectiveAccess, bareUrl, hasOpenUrl: Boolean(page.open_url) })} Your agent creates its log with the copied data when it first opens it (tendril agent run).${mode === 'open' ? ` Then run tendril page follow ${targetSlug} to take the parent's later changes.` : ''}`
        : `Open the copy at ${page.open_url ? 'open_url (owner-only first-open link; it lands on keyed page_url)' : 'page_url'}. Your agent creates its log with the copied data when it first opens it (tendril agent run).${mode === 'open' ? ` Then run tendril page follow ${targetSlug} to take the parent's later changes.` : ''}`
      : `tendril page publish ${targetSlug}`,
  };
}

/** Announce a copy on its parent page (the agent's `forks/announce` route on that page). */
async function announceOnParent(/** @type {Workspace} */ workspace, /** @type {string} */ parentId, /** @type {{ id: string, name: string, description?: string }} */ fork, /** @type {AbortSignal | undefined} */ signal) {
  const token = (await workspace.credential()).token;
  const service = String(workspace.config?.service || '').replace(/\/+$/u, '');
  if (!token || !service) throw fail('agent_credential_required', 'Announcing a copy needs the workspace agent credential and service URL.');
  const res = await fetch(`${service}/api/agent/pages/${encodeURIComponent(parentId)}/forks/announce`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(fork), signal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw fail(data.error ?? 'fork_announce_failed', data.message ?? `Announcing the copy on its parent failed (${res.status}).`);
  return data;
}

const FOLLOW_FILE = 'fork-follow.json';
const MERGE_FILE = 'fork-merge.json';
const FAMILY_PAGES = 4096;

/** Read one page's family commands after `after`, page by page (`forks.familyFacts`). */
async function* familyPages(/** @type {Attach} */ attach, /** @type {string} */ slug, /** @type {FamilyPlace | undefined} */ after, /** @type {AbortSignal | undefined} */ signal) {
  let place = after ?? {};
  for (let i = 0; i < FAMILY_PAGES; i++) {
    signal?.throwIfAborted();
    /** @type {{ facts: FamilyFact[], next: FamilyPlace }} */
    const page = await withSession(options => attach(slug, options), ({ session }) => {
      if (typeof session.extensions?.call !== 'function') throw fail('OWNER_UNREACHABLE', `This needs ${slug}'s page owner (tendril agent run).`);
      return /** @type {Promise<typeof page>} */ (session.extensions.call('forks.familyFacts', [{ after: place }]));
    }, { signal });
    if (!page.facts.length) return;
    yield { facts: page.facts, next: page.next };
    place = page.next;
  }
}

/** Import encoded family commands into a page (`forks.importFamily`). */
/** @returns {Promise<{ results: ImportResult[] }>} */
function importInto(/** @type {Attach} */ attach, /** @type {string} */ slug, /** @type {string[]} */ facts, /** @type {boolean} */ admitAuthors, /** @type {AbortSignal | undefined} */ signal) {
  return withSession(options => attach(slug, options), ({ session }) => {
    if (typeof session.extensions?.call !== 'function') throw fail('OWNER_UNREACHABLE', `This needs ${slug}'s page owner (tendril agent run).`);
    return /** @type {Promise<{ results: ImportResult[] }>} */ (session.extensions.call('forks.importFamily', [{ facts, admitAuthors }]));
  }, { signal });
}

const tally = (/** @type {Tally} */ summary, /** @type {ImportResult[]} */ results) => {
  for (const r of results) {
    if (r.ok && r.known) summary.known++;
    else if (r.ok) summary.imported++;
    else { summary.refused++; const code = /** @type {string} a refusal names why */ (r.code); summary.codes[code] = (summary.codes[code] ?? 0) + 1; }
  }
};

/**
 * Take the parent's later public commands into a copy made with --follow-parent: each with its
 * author's signature, under the copy's rules (the parent's writers too, with --keep-parent-writers).
 */
export async function followWorkspacePage(/** @type {Workspace} */ workspace, /** @type {string} */ copyRef, /** @type {{ attach?: Attach, dryRun?: boolean, signal?: AbortSignal }} */ { attach, dryRun = false, signal } = {}) {
  if (typeof attach !== 'function') throw fail('fork_participant_required', 'Attach the page participants to follow a parent.');
  const copy = await workspace.page(copyRef);
  const context = await workspace.pageContext(copy.slug, { signal });
  const follow = /** @type {FollowState | null} */ (await context.readPrivate(FOLLOW_FILE, true));
  if (!follow) throw fail('fork_not_following', `${copy.slug} was not copied with --follow-parent.`);
  const summary = { slug: copy.slug, parent: follow.parent, imported: 0, known: 0, refused: 0, codes: /** @type {Tally['codes']} */ ({}), pending: 0 };
  for await (const page of familyPages(attach, follow.parent, follow.after, signal)) {
    if (dryRun) { summary.pending += page.facts.length; continue; }
    const { results } = await importInto(attach, copy.slug, page.facts.map(f => f.fact), follow.admitAuthors === true, signal);
    tally(summary, results);
    follow.after = page.next;
    await context.savePrivate(FOLLOW_FILE, follow);
  }
  return summary;
}

/**
 * Merge a copy's public commands back into its parent (or another page of its family): with their
 * authors' signatures, under the parent's rules, so a change by someone the parent does not let
 * write is refused. `operations` (fact ids) merges only those; otherwise everything new since the
 * last merge, which moves the merge place on.
 */
export async function mergeWorkspacePages(/** @type {Workspace} */ workspace, /** @type {string} */ copyRef, /** @type {string} */ targetRef, /** @type {{ operations?: string, dryRun?: boolean, attach?: Attach, signal?: AbortSignal }} */ { operations, dryRun = false, attach, signal } = {}) {
  if (typeof attach !== 'function') throw fail('fork_participant_required', 'Attach the page participants to merge.');
  const copy = await workspace.page(copyRef), target = await workspace.page(targetRef);
  if (copy.slug === target.slug) throw fail('invalid_merge', 'Merge a copy into another page of its family.');
  const wanted = operations === undefined ? null : new Set(String(operations).split(',').map(id => id.trim()).filter(Boolean));
  if (wanted && ![...wanted].every(id => /^[0-9a-f]{64}$/u.test(id))) throw fail('invalid_merge', '--operations takes fact ids (64 hex digits), separated by commas.');
  const context = await workspace.pageContext(copy.slug, { signal });
  const places = /** @type {Record<string, FamilyPlace>} */ ((await context.readPrivate(MERGE_FILE, true)) ?? {});
  /** @type {Tally & { from: string, into: string, operations: string[], missing?: string[] }} */
  const summary = { from: copy.slug, into: target.slug, imported: 0, known: 0, refused: 0, codes: {}, operations: [] };
  for await (const page of familyPages(attach, copy.slug, wanted ? {} : places[target.slug], signal)) {
    const facts = wanted ? page.facts.filter(f => wanted.has(f.factId)) : page.facts;
    if (dryRun) { summary.operations.push(...facts.map(f => f.factId)); continue; }
    if (facts.length) {
      const { results } = await importInto(attach, target.slug, facts.map(f => f.fact), false, signal);
      tally(summary, results);
      summary.operations.push(...results.map(r => r.factId));
    }
    if (!wanted) { places[target.slug] = page.next; await context.savePrivate(MERGE_FILE, places); }
  }
  if (wanted && !dryRun && summary.operations.length !== wanted.size) summary.missing = [...wanted].filter(id => !summary.operations.includes(id));
  return summary;
}
