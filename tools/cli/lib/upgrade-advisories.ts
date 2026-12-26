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
import { evaluateBroadcastMatch } from '@tendriller/core/broadcasts';
import type { BroadcastAudience, ClientVersions } from '@tendriller/core/broadcasts';
import type { inspectUpstream, normalizeUpstreamSpec } from '@tendriller/core/upstream';
import { readReleaseAdvisoryCache, refreshReleaseAdvisories, workspaceReleaseChannel } from './release-channels.ts';
import type { AdvisoryCache, ChannelWorkspace } from './release-channels.ts';
import { instanceOutdated, listInstances, loadTemplate, workspaceRuntime } from './template-registry.ts';
import type { Catchup, Workspace } from './workspace.ts';

/** A channel advisory's leaf, as far as it is read. `id` is checked first. */
export interface ChannelItem {
  id: string;
  expiresAtMs?: number;
  audiences?: BroadcastAudience[];
  seq?: unknown;
  kind?: unknown;
  severity?: unknown;
  title?: unknown;
  summary?: unknown;
  body?: unknown;
  docsPath?: unknown;
  action?: unknown;
  channel?: string;
  revoked?: unknown;
}

/** What is known of a page's upstream; checked field by field. */
export interface UpstreamReport {
  slug?: unknown;
  url?: unknown;
  status?: unknown;
  fastForwardEligible?: unknown;
  ahead?: unknown;
  behind?: unknown;
  nextAction?: string;
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  if (!filePath) return null;
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function detectInstalledChronologVersion(
  workspace: { root?: string } | null | undefined,
  versions: ClientVersions | null | undefined,
): Promise<string | null> {
  const fromVersions = versions?.chronolog ?? versions?.packages?.['@chronolog/peer-session'] ?? null;
  if (typeof fromVersions === 'string' && fromVersions) return fromVersions;
  if (!workspace?.root) return null;
  const pkg = await readJsonSafe(join(workspace.root, 'node_modules/@chronolog/peer-session/package.json'));
  return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
}

/** Read release advisories and their cut separately from the service-signed host feed. */
export async function workspaceReleaseAdvisories(
  workspace: ChannelWorkspace | null | undefined,
  { channelAdvisories, refreshChannel = false, versions, fetcher, signal, audiences = ['agents', 'mcp'], now = Date.now() }: {
    channelAdvisories?: AdvisoryCache | null;
    refreshChannel?: boolean;
    versions?: ClientVersions;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    audiences?: BroadcastAudience[];
    now?: number;
  } = {},
) {
  let source;
  try { source = workspaceReleaseChannel(workspace); } catch {
    return { scope: 'release-channel', source: null, cut: null, active: [], all: [], stale: true,
      staleChannels: [{ alias: 'release', viewName: 'channel/production', ageMs: 0, reason: 'release_channel_config' }] };
  }
  if (!source && !channelAdvisories) return null;
  let cache = channelAdvisories;
  if (!cache && source && refreshChannel) cache = await refreshReleaseAdvisories(workspace, { fetcher, signal, now }).catch(() => null);
  cache ??= await readReleaseAdvisoryCache(workspace, source);
  const acknowledgedIds = new Set(Array.isArray(cache?.acknowledged) ? cache.acknowledged : []);
  const authKind = cache?.cut?.authKind;
  const provenance = authKind === 'quorum' ? 'channel-quorum' : authKind === 'observation' ? 'channel-observation' : 'release-channel';
  const all = [];
  for (const item of (Array.isArray(cache?.advisories) ? cache.advisories : []) as ChannelItem[]) {
    if (typeof item?.id !== 'string' || Number.isFinite(item.expiresAtMs) && (item.expiresAtMs as number) <= now) continue;
    const match = evaluateBroadcastMatch(
      ({ ...item, audiences: item.audiences ?? ['agents', 'mcp'] } as unknown) as Parameters<typeof evaluateBroadcastMatch>[0],
      { audiences, versions, now },
    );
    all.push({
      id: item.id,
      provenance,
      seq: item.seq ?? null,
      kind: String(item.kind ?? 'upgrade'),
      severity: String(item.severity ?? 'info'),
      title: String(item.title ?? item.summary ?? item.id),
      summary: typeof item.summary === 'string' ? item.summary : '',
      body: typeof item.body === 'string' ? item.body : '',
      docsPath: typeof item.docsPath === 'string' ? item.docsPath : null,
      action: typeof item.action === 'string' && item.action.trim() ? item.action.trim() : null,
      channel: cache?.source?.viewName ?? item.channel ?? 'channel/production',
      expiresAtMs: item.expiresAtMs ?? null,
      matched: match.matched,
      acknowledged: acknowledgedIds.has(item.id),
      revoked: item.revoked === true,
    });
  }
  const staleChannels: { alias: string; viewName: string; ageMs: number; reason?: string; nextAction: string }[] = Array.isArray(cache?.staleChannels)
    ? cache.staleChannels.filter(item => typeof item?.alias === 'string').map(item => ({ ...item, nextAction: 'tendril status' }))
    : [];
  const cadence = source?.expectedCadenceMs ?? cache?.source?.expectedCadenceMs;
  const ageMs = Number.isSafeInteger(cache?.cut?.cutTimeMs) ? Math.max(0, now - (cache?.cut as { cutTimeMs: number }).cutTimeMs) : 0;
  if (Number.isFinite(cadence) && ageMs > (cadence as number) && staleChannels.length === 0) {
    staleChannels.push({ alias: 'release', viewName: cache?.source?.viewName ?? 'channel/production', ageMs, nextAction: 'tendril status' });
  }
  return {
    scope: 'release-channel',
    source: cache?.source ?? (source ? { logId: source.logId, viewName: source.viewName ?? 'channel/production', authPolicy: source.authPolicy ?? 'quorum' } : null),
    cut: cache?.cut ?? null,
    all,
    stale: staleChannels.length > 0,
    active: all.filter(item => item.matched && !item.acknowledged && !item.revoked),
    staleChannels,
  };
}

async function detectTemplatesBehind(workspace: { root?: string } | null | undefined) {
  if (!workspace?.root || !existsSync(join(workspace.root, 'pages'))) return [];
  let instances: Awaited<ReturnType<typeof listInstances>> = [];
  try {
    instances = await listInstances(workspace.root);
  } catch {
    return [];
  }
  const behind: { slug: string; template: string; from: string | null; to: string | null; nextAction: string }[] = [];
  const runtime = await workspaceRuntime(workspace.root).catch(() => undefined);
  for (const instance of instances) {
    try {
      const template = await loadTemplate(workspace.root, instance.template, {
        repoRoot: instance.templateRepo ?? instance.session?.repo ?? undefined,
      });
      if (instanceOutdated(instance, template, runtime)) {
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

/**
 * `upstreamInspections`: inspections already made: a list, or one per slug.
 */
async function detectUpstreamPages(
  workspace: { root?: string } | null | undefined,
  { checkUpstream = false, upstreamInspections = null, fetcher = globalThis.fetch }: {
    checkUpstream?: boolean;
    upstreamInspections?: unknown;
    fetcher?: typeof fetch;
  } = {},
) {
  if (Array.isArray(upstreamInspections)) {
    return (upstreamInspections as UpstreamReport[])
      .filter(item => item && typeof item === 'object')
      .map(formatUpstreamEntry)
      .filter((entry): entry is NonNullable<ReturnType<typeof formatUpstreamEntry>> => entry !== null);
  }
  if (!workspace?.root) return [];
  const pagesRoot = join(workspace.root, 'pages');
  if (!existsSync(pagesRoot)) return [];

  let slugs: string[] = [];
  try {
    slugs = (await readdir(pagesRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }

  const inspectionMap = (upstreamInspections instanceof Map
    ? upstreamInspections
    : (upstreamInspections && typeof upstreamInspections === 'object' ? new Map(Object.entries(upstreamInspections)) : null)) as Map<string, UpstreamReport> | null;

  if (!checkUpstream && !inspectionMap) return [];

  let inspectUpstreamFn: typeof inspectUpstream | null = null;
  let normalizeUpstreamSpecFn: typeof normalizeUpstreamSpec | null = null;
  if (checkUpstream) {
    try {
      const mod = await import('@tendriller/core/upstream');
      inspectUpstreamFn = mod.inspectUpstream;
      normalizeUpstreamSpecFn = mod.normalizeUpstreamSpec;
    } catch {
      return [];
    }
  }

  const results: NonNullable<ReturnType<typeof formatUpstreamEntry>>[] = [];
  for (const slug of slugs) {
    const manifest = await readJsonSafe(join(pagesRoot, slug, 'tendril.json'));
    const rawUpstream = ((Array.isArray(manifest?.upstream) ? null : manifest?.upstream) || (manifest?.upstreamUrl ? { url: manifest.upstreamUrl } : null)) as { url?: unknown } | null;
    if (!rawUpstream && !inspectionMap?.has(slug)) continue;

    let inspection = inspectionMap?.get(slug) ?? null;
    if (!inspection && checkUpstream && inspectUpstreamFn && rawUpstream) {
      try {
        const spec = normalizeUpstreamSpecFn ? normalizeUpstreamSpecFn(rawUpstream) : rawUpstream;
        inspection = (await inspectUpstreamFn(null, { upstream: spec, fetcher })) as UpstreamReport;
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

function formatUpstreamEntry(item: UpstreamReport) {
  const slug = typeof item.slug === 'string' && item.slug ? item.slug : null;
  if (!slug) return null;
  const status = typeof item.status === 'string' ? item.status : 'unknown';
  const fastForwardEligible = Boolean(item.fastForwardEligible);
  const ahead = Number.isFinite(item.ahead) ? (item.ahead as number) : 0;
  const behind = Number.isFinite(item.behind) ? (item.behind as number) : 0;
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

export interface CollectUpgradeAdvisoriesOptions {
  versions?: ClientVersions | null;
  catchup?: Partial<Catchup> | null;
  channelAdvisories?: AdvisoryCache | null;
  refreshChannel?: boolean;
  signal?: AbortSignal;
  checkTemplates?: boolean;
  checkUpstream?: boolean;
  upstreamInspections?: unknown;
  fetcher?: typeof fetch;
}

/** Collect structured sovereign upgrade advisories for a Tendriller workspace without throwing. */
export async function collectUpgradeAdvisories(
  workspace: Workspace,
  {
    versions = null,
    catchup = null,
    channelAdvisories = null,
    refreshChannel = false,
    signal,
    checkTemplates = true,
    checkUpstream = false,
    upstreamInspections = null,
    fetcher = globalThis.fetch,
  }: CollectUpgradeAdvisoriesOptions = {},
) {
  const chronologVersion = await detectInstalledChronologVersion(workspace, versions);
  const [channelCache, templatesBehind, upstreamPages] = await Promise.all([
    workspaceReleaseAdvisories(workspace, {
      channelAdvisories,
      refreshChannel,
      versions: { ...versions, ...(chronologVersion ? { chronolog: chronologVersion } : {}) },
      fetcher,
      signal,
    }),
    checkTemplates ? detectTemplatesBehind(workspace) : Promise.resolve([]),
    detectUpstreamPages(workspace, { checkUpstream, upstreamInspections, fetcher }),
  ]);

  const advisories = (channelCache?.active ?? [])
    .filter(item => item.kind === 'upgrade' || item.kind === 'security' || item.severity === 'critical' || item.severity === 'warning')
    .map(({ id, kind, severity, title, action, channel }) => ({ id, kind, severity, title, action, channel }));
  const staleChannels = channelCache?.staleChannels ?? [];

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

  const actionSet = new Set<string>();
  const addAction = (value: unknown): void => {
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
  const onlyTemplate = templatesBehind[0];
  if (templatesBehind.length === 1 && onlyTemplate) {
    addAction(onlyTemplate.nextAction);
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
  const parts: string[] = [];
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
export function formatUpgradeAdvisoriesNotice(
  advisories: { hasUpdates?: boolean; summary?: string | null; nextActions?: string[] } | null | undefined,
): string | null {
  if (!advisories?.hasUpdates) return null;
  const lines = [`Upgrade advisories: ${advisories.summary}`];
  for (const action of advisories.nextActions ?? []) {
    lines.push(`  - ${action}`);
  }
  return lines.join('\n');
}
