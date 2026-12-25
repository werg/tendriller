// Declarative key groups of a workspace page (`tendril.json` "groups"): read the declaration
// beside the page's domain and reconcile it through the running agent program.
//
//   "groups": {
//     "journal": { "members": ["owner"], "agents": false, "topics": ["journal", "tenth-step"] },
//     "stats":   { "members": ["owner", "account:acct_bob"], "topics": ["stats"] }
//   }
//
// Labels stay local: the agent keeps label -> opaque id in its device store, and each group's
// encrypted policy carries its label for the group's holders. Nothing names a label publicly.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { declaredGroups, groupedTopics } from '@tendriller/core/log-groups';
import { assertPageDomain } from './page-domain.mjs';
import { ensureKitPackageResolution } from './kit-resolve.mjs';
import { PAGE_MANIFEST_FILE, pageSource } from './template-registry.mjs';

/** @param {string} code @param {string} message */
const failure = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });

/** @typedef {{ module?: string | null, export?: string, initialState?: unknown, config?: unknown, domain?: string }} TopicBinding */
/** @typedef {{ extensions: { call(name: string, args: unknown[]): Promise<unknown> } }} ExtensionSession an owner extension answers with the shape of its name */
/**
 * The page's declared groups (`{ [label]: declaration }`), the domain's bindings of their topics,
 * its module sources and the topics no group holds (`defaultTopics`).
 */
export async function pageGroupDeclarations(/** @type {string} */ root, /** @type {string} */ slug) {
  const source = await pageSource(root, slug);
  const manifestPath = join(source.directory, PAGE_MANIFEST_FILE);
  // A declarative page's tendril.json, its template's tendril.json, or the template.json of an instance.
  const manifest = source.manifest ?? (existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, 'utf8')) : null) ??
    (source.template?.manifest?.groups ? { groups: source.template.manifest.groups } : null);
  const groups = declaredGroups(manifest);
  if (!Object.keys(groups).length) return { groups, bindings: {}, imports: {} };
  const domainPath = join(source.directory, 'domain.mjs');
  if (!existsSync(domainPath)) throw failure('group_domain_missing', `pages/${slug} declares groups but has no domain.mjs defining their topics.`);
  ensureKitPackageResolution(root);
  const domain = /** @type {{ topics?: Record<string, TopicBinding>, imports?: Record<string, string> }} */ (assertPageDomain(await import(pathToFileURL(domainPath).href), { slug }));
  /** @type {Record<string, TopicBinding>} */
  const bindings = {};
  for (const decl of Object.values(groups)) {
    for (const topic of decl.topics) {
      const binding = domain.topics?.[topic];
      if (!binding) {
        if (topic === 'source') continue;
        throw failure('group_topic_unknown', `groups.${decl.label} names topic ${topic}, which pages/${slug}'s domain does not define.`);
      }
      bindings[topic] = binding;
    }
  }
  const grouped = groupedTopics(groups);
  const defaultTopics = Object.fromEntries(Object.entries(domain.topics ?? {}).filter(([topic]) => !grouped.has(topic)));
  return { groups, bindings, imports: domain.imports ?? {}, defaultTopics };
}

/**
 * Reconcile declared groups through an attached page owner (`groups.declare`). Without `apply`,
 * removals (rotations) are only planned. Returns one result per label.
 */
export async function reconcilePageGroups(/** @type {ExtensionSession} */ session, /** @type {Pick<Awaited<ReturnType<typeof pageGroupDeclarations>>, 'groups'>} */ declared, { apply = false } = {}) {
  /** @type {{ status?: string, [detail: string]: unknown }[]} */
  const results = [];
  for (const decl of Object.values(declared.groups)) {
    results.push(/** @type {{ status?: string }} */ (await session.extensions.call('groups.declare', [decl, { apply }])));
  }
  return results;
}

/**
 * A publish or `groups add-member` was refused because this agent is not in the group: ask the
 * page's owner to let it in, when the page's `tendril.json` names it (`groups.ask`), and tell the
 * page's people that a decision waits (content-free). The refusal stands; the returned error is the
 * same one, saying what happens next, with the request's state as `request`.
 * @param {Awaited<ReturnType<typeof import('./workspace.mjs').openWorkspace>>} workspace
 * @param {string} slug
 * @param {{ extensions: { call: (name: string, args: unknown[]) => Promise<unknown> } }} session the page owner's session
 * @param {string} group the group's id or label
 * @param {Error & { code?: string, request?: string }} refusal
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Error & { code?: string, request?: string }>}
 */
export async function askToJoinGroup(workspace, slug, session, group, refusal, { signal } = {}) {
  const saying = (/** @type {string} */ text, /** @type {string} */ request) => Object.assign(new Error(`${refusal.message} ${text}`, { cause: refusal }), { code: refusal.code, request });
  try {
    const page = await workspace.page(slug);
    const { groups } = await pageGroupDeclarations(workspace.root, page.slug);
    const status = /** @type {{ group: string, label: string }[]} */ (await session.extensions.call('groups.status', []));
    const label = status.find(g => g.group === group || g.label === group)?.label;
    const declaration = label === undefined ? undefined : groups[label];
    if (!declaration) return refusal;
    const { status: request } = /** @type {{ status: string }} */ (await session.extensions.call('groups.ask', [declaration]));
    if (request === 'held') return saying('The page\'s owner has let this agent in since: run the same command again.', request);
    if (request === 'declined') return saying('The page\'s owner declined this agent\'s request. They can still allow it in their Home, under Access to connected pages.', request);
    if (request === 'asked') {
      const { tellPeople } = await import('./companion.mjs');
      await tellPeople(workspace, page, 'ask', { signal });
    }
    return saying(`${request === 'asked' ? 'The page\'s owner has been asked' : 'The page\'s owner has already been asked'} to let this agent in: they answer in their Home, or on the page under Devices and access. Once they allow it, run the same command again.`, request);
  } catch (error) {
    // The page keeps the group to itself: there is nothing to ask
    if (/** @type {{ code?: string }} */ (error)?.code === 'GROUP_ASK_NOT_DECLARED') return refusal;
    return saying(`Asking the page's owner to let this agent in did not work either: ${/** @type {Error} */ (error)?.message ?? error}`, 'failed');
  }
}

/**
 * `tendril page groups <slug> [--apply]`: reconcile, or report status when nothing is declared.
 * @param {{ root: string }} workspace
 * @param {string} slug
 * @param {{ apply?: boolean, attach: (slug: string, options: { signal?: AbortSignal }) => Promise<{ session: ExtensionSession, detach(): Promise<unknown> }>,
 *   signal?: AbortSignal, declared?: Awaited<ReturnType<typeof pageGroupDeclarations>> }} options
 */
export async function pageGroupsCommand(workspace, slug, { apply = false, attach, signal, declared }) {
  declared ??= await pageGroupDeclarations(workspace.root, slug);
  const owned = await attach(slug, { signal });
  try {
    const groups = Object.keys(declared.groups).length ? await reconcilePageGroups(owned.session, declared, { apply }) : [];
    const status = await owned.session.extensions.call('groups.status', []);
    const planned = groups.filter(g => g.status === 'planned');
    return {
      page: slug,
      groups,
      status,
      ...(planned.length && !apply ? { next: `Review the planned removals, then: tendril page groups ${slug} --apply` } : {}),
    };
  } finally { await owned.detach(); }
}
