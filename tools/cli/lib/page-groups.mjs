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
import { PAGE_MANIFEST_FILE, pageSource } from './templates.mjs';

const failure = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });

async function groupsModule() {
  return import('@tendriller/core/groups');
}

/** The page's declared groups (`{ [label]: declaration }`), its domain topic bindings and module sources. */
export async function pageGroupDeclarations(root, slug) {
  const source = await pageSource(root, slug);
  const manifestPath = join(source.directory, PAGE_MANIFEST_FILE);
  // A declarative page's tendril.json, its template's tendril.json, or the template.json of an instance.
  const manifest = source.manifest ?? (existsSync(manifestPath) ? JSON.parse(await readFile(manifestPath, 'utf8')) : null) ??
    (source.template?.manifest?.groups ? { groups: source.template.manifest.groups } : null);
  const { declaredGroups } = await groupsModule();
  const groups = declaredGroups(manifest);
  if (!Object.keys(groups).length) return { groups, bindings: {}, imports: {} };
  const domainPath = join(source.directory, 'domain.mjs');
  if (!existsSync(domainPath)) throw failure('group_domain_missing', `pages/${slug} declares groups but has no domain.mjs defining their topics.`);
  const domain = await import(pathToFileURL(domainPath).href);
  const bindings = {}, imports = {};
  for (const decl of Object.values(groups)) {
    for (const topic of decl.topics) {
      const binding = domain.topics?.[topic];
      if (!binding) throw failure('group_topic_unknown', `groups.${decl.label} names topic ${topic}, which pages/${slug}'s domain does not define.`);
      bindings[topic] = binding;
      if (typeof domain.imports?.[binding.module] === 'string') imports[binding.module] = domain.imports[binding.module];
    }
  }
  return { groups, bindings, imports };
}

/**
 * Reconcile declared groups through an attached page owner (`groups.declare`). Without `apply`,
 * removals (rotations) are only planned. Returns one result per label.
 */
export async function reconcilePageGroups(session, declared, { apply = false } = {}) {
  const results = [];
  for (const decl of Object.values(declared.groups)) {
    const bindings = Object.fromEntries(decl.topics.map(t => [t, declared.bindings[t]]));
    const imports = Object.fromEntries(Object.entries(declared.imports).filter(([spec]) => Object.values(bindings).some(b => b.module === spec)));
    results.push(await session.extensions.call('groups.declare', [decl, { bindings, imports, apply }]));
  }
  return results;
}

/** `tendril page groups <slug> [--apply]`: reconcile, or report status when nothing is declared. */
export async function pageGroupsCommand(workspace, slug, { apply = false, attach, signal } = {}) {
  const declared = await pageGroupDeclarations(workspace.root, slug);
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
