/**
 * Proactive upgrade-advisory collector for Tendriller CLI commands and coding agents.
 *
 * Aggregates every local and cached sovereign release-channel upgrade signal into one
 * deterministic, non-throwing payload so agents are informed immediately on `tendril status`,
 * `tendril session start`, `tendril hub join`, and `tendril agent run`:
 *   1. Outer-shell workspace drift (`catchup`: core behind host, composition/archive mismatch, fallow).
 *   2. Template instance drift (`pages/<slug>/instance.json` digest behind local template).
 *   3. Upstream template/page divergence (`pages/<slug>/tendril.json` `upstream` entries).
 *   4. Quorum-verified Release Channel advisories and stale-channel notices cached locally
 *      after verification by `ChannelFollowerPool` (`.tendriller/agent/channel-advisories.json`).
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listInstances, loadTemplate } from './templates.mjs';
import { evaluateBroadcastMatch } from '@tendriller/core/broadcasts';
import { refreshReleaseAdvisories, sameAdvisorySource, workspaceReleaseChannel } from './release-channels.mjs';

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

/**
 * Read cached advisories and stale-channel notices written after verification
 * (`.tendriller/agent/channel-advisories.json`) without making any network requests.
 */
async function readChannelFollowerCache(workspace, { channelAdvisories, refreshChannel, versions, fetcher, signal }) {
  let raw = channelAdvisories;
  let source;
  try { source = workspaceReleaseChannel(workspace); } catch {
    return { advisories: [], staleChannels: [{ alias: 'release', viewName: 'channel/production', ageMs: 0, reason: 'release_channel_config' }] };
  }
  if (!raw && workspace?.paths?.agent) {
    if (source && refreshChannel) raw = await refreshReleaseAdvisories(workspace, { fetcher, signal }).catch(() => null);
    raw ??= await readJsonSafe(join(workspace.paths.agent, 'channel-advisories.json'));
    if (!source || !sameAdvisorySource(raw, source)) raw = null;
  }
  if (!raw || typeof raw !== 'object') return { advisories: [], staleChannels: [] };
  const ack = new Set(Array.isArray(raw.acknowledged) ? raw.acknowledged : []);
  const items = Array.isArray(raw.advisories) ? raw.advisories : (Array.isArray(raw) ? raw : []);
  const advisories = [];
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.revoked === true) continue;
    const id = String(item.id ?? '');
    if (!id || ack.has(id)) continue;
    const match = evaluateBroadcastMatch({ ...item, expires_at: item.expiresAtMs, audiences: item.audiences ?? ['agents', 'mcp'] },
      { audiences: ['agents', 'mcp'], versions });
    if (!match.matched) continue;
    const isRelevant = item.kind === 'upgrade'
      || item.kind === 'security'
      || item.severity === 'critical'
      || item.severity === 'warning';
    if (!isRelevant) continue;
    advisories.push({
      id,
      kind: String(item.kind ?? 'upgrade'),
      severity: String(item.severity ?? 'info'),
      title: String(item.title ?? item.summary ?? id),
      action: typeof item.action === 'string' && item.action.trim() ? item.action.trim() : null,
      channel: typeof item.channel === 'string' ? item.channel : 'channel/production',
    });
  }
  const staleChannels = Array.isArray(raw.staleChannels)
    ? raw.staleChannels
        .filter(s => s && typeof s === 'object' && typeof s.alias === 'string')
        .map(s => ({
          alias: s.alias,
          viewName: typeof s.viewName === 'string' ? s.viewName : 'channel/production',
          ageMs: Number.isFinite(s.ageMs) ? s.ageMs : 0,
          nextAction: 'tendril status',
        }))
    : [];
  const cadence = source?.expectedCadenceMs ?? raw.source?.expectedCadenceMs;
  const ageMs = Number.isSafeInteger(raw.cut?.cutTimeMs) ? Math.max(0, Date.now() - raw.cut.cutTimeMs) : 0;
  if (Number.isFinite(cadence) && ageMs > cadence && staleChannels.length === 0) {
    staleChannels.push({ alias: 'release', viewName: raw.source?.viewName ?? 'channel/production', ageMs, nextAction: 'tendril status' });
  }
  return { advisories, staleChannels };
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
 * Collect structured sovereign upgrade advisories for a Tendriller workspace without throwing.
 */
export async function collectUpgradeAdvisories(workspace, {
  versions = null,
  catchup = null,
  channelAdvisories = null,
  refreshChannel = false,
  signal,
  checkTemplates = true,
  checkUpstream = false,
  upstreamInspections = null,
  fetcher = globalThis.fetch,
} = {}) {
  const chronologVersion = await detectInstalledChronologVersion(workspace, versions);
  const [channelCache, templatesBehind, upstreamPages] = await Promise.all([
    readChannelFollowerCache(workspace, { channelAdvisories, refreshChannel, versions: { ...versions, chronolog: chronologVersion }, fetcher, signal }),
    checkTemplates ? detectTemplatesBehind(workspace) : Promise.resolve([]),
    detectUpstreamPages(workspace, { checkUpstream, upstreamInspections, fetcher }),
  ]);

  const advisories = channelCache.advisories;
  const staleChannels = channelCache.staleChannels;

  const workspaceUpgrade = catchup?.stale
    ? {
        stale: true,
        reasons: Array.isArray(catchup.reasons) ? [...catchup.reasons] : [],
        installedCore: catchup.installedCore ?? null,
        hostCore: catchup.hostCore ?? null,
        nextAction: typeof catchup.nextAction === 'string' && catchup.nextAction
          ? catchup.nextAction
          : 'tendril workspace upgrade',
      }
    : null;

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
      || workspaceUpgrade.reasons.includes('composition_missing')
      || workspaceUpgrade.reasons.includes('lockfile_archive_mismatch')
      || workspaceUpgrade.reasons.includes('core_behind_host');
    addAction(hasConcreteNextAction ? workspaceUpgrade.nextAction : (needsKitUpgrade ? 'tendril workspace upgrade' : workspaceUpgrade.nextAction));
  }
  if (templatesBehind.length === 1) {
    addAction(templatesBehind[0].nextAction);
  } else if (templatesBehind.length > 1) {
    addAction('tendril page sync-template --std-modules');
  }
  for (const up of actionableUpstream) {
    addAction(up.nextAction);
  }
  for (const adv of advisories) {
    if (adv.action) addAction(adv.action);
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
  if (templatesBehind.length > 0) {
    parts.push(`${templatesBehind.length} template instance${templatesBehind.length === 1 ? '' : 's'} behind`);
  }
  if (actionableUpstream.length > 0) {
    parts.push(`${actionableUpstream.length} upstream page${actionableUpstream.length === 1 ? '' : 's'} have updates`);
  }
  if (advisories.length > 0) {
    parts.push(`${advisories.length} release-channel upgrade/security advisor${advisories.length === 1 ? 'y' : 'ies'}`);
  }
  if (staleChannels.length > 0) {
    parts.push(`${staleChannels.length} stale release channel${staleChannels.length === 1 ? '' : 's'} (no recent verified cut)`);
  }

  const hasUpdates = parts.length > 0;
  const summary = hasUpdates
    ? `${parts.join('; ')}.${nextActions.length ? ` Next: ${nextActions[0]}` : ''}`
    : null;

  return {
    hasUpdates,
    chronologVersion,
    workspaceUpgrade,
    templatesBehind,
    upstreamPages: actionableUpstream,
    advisories,
    staleChannels,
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
