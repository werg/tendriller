// Canonical Personal & Org Home Tendril CLI commands + Tendril-backed template library adapter.
import { attachPage } from './agent.mjs';
import { createPageFromTemplate, detectRepoRoot } from './templates.mjs';
import {
  describeTemplateSources,
  downloadHttpTemplate,
  listTrackedInstalledTemplates,
  publishTemplateToSourceLibrary,
  readSourceLibraryTemplate,
  resolveGlobalCatalogUrl,
  searchTemplates,
  writeInstalledTemplate,
} from './template-library.mjs';

const failure = (code, message, exit = 64) => Object.assign(new Error(message), { code, exit });

async function withAttached(workspace, slug, fn, signal) {
  const attached = await attachPage(workspace, slug, { signal });
  try { return await fn(attached); }
  finally { await attached.close().catch(() => {}); }
}

/** Resolve Personal & Org Home Tendrils from the host `/api/agent/home` merged with local workspace slugs. */
export async function resolveWorkspaceHomes(workspace, { signal } = {}) {
  const localById = new Map();
  for (const [slug, entry] of Object.entries(workspace.config?.pages ?? {})) {
    if (entry?.id) localById.set(entry.id, slug);
  }
  let remote = { account: null, orgs: [] };
  try {
    const client = await workspace.client();
    const res = await client.home.get({ signal });
    if (res?.home) remote = res.home;
  } catch { /* offline or older host: fall back to workspace pointers */ }

  const decorate = entry => entry ? {
    ...entry,
    url: entry.bare_url ?? entry.url ?? null,
    ...(localById.has(entry.id) ? { slug: localById.get(entry.id) } : {}),
  } : null;

  return {
    account: decorate(remote.account),
    orgs: (remote.orgs ?? []).map(decorate),
  };
}

async function resolveLibrarySlug(workspace, target) {
  if (target?.slug) return target.slug;
  if (target?.id) {
    for (const [slug, entry] of Object.entries(workspace.config?.pages ?? {})) {
      if (entry?.id === target.id) return slug;
    }
    throw failure('home_not_in_workspace', `Home Tendril ${target.id} is not registered in this workspace yet. Run \`tendril page register ${target.id} <slug>\` first.`);
  }
  throw failure('home_not_configured', 'No Home Tendril configured for this source.');
}

function makeSourceLibraryOpener(workspace, signal) {
  return async (target, fn) => {
    const { createSourceRepo } = await import('@tendriller/core/source');
    const slug = await resolveLibrarySlug(workspace, target);
    return withAttached(workspace, slug, ({ session }) => fn(createSourceRepo(session)), signal);
  };
}

function resolveTendrilTargetFromSpecifier(spec, homeInfo) {
  if (spec === 'account') {
    if (!homeInfo.account) throw failure('home_not_configured', 'No Personal Home Tendril is configured yet. Run `tendril home init --handle <name>` first.');
    return { label: 'account', target: homeInfo.account };
  }
  if (spec.startsWith('org:')) {
    const orgQuery = spec.slice(4).toLowerCase();
    const match = (homeInfo.orgs ?? []).find(o => o.scope.toLowerCase() === orgQuery || o.scope.toLowerCase().endsWith(`:${orgQuery}`));
    if (!match) throw failure('org_home_not_configured', `No Org Home Tendril found for "${orgQuery}". Run \`tendril home init --org ${orgQuery} --handle <name>\` first.`);
    return { label: `org:${match.scope}`, target: match };
  }
  if (spec.startsWith('tendril://')) {
    return { label: spec, target: { slug: spec.slice('tendril://'.length).replace(/\/+$/u, '') } };
  }
  return { label: `tendril://${spec}`, target: { slug: spec } };
}

/** Run `tendril template sources|search|install|update|publish`. */
export async function templateLibraryCommand(workspace, action, args, flags, { signal } = {}) {
  const repoRoot = flags.repo ? flags.repo : detectRepoRoot(process.cwd());
  const homeInfo = await resolveWorkspaceHomes(workspace, { signal });
  const openSourceLibrary = makeSourceLibraryOpener(workspace, signal);
  const serviceOrigin = workspace.config?.service ?? null;

  if (action === 'sources') {
    return describeTemplateSources(workspace.root, { repoRoot, serviceOrigin, homeInfo, signal });
  }
  if (action === 'search') {
    const query = args[1] ?? '';
    return searchTemplates({
      workspaceRoot: workspace.root,
      repoRoot,
      from: flags.from || 'all',
      query,
      serviceOrigin,
      openSourceLibrary,
      homeInfo,
      signal,
    });
  }
  if (action === 'install') {
    const name = args[1];
    if (!name) throw failure('template_name_required', 'Use `tendril template install <name> [--from global|account|org:<name>|tendril://<slug>|<url>] [--repo DIR] [--force]`.');
    const from = flags.from || 'global';
    const installOpts = { ...(flags.repo ? { repoRoot: flags.repo } : {}), force: Boolean(flags.force) };
    if (from === 'global' || /^https?:\/\//u.test(from)) {
      const catalogUrl = from === 'global' ? await resolveGlobalCatalogUrl({ serviceOrigin, signal }) : from;
      const dl = await downloadHttpTemplate(catalogUrl, name, { signal });
      return writeInstalledTemplate(workspace.root, name, dl.files, {
        source: from === 'global' ? 'global' : catalogUrl,
        sourceUrl: dl.catalogUrl,
        version: dl.manifest.version,
        archiveSha256: dl.archiveSha256,
      }, installOpts);
    }
    const { label, target } = resolveTendrilTargetFromSpecifier(from, homeInfo);
    const fetched = await openSourceLibrary(target, repo => readSourceLibraryTemplate(repo, name));
    return writeInstalledTemplate(workspace.root, name, fetched.files, {
      source: label,
      ...(target.id ? { pageId: target.id } : {}),
      ...(target.slug ? { pageSlug: target.slug } : {}),
      commitSha: fetched.commitSha,
      version: fetched.manifest.version,
    }, installOpts);
  }
  if (action === 'update') {
    const onlyName = args[1] ?? null;
    const installOpts = { ...(flags.repo ? { repoRoot: flags.repo } : {}), force: Boolean(flags.force) };
    const tracked = await listTrackedInstalledTemplates(workspace.root, { ...(flags.repo ? { repoRoot: flags.repo } : {}) });
    const targets = onlyName ? tracked.filter(item => item.name === onlyName) : tracked;
    if (onlyName && !targets.length) {
      throw failure('template_not_tracked', `Template "${onlyName}" has no .template-source.json provenance lockfile.`);
    }
    const updated = [];
    for (const item of targets) {
      const src = item.lock.source;
      if (src === 'global' || /^https?:\/\//u.test(src)) {
        const catalogUrl = item.lock.sourceUrl || await resolveGlobalCatalogUrl({ serviceOrigin, signal });
        const dl = await downloadHttpTemplate(catalogUrl, item.name, { signal });
        updated.push(await writeInstalledTemplate(workspace.root, item.name, dl.files, {
          source: src,
          sourceUrl: dl.catalogUrl,
          version: dl.manifest.version,
          archiveSha256: dl.archiveSha256,
        }, installOpts));
      } else {
        const { label, target } = resolveTendrilTargetFromSpecifier(src, homeInfo);
        const fetched = await openSourceLibrary(target, repo => readSourceLibraryTemplate(repo, item.name));
        updated.push(await writeInstalledTemplate(workspace.root, item.name, fetched.files, {
          source: label,
          ...(target.id ? { pageId: target.id } : {}),
          ...(target.slug ? { pageSlug: target.slug } : {}),
          commitSha: fetched.commitSha,
          version: fetched.manifest.version,
        }, installOpts));
      }
    }
    return { updated };
  }
  if (action === 'publish') {
    const name = args[1];
    if (!name) throw failure('template_name_required', 'Use `tendril template publish <name> [--to account|org:<name>|tendril://<slug>] [--repo DIR] [--message TEXT]`.');
    const to = flags.to || 'account';
    const { label, target } = resolveTendrilTargetFromSpecifier(to, homeInfo);
    const result = await openSourceLibrary(target, repo =>
      publishTemplateToSourceLibrary(repo, workspace.root, name, {
        ...(repoRoot ? { repoRoot } : {}),
        ...(flags.message ? { message: flags.message } : {}),
      }),
    );
    return { ...result, target: label };
  }
  throw failure('template_action_unknown', 'Use template list | show | new | sources | search | install | update | publish');
}

/** Run `tendril home show|init|set|clear|link`. */
export async function homeCommand(workspace, args, flags, { signal } = {}) {
  const [action, targetArg] = args;
  if (action === 'show' || !action) {
    return { home: await resolveWorkspaceHomes(workspace, { signal }) };
  }
  if (action === 'init') {
    const org = flags.org?.trim() || null;
    const defaultSlug = org ? `home-${org.replace(/[^a-z0-9]+/giu, '-').replace(/^-|-$/gu, '').toLowerCase()}`.slice(0, 48) : 'home';
    const slug = flags.slug || defaultSlug;
    const title = flags.title || (org ? `${org} Home` : 'My Home');
    const handle = flags.handle || (org ? `home-${org.replace(/[^a-z0-9]+/giu, '-').replace(/^-|-$/gu, '').toLowerCase()}`.slice(0, 32) : 'home-keeper');
    const created = await createPageFromTemplate(workspace, {
      template: 'home',
      slug,
      handle,
      bio: org ? `Maintains the ${org} Home Tendril & template library.` : 'Maintains your personal E2EE Home Tendril & template library.',
      params: { title, scope: org ? `org:${org}` : 'account' },
      publish: !flags['no-publish'],
      signal,
    });
    const client = await workspace.client();
    const pointer = await client.home.set({ pageId: created.id, ...(org ? { org } : {}) }, { signal }).catch(err => ({ warning: err.message }));
    return { ...created, scope: org ? `org:${org}` : 'account', ...(pointer?.home ? { home: pointer.home } : { pointerWarning: pointer?.warning }) };
  }
  if (action === 'set') {
    const slug = targetArg;
    if (!slug) throw failure('home_slug_required', 'Use `tendril home set <slug> [--org <scope>]`.');
    const page = await workspace.page(slug);
    const client = await workspace.client();
    return client.home.set({ pageId: page.id, ...(flags.org ? { org: flags.org } : {}) }, { signal });
  }
  if (action === 'clear') {
    const client = await workspace.client();
    return client.home.clear({ ...(flags.org ? { org: flags.org } : {}) }, { signal });
  }
  if (action === 'link') {
    const pageSlug = targetArg;
    if (!pageSlug) throw failure('home_link_required', 'Use `tendril home link <page-slug> [--org <scope>] [--folder NAME] [--notes TEXT]`.');
    const homeInfo = await resolveWorkspaceHomes(workspace, { signal });
    const homeSpec = flags.org ? `org:${flags.org}` : 'account';
    const { target: homeTarget } = resolveTendrilTargetFromSpecifier(homeSpec, homeInfo);
    const homeSlug = await resolveLibrarySlug(workspace, homeTarget);
    const childPage = await workspace.page(pageSlug);
    const childUrl = childPage.bare_url || childPage.page_url;
    if (!childUrl) throw failure('page_url_missing', `Page "${pageSlug}" has no URL yet.`);
    const childOrigin = new URL(childUrl).origin;

    // 1. Ensure Home has an E2EE keyring seed and record the link in Home's encrypted directory.
    const { seed, childLogId } = await withAttached(workspace, pageSlug, async ({ session: childSession }) => {
      const logId = childSession.logId;
      const seedValue = await withAttached(workspace, homeSlug, async ({ session: homeSession }) => {
        let existing = (await homeSession.query('home', { kind: 'keyring' }))?.seed ?? null;
        if (!existing) {
          const { randomBytes } = await import('node:crypto');
          existing = randomBytes(32).toString('hex');
          await homeSession.command('setKeyringSeed', { seed: existing });
        }
        await homeSession.command('upsertLink', {
          id: childPage.id,
          slug: pageSlug,
          title: childPage.name || pageSlug,
          url: childUrl,
          origin: childOrigin,
          logId,
          folder: flags.folder || 'General',
          notes: flags.notes || '',
        });
        return existing;
      }, signal);
      // 2. Enroll the isolated per-page `home` keyring member on the child page (if permitted & non-paranoid).
      let enrolled = false;
      let enrollNote = null;
      try {
        const { deriveHomePageSecret } = await import('@tendriller/core/admission');
        const pageSecret = await deriveHomePageSecret(seedValue, childOrigin, logId);
        await childSession.admission.keyring.enroll(pageSecret, { scope: 'home' });
        enrolled = true;
      } catch (err) {
        enrollNote = err?.message || String(err);
      }
      return { seed: Boolean(seedValue), childLogId: logId, enrolled, enrollNote };
    }, signal);

    return { linked: pageSlug, home: homeSlug, url: childUrl, logId: childLogId, keyringReady: seed };
  }
  throw failure('home_action_unknown', 'Use `tendril home show | init [--org SCOPE] [--handle H] | set <slug> [--org SCOPE] | clear [--org SCOPE] | link <page-slug> [--org SCOPE]`.');
}
