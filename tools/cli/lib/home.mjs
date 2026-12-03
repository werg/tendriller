// Canonical Personal & Org Home Tendril CLI commands + Tendril-backed template library adapter.
import { prepareHomeCustody } from '@tendriller/core/home-sharing';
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
      if (action === 'rotate' && flags.org) throw failure('personal_home_required', 'Recovery keys belong to your personal Home.');
      if (action === 'rotate' && !targetArg) {
        const topic = await recoveryTopic(home);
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

async function recoveryTopic(home) {
  const visibility = await home.groups.visibility('homeRecovery');
  if (!visibility.canRead || !/^[0-9a-f]{64}$/u.test(visibility.group) ||
      visibility.policy?.members?.join() !== 'owner' || visibility.members.some(member => !member.owner)) {
    throw failure(
      'home_recovery_unavailable',
      'Personal Home keeps its recovery group owner-device-only (`agents: false`), so CLI agents cannot enroll or rotate child pages directly. Open your Personal Home in a browser, choose ⋯ on the page card, and click “Enable instant unlock”.',
    );
  }
  return `g.${visibility.group}.homeRecovery`;
}

async function linkChild(workspace, home, slug, { rotate, signal, org, folder, notes, expectedLogId, attach }) {
  const page = await workspace.page(slug);
  const url = page.bare_url || page.page_url;
  const origin = new URL(url).origin;
  if (org) {
    await accepted(home.command('upsertLink', { id: page.id, slug, title: page.name || slug, url, origin,
      folder: folder || 'General', notes: notes || '' }), signal);
    return { linked: slug, enrolled: false };
  }
  return withAttached(workspace, page.id, async ({ session: child }) => {
    const { logId } = await child.extensions.call('admission.state', []);
    if (expectedLogId && expectedLogId !== logId) throw failure('home_child_changed', 'The child application ID changed.');
    const topic = await recoveryTopic(home);
    const query = async () => (await home.query(topic, { logId })).value;
    const write = input => accepted(home.submit({ updates: [{ topic, input: { ...input, logId } }] }), signal);
    let entry = await query();
    if (rotate && !entry) throw failure('home_link_required', 'Link this child before rotating it.');
    if (entry?.pending && entry.origin !== origin) throw failure('home_origin_changed', 'Finish the pending child rotation at its recorded origin first.');
    const custody = await prepareHomeCustody(home, logId);
    { // Never reuse a previous recovery secret across enrollment or epoch renewal.
      const { randomBytes } = await import('node:crypto');
      await write({ action: 'prepare', expected: entry?.version ?? null, secret: randomBytes(32).toString('hex'), origin, pageId: page.id });
      entry = await query();
    }
    if (!entry) throw failure('home_recovery_changed', 'The recovery entry changed. Retry the link.');
    const source=custody.source;
    const { keyring } = await child.extensions.call('admission.keyring.enroll', [entry.secret, { scope: 'home', custody }]);
    await child.extensions.call('admission.sharing.configure',[{source}]);
    const childState=await child.extensions.call('admission.state',[]);
    if (childState.phase!=='admitted') {
      const identity=await child.extensions.call('admission.sharing.identity',[]);
      const grant=await home.observations.authorizeDevice({target:logId,publicKey:identity.publicKey,wrapKey:identity.wrapKey,...(identity.pqWrapKey ? {pqWrapKey:identity.pqWrapKey} : {})});
      const latest=await prepareHomeCustody(home,logId);
      await child.extensions.call('admission.sharing.unlock',[{...grant,secret:entry.secret,custodyPacket:latest.packet}]);
    }
    if (entry.pending) {
      await write({ action: 'activate', expected: entry.version, keyring });
    }
    if (!rotate) await accepted(home.command('upsertLink', { id: page.id, slug, title: page.name || slug, url, origin, logId,
      folder: folder || 'General', notes: notes || '' }), signal);
    return { linked: slug, logId, url, enrolled: true, keyringReady: true };
  }, signal, attach);
}
