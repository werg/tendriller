// Canonical Personal & Org Home Tendril CLI commands + Tendril-backed template library adapter.
import { prepareHomeBridge } from '@tendriller/core/home-sharing';
import { hydrateObservation } from '@tendriller/core/evidence-exchange';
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
    const homeInfo = await resolveWorkspaceHomes(workspace, { signal });
    const spec = flags.org ? `org:${flags.org}` : 'account';
    const { target } = resolveTendrilTargetFromSpecifier(spec, homeInfo);
    const homeSlug = await resolveLibrarySlug(workspace, target);
    return withAttached(workspace, target.id, async ({ session: home }) => {
      await accessTopic(home, target.url);
      if (action === 'rotate' && !targetArg) {
        const topic = await accessTopic(home);
        const { value: children } = await home.query(topic, { list: true });
        const rotated = [], pending = [];
        for (const row of children) {
          try {
            const slug = await resolveLibrarySlug(workspace, { id: row.pageId });
            await linkChild(workspace, home, slug, { rotate: true, signal, attach, expectedLogId: row.logId });
            rotated.push(row.pageId);
          } catch (error) {
            pending.push({ pageId: row.pageId, reason: error.message });
          }
        }
        if (pending.length) throw failure('home_rotation_incomplete', JSON.stringify({ rotated, pending }), 1);
        return { rotated, pending };
      }
      if (!targetArg) throw failure('home_link_required', 'Provide a child page slug.');
      const result = await linkChild(workspace, home, targetArg, { ...flags, rotate: action === 'rotate', signal, attach });
      return { home: homeSlug, ...result };
    }, signal, attach);
  }
  throw failure('home_action_unknown', 'Use `tendril home show | init [--org SCOPE] [--handle H] | set <slug> [--org SCOPE] | clear [--org SCOPE] | link <page-slug> [--org SCOPE]`.');
}

async function accepted(operation, signal) {
  const result = await (await operation).materialized({ signal });
  if (result.outcome !== 'accepted') throw failure('home_write_rejected', result.rejectionCode ?? result.outcome, 1);
}

async function accessTopic(home, homeUrl) {
  const visibility = await home.groups.visibility('homeAccess');
  const selector=visibility.policy?.members?.join(),roster=(await home.query('$admission',{kind:'roster'})).value;
  const administrators=new Set((roster?.members ?? []).filter(member=>member.administrator).map(member=>member.publicKey));
  if (!visibility.canRead || !/^[0-9a-f]{64}$/u.test(visibility.group) ||
      !['owner','role:admin'].includes(selector) || visibility.policy?.agents!==false ||
      visibility.members.some(member=>member.agent || (selector==='owner'?!member.owner:!administrators.has(member.publicKey)))) {
    throw failure(
      'home_access_unavailable',
      `Home access requires an owner or organization-administrator attachment holding the private access group; ordinary workspace agents are excluded. Open ${homeUrl || 'Home'} in an authorized browser and choose “Connect Home access”.`,
    );
  }
  return `g.${visibility.group}.homeAccess`;
}

async function linkChild(workspace, home, slug, { rotate, signal, org, folder, notes, expectedLogId, attach }) {
  const page = await workspace.page(slug);
  const url = page.bare_url || page.page_url;
  const origin = new URL(url).origin;
  return withAttached(workspace, page.id, async ({ session: child }) => {
    const { logId } = await child.extensions.call('admission.state', []);
    if (expectedLogId && expectedLogId !== logId) throw failure('home_child_changed', 'The child application ID changed.');
    const topic = await accessTopic(home);
    const query = async () => (await home.query(topic, {query:'entry',arguments:{logId}})).value;
    const write = (command,args) => accepted(home.submit({ updates: [{ topic, input:{command,arguments:{...args,logId}} }] }), signal);
    let entry = await query();
    if (rotate && !entry) throw failure('home_link_required', 'Link this child before rotating it.');
    if (entry?.pending && entry.origin !== origin) throw failure('home_origin_changed', 'Finish the pending child rotation at its recorded origin first.');
    const bridge=await prepareHomeBridge(home,logId);
    try {
    if(!entry?.pending || entry.sourceGroup!==bridge.sourceGroup) {
      const {randomBytes}=await import('node:crypto');
      await write('prepare',{expected:entry?.version??null,bridgeId:randomBytes(32).toString('hex'),sourceGroup:bridge.sourceGroup,origin,pageId:page.id});
      entry=await query();
    }
    if(!entry?.pending)throw failure('home_access_changed','The Home connection changed. Retry the link.');
    const {bridgeId}=await hydrateObservation(bridge.packet,{step:(packet,options)=>child.extensions.call('admission.sharing.verifyStep',[packet,options]),cancelVerification:token=>child.extensions.call('admission.sharing.cancelVerification',[token]),requestNodes:hashes=>home.observations.readNodes(hashes),closed:()=>signal?.aborted===true},()=>child.extensions.call('admission.sharing.enroll',[{id:entry.bridgeId,...bridge}]));
    if(bridgeId!==entry.bridgeId)throw failure('home_access_changed','The target returned a different receive bridge.');
    await write('activate',{expected:entry.version,bridgeId});
    if (!rotate) await accepted(home.command('upsertLink', { id: page.id, slug, title: page.name || slug, url, origin, logId,
      folder: folder || 'General', notes: notes || '' }), signal);
    return { linked: slug, logId, url, enrolled: true, bridgeReady: true };
    } finally { if(bridge.packet.transfer)await home.observations.releasePrepared(bridge.packet.transfer); }
  }, signal, attach);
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
