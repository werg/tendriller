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

async function withAttached(workspace, pageRef, fn, signal, attach = attachPage) {
  const attached = await attach(workspace, pageRef, { signal });
  try { return await fn(attached); }
  finally { await attached.detach(); }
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
  } catch { /* offline: fall back to workspace pointers */ }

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
    const page = await workspace.page(target.id ?? slug);
    if (target.id && page.id !== target.id) throw failure('template_source_changed', 'The workspace no longer resolves the pinned source page.');
    return withAttached(workspace, page.id, ({ session }) => fn(createSourceRepo(session), page), signal);
  };
}

function resolveTendrilTargetFromSpecifier(spec, homeInfo) {
  if (spec === 'account') {
    if (!homeInfo.account) throw failure('home_not_configured', 'No Personal Home Tendril is configured yet. Run `tendril home init --handle <name>` first.');
    return { label: 'account', target: homeInfo.account };
  }
  if (spec.startsWith('org:')) {
    const orgQuery = spec.slice(4).toLowerCase();
    const orgs = homeInfo.orgs ?? [];
    const exact = orgs.find(org => org.scope.toLowerCase() === orgQuery);
    const matches = exact ? [exact] : orgs.filter(org => org.scope.toLowerCase().endsWith(`:${orgQuery}`));
    if (matches.length > 1) throw failure('ambiguous_org_scope', 'Use the full verified organization scope.');
    const [match] = matches;
    if (!match) throw failure('org_home_not_configured', `No Org Home Tendril found for "${orgQuery}". Run \`tendril home init --org ${orgQuery} --handle <name>\` first.`);
    return { label: `org:${match.scope}`, target: match };
  }
  if (spec.startsWith('tendril://')) {
    return { label: spec, target: { slug: spec.slice('tendril://'.length).replace(/\/+$/u, '') } };
  }
  return { label: `tendril://${spec}`, target: { slug: spec } };
}

/** Run `tendril template sources|search|install|update|publish`. */
export async function templateLibraryCommand(workspace, action, args, flags, { signal, openSourceLibrary = makeSourceLibraryOpener(workspace, signal) } = {}) {
  const repoRoot = flags.repo ? flags.repo : detectRepoRoot(process.cwd());
  const homeInfo = await resolveWorkspaceHomes(workspace, { signal });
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
    const fetched = await openSourceLibrary(target, async (repo, page) => ({
      ...await readSourceLibraryTemplate(repo, name), pageId: page.id,
    }));
    return writeInstalledTemplate(workspace.root, name, fetched.files, {
      source: label,
      pageId: fetched.pageId,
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
        const dl = await downloadHttpTemplate(item.lock.sourceUrl, item.name, { signal });
        updated.push(await writeInstalledTemplate(workspace.root, item.name, dl.files, {
          source: src,
          sourceUrl: dl.catalogUrl,
          version: dl.manifest.version,
          archiveSha256: dl.archiveSha256,
        }, installOpts));
      } else {
        const { pageId } = item.lock;
        if (!pageId) throw failure('template_source_invalid', `Missing source page ID in the lockfile for ${item.name}.`);
        const fetched = await openSourceLibrary({ id: pageId }, repo => readSourceLibraryTemplate(repo, item.name));
        updated.push(await writeInstalledTemplate(workspace.root, item.name, fetched.files, {
          source: src,
          pageId,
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
export async function homeCommand(workspace, args, flags, { signal, attach = attachPage } = {}) {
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
      agentHandle: handle,
      agentBio: org ? `Maintains the ${org} Home Tendril & template library.` : 'Maintains your personal E2EE Home Tendril & template library.',
      params: { title, scope: org ? `org:${org}` : 'account' },
      publish: !flags['no-publish'],
      signal,
    });
    const client = await workspace.client();
    const pointer = await client.home.set({ pageId: created.id, ...(org ? { org } : {}) }, { signal }).catch(err => ({ warning: err.message }));
    if (pointer?.warning) return { ...created, scope: org ? `org:${org}` : 'account', pointerWarning: pointer.warning,
      next: `Open the owner link and sign in. The page exists. Finish account setup with tendril home set ${slug}${org ? ' --org ' + org : ''} and verify using tendril home show.` };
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
  if (action === 'link' || action === 'rotate') {
    // Home's access group holds the owner's devices and recovery code, never an agent: a page
    // links itself from its administrator's browser tab ("Connect to Home")
    throw failure('home_link_in_browser', 'Connect a page to Home from the page itself: open it in the owner\'s browser and choose “Connect to Home”. Agents never hold Home\'s access keys.');
  }
  throw failure('home_action_unknown', 'Use `tendril home show | init [--org SCOPE] [--handle H] | set <slug> [--org SCOPE] | clear [--org SCOPE] `. Pages connect to Home from the page in the owner\'s browser.');
}

/** First-class Teams CLI (`tendril team list|show|create|invite|mount|unmount|transfer`) via Personal Home agent grant. */
export async function teamCommand(workspace, args, flags, { signal } = {}) {
  const [action, slug, arg3, arg4] = args;
  const usage = 'Use: tendril team list | show <slug> | create <slug> [--name "..."] [--description "..."] | invite <slug> [--role member|admin|billing|owner] [--email "..."] [--label "..."] | mount <slug> <path> <page-slug-or-id> [--kind page|template] | unmount <slug> <path> | transfer <slug> <page-slug-or-id> [--path <path>] [--kind page|template]';
  const counts = { list: 1, show: 2, create: 2, invite: 2, mount: 4, unmount: 3, transfer: 3 };
  if (!Object.hasOwn(counts, action) || args.length !== counts[action]) throw failure('invalid_arguments', usage);
  if (flags.role !== undefined && !['member','admin','billing','owner'].includes(flags.role)) throw failure('invalid_arguments', 'Team role must be member, admin, billing, or owner.');
  if (flags.kind !== undefined && !['page','template'].includes(flags.kind)) throw failure('invalid_arguments', 'Directory kind must be page or template.');

  const homes = await resolveWorkspaceHomes(workspace, { signal });
  const homeId = homes.account?.id;
  if (!homeId) {
    throw failure('home_not_configured', 'No Personal Home found for this agent. Grant your agent access to your Personal Home first.');
  }
  const token = (await workspace.credential()).token;
  const serviceOrigin = String(workspace.config?.service || workspace.service || '').replace(/\/+$/u, '');
  if (!token || !serviceOrigin) {
    throw failure('agent_credential_required', 'Workspace agent credential and service URL are required.');
  }

  async function callTeamApi(subPath, { method = 'GET', body } = {}) {
    const res = await fetch(`${serviceOrigin}/api/agent/pages/${encodeURIComponent(homeId)}/account/${subPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw failure(data?.error?.code || 'team_api_failed', data?.error?.message || `Team request failed (${res.status})`, 1);
    }
    return data;
  }

  async function resolvePageId(ref) {
    if (/^[a-z2-7]{12}$/u.test(ref || '')) return ref;
    const p = await workspace.page(ref);
    return p.id;
  }

  if (action === 'list') return callTeamApi('teams');
  if (action === 'show') {
    if (!slug) throw failure('invalid_arguments', 'Use: tendril team show <slug>');
    return callTeamApi(`teams/${encodeURIComponent(slug)}`);
  }
  if (action === 'create') {
    if (!slug) throw failure('invalid_arguments', 'Use: tendril team create <slug> [--name "..."] [--description "..."]');
    return callTeamApi('teams', {
      method: 'POST',
      body: {
        slug,
        ...(typeof flags.name === 'string' ? { name: flags.name } : {}),
        ...(typeof flags.description === 'string' ? { description: flags.description } : {}),
      },
    });
  }
  if (action === 'invite') {
    if (!slug) throw failure('invalid_arguments', 'Use: tendril team invite <slug> [--role member|admin|billing|owner] [--email "..."] [--label "..."]');
    return callTeamApi(`teams/${encodeURIComponent(slug)}/invites`, {
      method: 'POST',
      body: {
        ...(typeof flags.role === 'string' ? { role: flags.role } : {}),
        ...(typeof flags.email === 'string' ? { email: flags.email } : {}),
        ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
      },
    });
  }
  if (action === 'mount') {
    if (!slug || !arg3 || !arg4) throw failure('invalid_arguments', 'Use: tendril team mount <slug> <path> <page-slug-or-id> [--kind page|template]');
    const tendrilId = await resolvePageId(arg4);
    return callTeamApi(`teams/${encodeURIComponent(slug)}/routes`, {
      method: 'POST',
      body: { path: arg3, tendrilId, kind: flags.kind === 'template' ? 'template' : 'page' },
    });
  }
  if (action === 'unmount') {
    if (!slug || !arg3) throw failure('invalid_arguments', 'Use: tendril team unmount <slug> <path>');
    return callTeamApi(`teams/${encodeURIComponent(slug)}/routes/${encodeURIComponent(arg3)}`, { method: 'DELETE' });
  }
  if (action === 'transfer') {
    if (!slug || !arg3) throw failure('invalid_arguments', 'Use: tendril team transfer <slug> <page-slug-or-id> [--path <path>] [--kind page|template]');
    const pageId = await resolvePageId(arg3);
    return callTeamApi(`teams/${encodeURIComponent(slug)}/transfer`, {
      method: 'POST',
      body: {
        pageId,
        ...(typeof flags.path === 'string' ? { path: flags.path } : {}),
        ...(flags.kind === 'template' ? { kind: 'template' } : {}),
      },
    });
  }
  throw failure('invalid_arguments', usage);
}
