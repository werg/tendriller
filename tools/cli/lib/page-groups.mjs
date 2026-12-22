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
import { PAGE_MANIFEST_FILE, pageSource } from './template-registry.mjs';

const failure = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });

/**
 * The page's declared groups (`{ [label]: declaration }`), the domain's bindings of their topics,
 * its module sources and the topics no group holds (`defaultTopics`).
 */
export async function pageGroupDeclarations(root, slug) {
  const source = await pageSource(root, slug);
  const manifestPath = join(source.directory, PAGE_MANIFEST_FILE);
  // A declarative page's tendril.json, its template's tendril.json, or the template.json of an instance.
  const manifest = source.manifest ?? (existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, 'utf8')) : null) ??
    (source.template?.manifest?.groups ? { groups: source.template.manifest.groups } : null);
  const groups = declaredGroups(manifest);
  if (!Object.keys(groups).length) return { groups, bindings: {}, imports: {} };
  const domainPath = join(source.directory, 'domain.mjs');
  if (!existsSync(domainPath)) throw failure('group_domain_missing', `pages/${slug} declares groups but has no domain.mjs defining their topics.`);
  const domain = assertPageDomain(await import(pathToFileURL(domainPath).href), { slug });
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
export async function reconcilePageGroups(session, declared, { apply = false } = {}) {
  const results = [];
  for (const decl of Object.values(declared.groups)) {
    results.push(await session.extensions.call('groups.declare', [decl, { apply }]));
  }
  return results;
}

/**
 * `tendril page groups <slug> [--apply]`: reconcile, or report status when nothing is declared.
 * @param {any} workspace
 * @param {any} slug
 * @param {{ apply?: boolean, attach?: any, signal?: AbortSignal, declared?: any }} [options]
 */
export async function pageGroupsCommand(workspace, slug, { apply = false, attach, signal, declared } = {}) {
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
