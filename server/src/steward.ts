import { releaseChannelSource } from './descriptor';
import { HOME_SETUP_FORMAT, HOME_SETUP_KEY, type HomeSetup } from '../../contract/home-setup.mjs';
/**
 * Home provisioning: reserve Personal or Organization Home setup shells with zero local CLI
 * (`provisionHomeWithSteward`). Only the owner's browser opens Home's page log; the host never
 * holds its keys.
 */
import type { JsonValue } from '@chronolog/peer-session';
import { addActivity } from './activity';
import { selectedApplication } from './application';
import { getAccountEntitlements } from './billing/entitlements';
import { pageLogId } from './log-service';
import type { Env } from './env';
import { createVersion, storeContents, takeHeldContent, type VersionFile } from './files';
import { GROUP_ID_RE } from './groups/org-groups';
import { getAccountHomes, setHomeTendril, type AccountHomes } from './home-tendrils';
import { hostAttestationKey, requireHostAttestationIdentity } from './host-attestation';
import { HttpError, json, readJson } from './http';
import { createOwnerPage } from './owner-pages';
import { releaseBlobRef, releaseTreeRoot, setVersionTreeRoot } from './release-tree';
import { semanticPageSubdomain, setPageSubdomain } from './subdomains';
import type { Tendril } from './tendril';
import { registerDefaultUpstreamWatch } from './upstream-hints';
import { publicBase } from './urls';

interface HomeBundleManifest {
  readonly format: string;
  readonly version?: string;
  readonly sourceCommit?: string;
  readonly bundleHash?: string;
  readonly treeRoot: string;
  readonly entry: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly type: string; readonly size: number; readonly sha256: string; readonly blobRef: string }>;
  readonly definition: string;
}

interface HomeBundleDefinition {
  readonly imports: Record<string, string>;
  readonly topics: Record<string, { readonly module: string; readonly export?: string; readonly initialState?: JsonValue }>;
  readonly groups?: Record<string, unknown>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HEADERS = { 'Cache-Control': 'private, no-store' };

const blob = (bytes: Uint8Array): ArrayBuffer => {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out.buffer;
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}


/**
 * Internal DO bootstrap (`POST https://tendril.internal/steward/bootstrap`):
 * loads the compiled Home bundle directly from `t.env.ASSETS` (zero base64 JSON over Worker→DO),
 * stores the public setup shell in R2. The owner browser creates and signs the authority
 * genesis initialization; the host never creates controller or epoch keys.
 */
export async function bootstrapStewardPage(t: Tendril, req: Request): Promise<Response> {
  const body = await readJson(req, 16 * 1024) as {
    accountId?: string;
    name?: string;
    scope?: string;
    org?: string | null;
    teamId?: string;
    teamSlug?: string;
    defaultParanoid?: boolean;
  };
  const accountId = typeof body.accountId === 'string' ? body.accountId : t.db.get<string | null>('owner_account', null);
  if (!accountId || accountId !== t.db.get<string | null>('owner_account', null)) throw new HttpError(400, 'missing_owner');
  if (pageLogId(t) !== null) throw new HttpError(409, 'application_initialized');

  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : 'My Home';
  const scope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'account';
  const org = typeof body.org === 'string' && body.org.trim() ? body.org.trim() : null;
  await requireHostAttestationIdentity(t.env);
  const hostKey = hostAttestationKey(t.env);
  if (!hostKey) throw new HttpError(503, 'attestation_unconfigured');

  let releaseChannel;
  try { releaseChannel = releaseChannelSource(t.env); }
  catch { throw new HttpError(503, 'release_channel_unconfigured', 'Official release channels require a valid pinned log ID and RPC URL.'); }

  // 1. Read compiled Home bundle directly from t.env.ASSETS inside the DO (raw binary, zero base64).
  const baseOrigin = publicBase(t.env);
  const manifestBytes = await readAssetBytes(t.env, baseOrigin, '/_tendril/home-bundle/manifest.json');
  const manifest = JSON.parse(decoder.decode(manifestBytes)) as HomeBundleManifest;
  const tree = Object.fromEntries(manifest.files.map(item => [item.path, item.blobRef]));
  if (manifest.files.some(item => !/^cas:sha256-[a-f0-9]{64}$/u.test(item.blobRef)) ||
      releaseTreeRoot(tree) !== manifest.treeRoot) throw new HttpError(503, 'home_bundle_mismatch');
  const [defBytes, ent] = await Promise.all([
    readAssetBytes(t.env, baseOrigin, `/_tendril/home-bundle/${manifest.definition}`),
    getAccountEntitlements(t.env, accountId, t.now()).catch(() => null),
  ]);
  const definition = JSON.parse(decoder.decode(defBytes)) as HomeBundleDefinition;

  const appId = selectedApplication(t).id;
  const organization = !!org || (typeof body.teamId === 'string' && body.teamId.length > 0);
  const homeSetup: HomeSetup = {format:HOME_SETUP_FORMAT,kind:organization?'organization':'personal',scope:organization?scope:'account',pageId:t.tid,applicationId:appId,...(org?{organizationGroup:scope}:{})};
  if (organization && !/^[a-z][a-z0-9-]*:[^\s:]{1,253}$/u.test(scope)) throw new HttpError(400,'home_scope_invalid');
  if (org && !GROUP_ID_RE.test(scope)) throw new HttpError(400,'home_scope_invalid');
  const pageUrlValue = t.mainPageUrl();
  const pageLimit = ent?.quotas.pageStorageBytes;
  const versionMap = new Map<string, VersionFile>();
  const entries: Record<string, string> = Object.create(null);

  // The host ships these immutable assets under `service:home`, exempt from user storage
  // quotas (only personalized HTML/config count against the account).
  const principal = 'service:home';
  const assets = manifest.files.filter(file => file.path !== 'index.html');
  const indexItem = manifest.files.find(file => file.path === 'index.html');
  if (!indexItem) throw new HttpError(503, 'home_bundle_mismatch');
  const missing = new Set(await takeHeldContent(t, assets.map(file => file.sha256), { pageLimit, principal }));
  const missingAssets: HomeBundleManifest['files'][number][] = [];
  for (const item of assets) {
    if (missing.has(item.sha256)) {
      missingAssets.push(item);
    } else {
      versionMap.set(item.path, { path: item.path, hash: item.sha256, type: item.type, size: item.size });
      entries[item.path] = item.blobRef;
    }
  }

  let bootHintsJson: string | undefined;
  // Batch missing immutable Home assets into `storeContents` calls (up to 90 files / 8 MiB per
  // batch, matching D1's `IN_CHUNK`) instead of per-file `storeContent` calls.
  if (missingAssets.length > 0) {
    missingAssets.sort((a, b) => b.size - a.size);
    const ASSET_BATCH_MAX_FILES = 90;
    const ASSET_BATCH_MAX_BYTES = 8 * 1024 * 1024;
    for (let i = 0; i < missingAssets.length;) {
      const batch: HomeBundleManifest['files'][number][] = [];
      let batchBytes = 0;
      while (i < missingAssets.length && batch.length < ASSET_BATCH_MAX_FILES && (batch.length === 0 || batchBytes + missingAssets[i]!.size <= ASSET_BATCH_MAX_BYTES)) {
        const item = missingAssets[i++]!;
        batch.push(item);
        batchBytes += item.size;
      }
      const loaded = new Array<Uint8Array>(batch.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(6, batch.length) }, async () => {
        for (let idx; (idx = next++) < batch.length;) {
          loaded[idx] = await readAssetBytes(t.env, baseOrigin, `/_tendril/home-bundle/${batch[idx]!.path}`);
        }
      }));
      const storedBatch = await storeContents(
        t,
        batch.map((item, idx) => ({ body: blob(loaded[idx]!), type: item.type })),
        { pageLimit, principal, rewrite: false },
      );
      for (let idx = 0; idx < batch.length; idx++) {
        const item = batch[idx]!;
        const stored = storedBatch[idx]!;
        if (stored.hash !== item.sha256 || stored.size !== item.size) throw new HttpError(503, 'home_bundle_mismatch');
        if (item.path === 'tendriller-boot.json') bootHintsJson = decoder.decode(loaded[idx]!);
        versionMap.set(item.path, { path: item.path, hash: stored.hash, type: item.type, size: stored.size });
        entries[item.path] = item.blobRef;
      }
    }
  }

  const upstreamSpec = {
    name: 'official-home',
    kind: 'home-bundle',
    url: `${baseOrigin}/_tendril/home-bundle/manifest.json`,
    ...(releaseChannel ? { releaseChannel, releaseKey: 'template/home' } : {}),
    ...(manifest.version ? { version: manifest.version } : {}),
    ...(manifest.sourceCommit ? { sourceCommit: manifest.sourceCommit } : {}),
    ...(manifest.bundleHash ? { bundleHash: manifest.bundleHash } : {}),
    policy: 'prompt',
  };

  const configObj: Record<string, unknown> = {
    applicationId: appId,
    page_url: pageUrlValue,
    serviceOrigin: baseOrigin,
    params: {
      title: name,
      scope,
      ...(typeof body.teamId === 'string' && body.teamId ? { teamId: body.teamId } : {}),
      ...(typeof body.teamSlug === 'string' && body.teamSlug ? { teamSlug: body.teamSlug } : {}),
      upstream: upstreamSpec,
    },
    homeSetup,
    ...(definition.groups ? { groups: organization ? {
      ...definition.groups,
      access: { ...(definition.groups.access as Record<string, unknown>), members: ['role:admin'], agents: false },
    } : definition.groups } : {}),
  };
  const [rawIndexBytes, rawHintsBytes] = await Promise.all([
    readAssetBytes(t.env, baseOrigin, '/_tendril/home-bundle/index.html'),
    bootHintsJson === undefined && versionMap.has('tendriller-boot.json')
      ? readAssetBytes(t.env, baseOrigin, '/_tendril/home-bundle/tendriller-boot.json').catch(() => null)
      : Promise.resolve(null),
  ]);
  if (rawHintsBytes) bootHintsJson = decoder.decode(rawHintsBytes);
  const entryHtml = decoder.decode(rawIndexBytes)
    .replaceAll('{{title}}', escapeHtml(name))
    .replaceAll('{{serviceOrigin}}', escapeHtml(baseOrigin));
  const indexBytes = encoder.encode(entryHtml);
  const configBytes = encoder.encode(JSON.stringify(configObj, null, 2) + '\n');
  // Store personalized index.html + configuration.json in one batched D1/R2 call.
  const [storedIndex, storedConfig] = await storeContents(
    t,
    [
      { body: blob(indexBytes), type: indexItem.type },
      { body: blob(configBytes), type: 'application/json' },
    ],
    { pageLimit, rewrite: false },
  );
  versionMap.set('index.html', { path: 'index.html', hash: storedIndex!.hash, type: indexItem.type, size: storedIndex!.size });
  entries['index.html'] = releaseBlobRef(indexBytes);
  versionMap.set('configuration.json', { path: 'configuration.json', hash: storedConfig!.hash, type: 'application/json', size: storedConfig!.size });
  entries['configuration.json'] = releaseBlobRef(configBytes);

  const computedTreeRoot = releaseTreeRoot(entries);
  let version = 0;
  if (pageLogId(t) !== null) throw new HttpError(409, 'application_initialized');
  const reserved = t.db.get<HomeSetup | null>(HOME_SETUP_KEY, null);
  if (reserved && JSON.stringify(reserved) !== JSON.stringify(homeSetup)) throw new HttpError(409, 'home_setup_conflict');
  if (reserved && t.db.get<number>('current', 0) > 0) version = t.db.get<number>('current', 0);
  else await createVersion(t, versionMap, null, `owner:${accountId}`, {
    entry: 'index.html',
    entryHtml,
    ...(bootHintsJson !== undefined ? { bootHintsJson } : {}),
    ...(ent ? { versionRetention: ent.quotas.versionRetention } : {}),
    beforeCommit: async () => {},
    commit: v => {
      version = v;
      setVersionTreeRoot(t, v, computedTreeRoot);
      t.db.set(HOME_SETUP_KEY, homeSetup);
      addActivity(t, { kind: 'home_setup_reserved', summary: "Home setup reserved; waiting for its owner device to open the page log", by: `owner:${accountId}` });
    },
  });

  // Upstream watches are hints; never register them when the account defaults to Paranoid Mode.
  const acctParanoid = typeof body.defaultParanoid === 'boolean'
    ? body.defaultParanoid
    : (t.env.ACCOUNTS
      ? await t.env.ACCOUNTS.prepare('SELECT default_paranoid FROM accounts WHERE id = ?')
          .bind(accountId).first<{ default_paranoid: number }>().then(r => r?.default_paranoid === 1, () => false)
      : false);
  if (!acctParanoid) {
    await registerDefaultUpstreamWatch(t, {
      id: 'upstream',
      url: upstreamSpec.url,
      logId: 'logId' in upstreamSpec && typeof upstreamSpec.logId === 'string' ? upstreamSpec.logId : null,
      branch: 'main',
      baseTreeRoot: computedTreeRoot,
      baseBundleHash: manifest.bundleHash ?? null,
    }).catch(() => {});
  }

  return json({
    id: t.tid,
    version,
    logId: null,
    treeRoot: computedTreeRoot,
    homeSetup,
    open_url: t.mainOpenUrl(),
    bare_url: t.barePageUrl(),
  }, 201);
}

async function readAssetBytes(env: Env, origin: string, path: string): Promise<Uint8Array> {
  const res = await env.ASSETS.fetch(new Request(new URL(path, origin).href, { method: 'GET' }));
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(503, 'home_bundle_unavailable', `Built Home bundle asset missing: ${path}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

const provisionInFlight = new Map<string, Promise<{
  id: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  home: AccountHomes;
}>>();

/**
 * Allocate, publish a setup shell, and designate a Personal or Organization Home.
 * Its owner browser establishes native controller authority — zero CLI required.
 * Single-flight per `(accountId, org)` prevents double-click / concurrent-tab duplicate Homes.
 */
export async function provisionHomeWithSteward(
  env: Env,
  options: { accountId: string; name?: string; org?: string | null; replaceExisting?: boolean; skipExistingCheck?: boolean },
): Promise<{
  id: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  home: AccountHomes;
}> {
  const org = options.org?.trim() || null;
  const key = `${options.accountId}:${org ?? 'account'}`;
  const active = provisionInFlight.get(key);
  if (active) return active;

  const task = provisionHomeWithStewardInner(env, { ...options, org }).finally(() => {
    if (provisionInFlight.get(key) === task) provisionInFlight.delete(key);
  });
  provisionInFlight.set(key, task);
  return task;
}

async function provisionHomeWithStewardInner(
  env: Env,
  options: { accountId: string; name?: string; org: string | null; replaceExisting?: boolean; skipExistingCheck?: boolean },
): Promise<{
  id: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  home: AccountHomes;
}> {
  const org = options.org;

  let resolvedOrgScope: string | null = null;
  if (org) {
    const { resolveOrgScope } = await import('./home-tendrils');
    const resolved = await resolveOrgScope(env, options.accountId, org);
    const manager = await env.ACCOUNTS.prepare('SELECT 1 FROM org_home_managers WHERE scope_id = ? AND account_id = ?')
      .bind(resolved.scope, options.accountId).first();
    if (!manager) throw new HttpError(403, 'org_home_manager_required', 'Organization Home management requires delegation.');
    resolvedOrgScope = resolved.scope;
  }

  if (!options.replaceExisting && !options.skipExistingCheck) {
    const existingHomes = await getAccountHomes(env, options.accountId).catch(() => ({ account: null, orgs: [] }));
    const existing = resolvedOrgScope
      ? existingHomes.orgs.find(o => o.scope === resolvedOrgScope) ?? null
      : existingHomes.account;
    if (existing) {
      const summaryRes = await env.TENDRIL.get(env.TENDRIL.idFromName(existing.id)).fetch(new Request('https://tendril.internal/account/summary', {
        headers: { 'x-account-id': options.accountId },
      })).catch(() => null);
      const summary = summaryRes?.ok ? await summaryRes.json() as { open_url?: string; bare_url?: string } : null;
      return {
        id: existing.id,
        name: existing.name || (resolvedOrgScope ? `${resolvedOrgScope.split(':').pop()} Home` : 'My Home'),
        page_url: summary?.bare_url ?? existing.bare_url,
        open_url: summary?.open_url ?? existing.bare_url,
        bare_url: summary?.bare_url ?? existing.bare_url,
        home: existingHomes,
      };
    }
  }

  const title = (options.name?.trim() || (org ? `${org.split(':').pop()} Home` : 'My Home')).slice(0, 80);
  const created = await createOwnerPage(env, options.accountId, {
    name: title,
    icon: '🏠',
    theme_color: '#165c43',
    activitySummary: org ? `Reserved ${org} Home for owner controller setup` : 'Reserved Personal Home for owner controller setup',
  });

  const subCandidate = semanticPageSubdomain(org ? `home-${org.split(':').pop()}` : 'home', created.id, env);
  if (subCandidate) {
    await setPageSubdomain(env, options.accountId, created.id, subCandidate, `owner:${options.accountId}`).catch(() => null);
  }

  const bootRes = await env.TENDRIL.get(env.TENDRIL.idFromName(created.id)).fetch(new Request('https://tendril.internal/steward/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: options.accountId, name: title, scope: resolvedOrgScope ?? 'account', org }),
  }));
  if (!bootRes.ok) {
    const err = await bootRes.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(bootRes.status, err?.error?.code ?? 'steward_bootstrap_failed', err?.error?.message ?? 'Could not bootstrap Home Tendril.');
  }
  const boot = await bootRes.json() as { open_url?: string; bare_url?: string };
  const home = await setHomeTendril(env, { accountId: options.accountId, agentId: null, pageId: created.id, org });
  const targetEntry = org ? home.orgs.find(o => o.id === created.id) : home.account;
  const bareUrl = boot.bare_url ?? targetEntry?.bare_url ?? created.page_url;
  const openUrl = boot.open_url ?? created.open_url ?? bareUrl;
  return {
    id: created.id,
    name: title,
    page_url: bareUrl,
    open_url: openUrl,
    bare_url: bareUrl,
    home,
  };
}

/** Resolve an existing Personal Home without allocating pages or waking its DO when D1 has a fresh summary. */
export async function resolvePersonalHome(env: Env, accountId: string): Promise<string | null> {
  const homes = await getAccountHomes(env, accountId);
  if (homes.account) {
    // Prefer the synced D1 index row so `/home` navigation does not wake the Home DO + R2 on every visit.
    if (env.ACCOUNTS) {
      const row = await env.ACCOUNTS.prepare(
        "SELECT state, held, host_data_deleted_at, summary_json, summary_synced_at FROM tendrils WHERE id = ? AND owner_account = ?",
      ).bind(homes.account.id, accountId).first<{
        state: string;
        held: number;
        host_data_deleted_at: number | null;
        summary_json: string | null;
        summary_synced_at: number | null;
      }>().catch(() => null);
      if (row) {
        if (row.held) return '/dashboard/recovery?reason=held';
        if (row.state === 'archived' || row.host_data_deleted_at !== null) return '/dashboard/recovery?reason=archived';
        if (row.summary_synced_at !== null && row.summary_json) {
          try {
            const parsed = JSON.parse(row.summary_json) as { open_url?: string; held?: boolean; lifecycle?: string };
            if (parsed.held) return '/dashboard/recovery?reason=held';
            if (parsed.lifecycle === 'archived' || parsed.lifecycle === 'host_data_deleted') return '/dashboard/recovery?reason=archived';
            return parsed.open_url || homes.account.bare_url;
          } catch { /* fall through to DO summary */ }
        }
      }
    }
    const summaryRes = await env.TENDRIL.get(env.TENDRIL.idFromName(homes.account.id)).fetch(new Request('https://tendril.internal/account/summary', {
      headers: { 'x-account-id': accountId },
      signal: AbortSignal.timeout(2500),
    })).catch(() => null);
    const summary = summaryRes?.ok
      ? await summaryRes.json() as { open_url?: string; bare_url?: string; held?: boolean; lifecycle?: string }
      : null;
    if (!summary) return '/dashboard/recovery?reason=unavailable';
    if (summary.held) return '/dashboard/recovery?reason=held';
    if (summary.lifecycle === 'archived' || summary.lifecycle === 'host_data_deleted') return '/dashboard/recovery?reason=archived';
    return summary.open_url || homes.account.bare_url;
  }
  return null;
}

/**
 * Reserve a canonical Team Home setup shell (zero GitHub/Google org required).
 * The owner browser establishes its controller policy and log identity after reservation.
 */
export async function provisionTeamHomeWithSteward(
  env: Env,
  options: { accountId: string; teamId: string; teamSlug: string; name?: string },
): Promise<{
  id: string;
  logId: string | null;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
}> {
  const title = (options.name?.trim() || `${options.teamSlug} Home`).slice(0, 80);
  const created = await createOwnerPage(env, options.accountId, {
    name: title,
    icon: '🏛️',
    theme_color: '#165c43',
    activitySummary: `Created Team Home Tendril for @${options.teamSlug}`,
  });

  const subCandidate = semanticPageSubdomain(`team-${options.teamSlug}`, created.id, env);
  if (subCandidate) {
    await setPageSubdomain(env, options.accountId, created.id, subCandidate, `owner:${options.accountId}`).catch(() => null);
  }

  const bootRes = await env.TENDRIL.get(env.TENDRIL.idFromName(created.id)).fetch(new Request('https://tendril.internal/steward/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId: options.accountId,
      name: title,
      scope: `team:${options.teamSlug}`,
      teamId: options.teamId,
      teamSlug: options.teamSlug,
      org: null,
    }),
  }));
  if (!bootRes.ok) {
    const err = await bootRes.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(bootRes.status, err?.error?.code ?? 'steward_bootstrap_failed', err?.error?.message ?? 'Could not bootstrap Team Home Tendril.');
  }
  const boot = await bootRes.json() as { logId: string | null; open_url?: string; bare_url?: string };
  const bareUrl = boot.bare_url ?? created.page_url;
  const openUrl = boot.open_url ?? created.open_url ?? bareUrl;
  return {
    id: created.id,
    logId: boot.logId,
    name: title,
    page_url: bareUrl,
    open_url: openUrl,
    bare_url: bareUrl,
  };
}
