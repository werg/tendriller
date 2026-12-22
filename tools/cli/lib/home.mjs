// Canonical Personal & Org Home Tendril CLI commands + Tendril-backed template library adapter.
import { attachPage } from './agent.mjs';
import { detectRepoRoot } from './template-registry.mjs';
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

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {import('./args.mjs').Flags} Flags */
/** @typedef {import('./template-library.mjs').LibraryTarget} LibraryTarget */
/** @typedef {import('./template-library.mjs').SourceLibraryOpener} SourceLibraryOpener */
/** @typedef {Awaited<ReturnType<Awaited<ReturnType<Workspace['client']>>['home']['get']>>['home']} HostHomes */
/** A Home as the host lists it, with this workspace's name for it.
 * @typedef {NonNullable<HostHomes['account']> & { url: string | null, slug?: string }} WorkspaceHome */
/** @typedef {{ account: WorkspaceHome | null, orgs: (WorkspaceHome & { scope: string, display_name: string })[] }} WorkspaceHomes */

const failure = (/** @type {string} */ code, /** @type {string} */ message, exit = 64) => Object.assign(new Error(message), { code, exit });

/**
 * @template T
 * @param {Workspace} workspace @param {string} pageRef @param {(attached: Awaited<ReturnType<typeof attachPage>>) => Promise<T>} fn
 * @param {AbortSignal | undefined} signal
 */
async function withAttached(workspace, pageRef, fn, signal, attach = attachPage) {
  const attached = await attach(workspace, pageRef, { signal });
  try { return await fn(attached); }
  finally { await attached.detach(); }
}

/** Resolve Personal & Org Home Tendrils from the host `/api/agent/home` merged with local workspace slugs. */
export async function resolveWorkspaceHomes(/** @type {Workspace} */ workspace, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const localById = new Map();
  for (const [slug, entry] of Object.entries(workspace.config?.pages ?? {})) {
    if (entry?.id) localById.set(entry.id, slug);
  }
  /** @type {HostHomes} */
  let remote = { account: null, orgs: [] };
  try {
    const client = await workspace.client();
    const res = await client.home.get({ signal });
    if (res?.home) remote = res.home;
  } catch { /* offline: fall back to workspace pointers */ }

  /** @template {NonNullable<HostHomes['account']> & { url?: string }} T @param {T} entry */
  const decorate = entry => ({
    ...entry,
    url: entry.bare_url ?? entry.url ?? null,
    ...(localById.has(entry.id) ? { slug: /** @type {string} */ (localById.get(entry.id)) } : {}),
  });

  return {
    account: remote.account ? decorate(remote.account) : null,
    orgs: (remote.orgs ?? []).map(decorate),
  };
}

async function resolveLibrarySlug(/** @type {Workspace} */ workspace, /** @type {LibraryTarget} */ target) {
  if (target?.slug) return target.slug;
  if (target?.id) {
    for (const [slug, entry] of Object.entries(workspace.config?.pages ?? {})) {
      if (entry?.id === target.id) return slug;
    }
    throw failure('home_not_in_workspace', `Home Tendril ${target.id} is not registered in this workspace yet. Run \`tendril page register ${target.id} <slug>\` first.`);
  }
  throw failure('home_not_configured', 'No Home Tendril configured for this source.');
}

/** @returns {SourceLibraryOpener} */
function makeSourceLibraryOpener(/** @type {Workspace} */ workspace, /** @type {AbortSignal | undefined} */ signal) {
  return async (target, fn) => {
    const { createSourceRepo } = await import('@tendriller/core/source');
    const slug = await resolveLibrarySlug(workspace, target);
    const page = await workspace.page(target.id ?? slug);
    if (target.id && page.id !== target.id) throw failure('template_source_changed', 'The workspace no longer resolves the pinned source page.');
    return withAttached(workspace, page.id, ({ session }) => fn(createSourceRepo(session), page), signal);
  };
}

/** @returns {{ label: string, target: LibraryTarget }} */
function resolveTendrilTargetFromSpecifier(/** @type {string} */ spec, /** @type {WorkspaceHomes} */ homeInfo) {
  if (spec === 'account') {
    if (!homeInfo.account) throw failure('home_not_configured', 'No Personal Home Tendril is configured yet. Run `tendril home init` for the setup link.');
    return { label: 'account', target: homeInfo.account };
  }
  if (spec.startsWith('org:')) {
    const orgQuery = spec.slice(4).toLowerCase();
    const orgs = homeInfo.orgs ?? [];
    const exact = orgs.find(org => org.scope.toLowerCase() === orgQuery);
    const matches = exact ? [exact] : orgs.filter(org => org.scope.toLowerCase().endsWith(`:${orgQuery}`));
    if (matches.length > 1) throw failure('ambiguous_org_scope', 'Use the full verified organization scope.');
    const [match] = matches;
    if (!match) throw failure('org_home_not_configured', `No Org Home Tendril found for "${orgQuery}". Run \`tendril home init --org ${orgQuery}\` first.`);
    return { label: `org:${match.scope}`, target: match };
  }
  if (spec.startsWith('tendril://')) {
    return { label: spec, target: { slug: spec.slice('tendril://'.length).replace(/\/+$/u, '') } };
  }
  return { label: `tendril://${spec}`, target: { slug: spec } };
}

/** Run `tendril template sources|search|install|update|publish`. */
export async function templateLibraryCommand(/** @type {Workspace} */ workspace, /** @type {string | undefined} */ action, /** @type {string[]} */ args, /** @type {Flags} */ flags, /** @type {{ signal?: AbortSignal, openSourceLibrary?: SourceLibraryOpener }} */ { signal, openSourceLibrary = makeSourceLibraryOpener(workspace, signal) } = {}) {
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
        const dl = await downloadHttpTemplate(/** @type {string} an unusable one is refused there */ (item.lock.sourceUrl), item.name, { signal });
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
export async function homeCommand(/** @type {Workspace} */ workspace, /** @type {string[]} */ args, /** @type {Flags} */ flags, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const [action, targetArg] = args;
  if (action === 'show' || !action) {
    return { home: await resolveWorkspaceHomes(workspace, { signal }) };
  }
  if (action === 'init') {
    const org = flags.org?.trim() || null;
    // Only the service can reserve a Home and bind its log to the signed-in owner.
    const setupUrl = new URL('/home', workspace.config.service).href;
    return {
      scope: org ? `org:${org}` : 'account',
      setupUrl,
      next: org
        ? `Ask a manager to open ${setupUrl} and create the Home for ${org} under Teams & Organizations.`
        : `Send the owner ${setupUrl} to open or set up their Personal Home in their browser.`,
    };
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
  throw failure('home_action_unknown', 'Use `tendril home show | init [--org SCOPE] | set <slug> [--org SCOPE] | clear [--org SCOPE] `. Pages connect to Home from the page in the owner\'s browser.');
}

/** First-class Teams CLI (`tendril team list|show|create|invite|mount|unmount|transfer`) with owner review for mutations. */
export async function teamCommand(/** @type {Workspace} */ workspace, /** @type {string[]} */ args, /** @type {Flags} */ flags, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const [action, slug, arg3, arg4] = args;
  const usage = 'Use: tendril team actions | setup-releases <slug> | request <id> | list | show <slug> | create <slug> [--name "..."] [--description "..."] | invite <slug> [--role member|admin|billing|owner] [--email "..."] [--label "..."] | mount <slug> <path> <page-slug-or-id> [--kind page|template] | unmount <slug> <path> | transfer <slug> <page-slug-or-id> [--path <path>] [--kind page|template]';
  /** @type {Record<string, number>} */
  const counts = { actions: 1, 'setup-releases': 2, request: 2, list: 1, show: 2, create: 2, invite: 2, mount: 4, unmount: 3, transfer: 3 };
  if (!Object.hasOwn(counts, action) || args.length !== counts[action]) throw failure('invalid_arguments', usage);
  if (flags.role !== undefined && !['member','admin','billing','owner'].includes(flags.role)) throw failure('invalid_arguments', 'Team role must be member, admin, billing, or owner.');
  if (flags.kind !== undefined && !['page','template'].includes(flags.kind)) throw failure('invalid_arguments', 'Directory kind must be page or template.');

  if (flags.check && ['actions','request','list','show'].includes(action)) throw failure('invalid_arguments','Use --check with a team change.');
  const readHome = action === 'list' || action === 'show';
  const homeId = readHome && (await resolveWorkspaceHomes(workspace, { signal })).account?.id;
  if (readHome && !homeId) throw failure('home_not_configured', 'Team reads need host:read on Personal Home. Owner review requests work without that grant.');
  if (action === 'request' && !/^[a-f0-9-]{36}$/.test(slug)) throw failure('invalid_arguments', usage);
  const token = (await workspace.credential()).token;
  const serviceOrigin = String(workspace.config?.service || '').replace(/\/+$/u, '');
  if (!token || !serviceOrigin) {
    throw failure('agent_credential_required', 'Workspace agent credential and service URL are required.');
  }

  async function callTeamApi(/** @type {string} */ subPath, /** @type {unknown} */ body = undefined) {
    const method = body ? 'POST' : 'GET';
    const res = await fetch(`${serviceOrigin}/api/agent/${subPath}`, {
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
      if (!readHome && res.status===404 && data?.error?.message==='No such API route')
        throw failure('owner_review_unavailable','This service has not installed owner review yet. No request was created.');
      throw failure(data?.error?.code || 'team_api_failed', data?.error?.message || `Team request failed (${res.status})`, 1);
    }
    return data;
  }

  async function resolvePageId(/** @type {string} */ ref) {
    if (/^[a-z2-7]{12}$/u.test(ref || '')) return ref;
    const p = await workspace.page(ref);
    return p.id;
  }

  if (readHome) return callTeamApi(`pages/${encodeURIComponent(/** @type {string} checked for team reads above */ (homeId))}/account/teams` + (action === 'show' ? '/' + encodeURIComponent(slug) : ''));
  if (action === 'actions') return callTeamApi('actions');
  if (action === 'request') return callTeamApi('actions/' + slug);
  if (!slug) throw failure('invalid_arguments', usage);
  const runAction = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ params) => callTeamApi(flags.check ? 'actions/check' : 'actions', { action: name, params });
  if (action === 'setup-releases') return runAction('team.releases', { slug, op: 'setup' });
  if (action === 'create') return runAction('team.create', { slug, ...(flags.name !== undefined ? { name: flags.name } : {}), ...(flags.description !== undefined ? { description: flags.description } : {}) });
  if (action === 'invite') return runAction('team.invite', { slug, role: flags.role ?? 'member', ...(flags.email !== undefined ? { email: flags.email } : {}), ...(flags.label !== undefined ? { label: flags.label } : {}) });
  if (action === 'mount') return runAction('team.mount', { slug, path: arg3, tendrilId: await resolvePageId(arg4), kind: flags.kind ?? 'page' });
  if (action === 'unmount') return runAction('team.unmount', { slug, path: arg3 });
  if (action === 'transfer') return runAction('team.transfer', { slug, pageId: await resolvePageId(arg3), ...(flags.path !== undefined ? { path: flags.path } : {}), kind: flags.kind ?? 'page' });
  throw failure('invalid_arguments', usage);
}

/** Run `tendril action list | check <action> [--input JSON] | run <action> [--input JSON] | status <id> | delegation [scoped|review]`. */
export async function actionCommand(/** @type {Workspace} */ workspace, /** @type {string[]} */ args, /** @type {Flags} */ flags, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const [sub, target] = args;
  const usage = 'Use: tendril action list | check <action> [--input JSON] | run <action> [--input JSON] | status <id> | delegation [scoped|review]';
  if (!sub || !['list', 'check', 'run', 'status', 'delegation'].includes(sub)) throw failure('invalid_arguments', usage);
  if (sub === 'delegation' && target !== undefined && !['scoped', 'review', 'trusted'].includes(target)) {
    throw failure('invalid_arguments', 'Delegation must be scoped or review (only the owner can grant trusted).');
  }
  if (sub === 'status' && (!target || !/^[a-f0-9-]{36}$/.test(target))) throw failure('invalid_arguments', usage);
  let params = {};
  if (sub === 'check' || sub === 'run') {
    if (!target) throw failure('invalid_arguments', usage);
    if (flags.input !== undefined) {
      try { params = JSON.parse(flags.input); } catch { throw failure('invalid_arguments', '--input must be valid JSON.'); }
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw failure('invalid_arguments', '--input must be a JSON object.');
    }
  }
  const token = (await workspace.credential()).token;
  const serviceOrigin = String(workspace.config?.service || '').replace(/\/+$/u, '');
  if (!token || !serviceOrigin) {
    throw failure('agent_credential_required', 'Workspace agent credential and service URL are required.');
  }
  async function callApi(/** @type {string} */ path, method = 'GET', /** @type {unknown} */ body = undefined) {
    const res = await fetch(`${serviceOrigin}/api/agent/${path}`, {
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
    if (!res.ok) throw failure(data?.error?.code || 'action_api_failed', data?.error?.message || `Action request failed (${res.status})`, 1);
    return data;
  }
  if (sub === 'list') return callApi('actions');
  if (sub === 'delegation') return target ? callApi('delegation', 'PATCH', { delegation: target }) : callApi('delegation');
  if (sub === 'status') return callApi(`actions/${target}`);
  return callApi(sub === 'check' ? 'actions/check' : 'actions', 'POST', { action: target, params });
}
