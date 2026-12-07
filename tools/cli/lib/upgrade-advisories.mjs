/**
 * Proactive upgrade-advisory collector for Tendriller CLI commands and coding agents.
 *
 * Aggregates every local and cached upgrade signal into one deterministic, non-throwing
 * payload so agents are informed immediately on `tendril status`, `tendril session start`,
 * `tendril hub join`, and `tendril agent run`:
 *   1. Outer-shell workspace drift (`catchup`: core behind host, composition/archive mismatch, fallow).
 *   2. On-log client upgrade recommendations (`$admission.minClientVersion > CHRONOLOG_VERSION`).
 *   3. Template instance drift (`pages/<slug>/instance.json` digest behind local template).
 *   4. Upstream template/page divergence (`pages/<slug>/tendril.json` `upstream` entries).
 *   5. Active matched host broadcasts of kind `upgrade` / `security` (or critical/warning severity).
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compareSemver } from '@tendriller/core/broadcasts';
import { listInstances, loadTemplate } from './templates.mjs';

async function readJsonSafe(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function detectInstalledChronologVersion(workspace, versions) {
  const fromVersions = versions?.chronolog ?? versions?.packages?.['@chronolog/peer-session'] ?? null;
  if (typeof fromVersions === 'string' && fromVersions) return fromVersions;
  if (!workspace?.root) return null;
  const pkg = await readJsonSafe(join(workspace.root, 'node_modules/@chronolog/peer-session/package.json'));
  return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
}

function normalizeClientUpgrade(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const page = typeof entry.page === 'string' && entry.page
    ? entry.page
    : (typeof entry.slug === 'string' && entry.slug ? entry.slug : null);
  const current = typeof entry.current === 'string' && entry.current ? entry.current : null;
  const minimum = typeof entry.minimum === 'string' && entry.minimum ? entry.minimum : null;
  if (!page || !current || !minimum) return null;
  return {
    page,
    current,
    minimum,
    nextAction: 'tendril workspace upgrade --kit <verified-first-app.tgz>',
  };
}

async function readLocalBroadcastAdvisories(workspace, broadcasts) {
  let items = null;
  if (broadcasts && Array.isArray(broadcasts.active)) {
    items = broadcasts.active;
  } else if (workspace?.paths?.broadcasts) {
    const saved = await readJsonSafe(workspace.paths.broadcasts);
    if (saved && Array.isArray(saved.items)) {
      const ack = new Set(Array.isArray(saved.acknowledged) ? saved.acknowledged : []);
      items = saved.items.filter(item => item?.matched && !ack.has(item.id));
    }
  }
  if (!Array.isArray(items)) return [];
  const relevant = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const isUpgradeOrUrgent = item.kind === 'upgrade'
      || item.kind === 'security'
      || item.severity === 'critical'
      || item.severity === 'warning';
    if (!isUpgradeOrUrgent) continue;
    relevant.push({
      id: String(item.id ?? ''),
      kind: String(item.kind ?? 'notice'),
      severity: String(item.severity ?? 'info'),
      title: String(item.title ?? item.summary ?? item.id ?? 'Host advisory'),
      action: typeof item.action === 'string' && item.action.trim() ? item.action.trim() : null,
    });
  }
  return relevant;
}

async function detectTemplatesBehind(workspace) {
  if (!workspace?.root || !existsSync(join(workspace.root, 'pages'))) return [];
  let instances = [];
  try {
    instances = await listInstances(workspace.root);
  } catch {
    return [];
  }
  const behind = [];
  for (const instance of instances) {
    try {
      const template = await loadTemplate(workspace.root, instance.template, {
        repoRoot: instance.templateRepo ?? instance.session?.repo ?? undefined,
      });
      if (template.digest !== instance.templateDigest) {
        behind.push({
          slug: instance.slug,
          template: template.name,
          from: instance.templateVersion ?? null,
          to: template.version ?? null,
          nextAction: `tendril page sync-template ${instance.slug} --std-modules`,
        });
      }
    } catch {
      // Missing external repo template or transient template error must never break status/start.
    }
  }
  return behind;
}

async function detectUpstreamPages(workspace, { checkUpstream = false, upstreamInspections = null, fetcher = globalThis.fetch } = {}) {
  if (Array.isArray(upstreamInspections)) {
    return upstreamInspections
      .filter(item => item && typeof item === 'object')
      .map(formatUpstreamEntry)
      .filter(Boolean);
  }
  if (!workspace?.root) return [];
  const pagesRoot = join(workspace.root, 'pages');
  if (!existsSync(pagesRoot)) return [];

  let slugs = [];
  try {
    slugs = (await readdir(pagesRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }

  const inspectionMap = upstreamInspections instanceof Map
    ? upstreamInspections
    : (upstreamInspections && typeof upstreamInspections === 'object' ? new Map(Object.entries(upstreamInspections)) : null);

  if (!checkUpstream && !inspectionMap) return [];

  let inspectUpstreamFn = null;
  let normalizeUpstreamSpecFn = null;
  if (checkUpstream) {
    try {
      const mod = await import('@tendriller/core/upstream');
      inspectUpstreamFn = mod.inspectUpstream;
      normalizeUpstreamSpecFn = mod.normalizeUpstreamSpec;
    } catch {
      return [];
    }
  }

  const results = [];
  for (const slug of slugs) {
    const manifest = await readJsonSafe(join(pagesRoot, slug, 'tendril.json'));
    const rawUpstream = manifest?.upstream || (manifest?.upstreamUrl ? { url: manifest.upstreamUrl } : null);
    if (!rawUpstream && !inspectionMap?.has(slug)) continue;

    let inspection = inspectionMap?.get(slug) ?? null;
    if (!inspection && checkUpstream && inspectUpstreamFn && rawUpstream) {
      try {
        const spec = normalizeUpstreamSpecFn ? normalizeUpstreamSpecFn(rawUpstream) : rawUpstream;
        inspection = await inspectUpstreamFn(null, { upstream: spec, fetcher });
      } catch {
        continue;
      }
    }
    if (!inspection) continue;
    const entry = formatUpstreamEntry({
      slug,
      url: rawUpstream?.url ?? inspection.url ?? null,
      ...inspection,
    });
    if (entry && (entry.status === 'diverged' || entry.status === 'behind' || entry.fastForwardEligible)) {
      results.push(entry);
    }
  }
  return results;
}

function formatUpstreamEntry(item) {
  const slug = typeof item.slug === 'string' && item.slug ? item.slug : null;
  if (!slug) return null;
  const status = typeof item.status === 'string' ? item.status : 'unknown';
  const fastForwardEligible = Boolean(item.fastForwardEligible);
  const ahead = Number.isFinite(item.ahead) ? item.ahead : 0;
  const behind = Number.isFinite(item.behind) ? item.behind : 0;
  const nextAction = item.nextAction ?? (
    status === 'diverged'
      ? `tendril source merge-upstream ${slug} --preview-branch upgrade-upstream --publish-preview`
      : fastForwardEligible || status === 'behind'
        ? `tendril source merge-upstream ${slug}`
        : `tendril source check-upstream ${slug}`
  );
  return {
    slug,
    url: typeof item.url === 'string' ? item.url : null,
    status,
    fastForwardEligible,
    ahead,
    behind,
    nextAction,
  };
}

/**
 * Collect structured upgrade advisories for a Tendriller workspace without throwing.
 */
export async function collectUpgradeAdvisories(workspace, {
  versions = null,
  catchup = null,
  broadcasts = null,
  health = undefined,
  clientUpgrades: explicitClientUpgrades = null,
  checkTemplates = true,
  checkUpstream = false,
  upstreamInspections = null,
  fetcher = globalThis.fetch,
} = {}) {
  const [chronologVersion, loadedHealth, activeBroadcasts, templatesBehind, upstreamPages] = await Promise.all([
    detectInstalledChronologVersion(workspace, versions),
    health !== undefined
      ? Promise.resolve(health)
      : readJsonSafe(workspace?.paths?.agent ? join(workspace.paths.agent, 'health.json') : null),
    readLocalBroadcastAdvisories(workspace, broadcasts),
    checkTemplates ? detectTemplatesBehind(workspace) : Promise.resolve([]),
    detectUpstreamPages(workspace, { checkUpstream, upstreamInspections, fetcher }),
  ]);

  const workspaceUpgrade = catchup?.stale
    ? {
        stale: true,
        reasons: Array.isArray(catchup.reasons) ? [...catchup.reasons] : [],
        installedCore: catchup.installedCore ?? null,
        hostCore: catchup.hostCore ?? null,
        nextAction: typeof catchup.nextAction === 'string' && catchup.nextAction
          ? catchup.nextAction
          : 'tendril workspace upgrade --kit <verified-first-app.tgz>',
      }
    : null;

  // Merge clientUpgradeRecommended advisories from health.json and explicit caller inputs.
  // Drop stale entries from health.json once the installed Chronolog version meets `minimum`.
  const clientUpgradeByPage = new Map();
  const rawHealthUpgrades = Array.isArray(loadedHealth?.clientUpgrades) ? loadedHealth.clientUpgrades : [];
  for (const item of [...rawHealthUpgrades, ...(Array.isArray(explicitClientUpgrades) ? explicitClientUpgrades : [])]) {
    const normalized = normalizeClientUpgrade(item);
    if (!normalized) continue;
    if (chronologVersion) {
      const cmp = compareSemver(chronologVersion, normalized.minimum);
      if (cmp !== null && cmp >= 0) continue;
    }
    clientUpgradeByPage.set(normalized.page, normalized);
  }
  const clientUpgrades = [...clientUpgradeByPage.values()].sort((a, b) => a.page.localeCompare(b.page));

  const actionableUpstream = upstreamPages.filter(
    item => item.status === 'diverged' || item.status === 'behind' || item.fastForwardEligible,
  );

  const actionSet = new Set();
  const addAction = value => {
    if (typeof value === 'string' && value.trim()) actionSet.add(value.trim());
  };

  if (workspaceUpgrade) {
    const hasConcreteNextAction = typeof catchup?.nextAction === 'string' && catchup.nextAction.trim().length > 0;
    const needsKitUpgrade = workspaceUpgrade.reasons.includes('composition_behind_host')
      || workspaceUpgrade.reasons.includes('lockfile_archive_mismatch')
      || workspaceUpgrade.reasons.includes('core_behind_host');
    addAction(hasConcreteNextAction ? workspaceUpgrade.nextAction : (needsKitUpgrade ? 'tendril workspace upgrade --kit <verified-first-app.tgz>' : workspaceUpgrade.nextAction));
  }
  if (clientUpgrades.length > 0) {
    addAction('tendril workspace upgrade --kit <verified-first-app.tgz>');
  }
  if (templatesBehind.length === 1) {
    addAction(templatesBehind[0].nextAction);
  } else if (templatesBehind.length > 1) {
    addAction('tendril page sync-template --std-modules');
  }
  for (const up of actionableUpstream) {
    addAction(up.nextAction);
  }
  for (const b of activeBroadcasts) {
    if (b.action) addAction(b.action);
  }

  const nextActions = [...actionSet];
  const parts = [];
  if (workspaceUpgrade) {
    parts.push(
      workspaceUpgrade.installedCore && workspaceUpgrade.hostCore
        ? `workspace ${workspaceUpgrade.installedCore} behind host ${workspaceUpgrade.hostCore}`
        : `workspace stale (${workspaceUpgrade.reasons.join(', ') || 'upgrade recommended'})`,
    );
  }
  if (clientUpgrades.length > 0) {
    const min = clientUpgrades.map(c => c.minimum).sort((a, b) => compareSemver(a, b) ?? a.localeCompare(b)).at(-1);
    parts.push(`${clientUpgrades.length} page${clientUpgrades.length === 1 ? '' : 's'} recommend Chronolog >= ${min}`);
  }
  if (templatesBehind.length > 0) {
    parts.push(`${templatesBehind.length} template instance${templatesBehind.length === 1 ? '' : 's'} behind`);
  }
  if (actionableUpstream.length > 0) {
    parts.push(`${actionableUpstream.length} upstream page${actionableUpstream.length === 1 ? '' : 's'} have updates`);
  }
  if (activeBroadcasts.length > 0) {
    parts.push(`${activeBroadcasts.length} host upgrade/security broadcast${activeBroadcasts.length === 1 ? '' : 's'}`);
  }

  const hasUpdates = parts.length > 0;
  const summary = hasUpdates
    ? `${parts.join('; ')}.${nextActions.length ? ` Next: ${nextActions[0]}` : ''}`
    : null;

  return {
    hasUpdates,
    chronologVersion,
    workspaceUpgrade,
    clientUpgrades,
    templatesBehind,
    upstreamPages: actionableUpstream,
    activeBroadcasts,
    nextActions,
    summary,
  };
}

/** Format a concise human/agent notice when updates are available (or null when current). */
export function formatUpgradeAdvisoriesNotice(advisories) {
  if (!advisories?.hasUpdates) return null;
  const lines = [`Upgrade advisories: ${advisories.summary}`];
  for (const action of advisories.nextActions ?? []) {
    lines.push(`  - ${action}`);
  }
  return lines.join('\n');
}
