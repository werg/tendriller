/**
 * Cloud Steward: the first specialized role registered on the generalized
 * Cloudflare-hosted Chronolog v2 Participant Runtime (`cloud-participants.ts`).
 *
 * Responsibilities:
 * - Provision Personal or Organization Home Tendrils with zero local CLI (`provisionHomeWithSteward`).
 * - Automatically admit attested owner / org devices over pure HTTP (zero WebSockets) via
 *   `onDeviceAttested` (triggered during `POST _tendril/application` `enroll`) or explicit
 *   `POST _tendril/participants/steward/admit`.
 * - Support both `stay` (ongoing multi-device admittance) and `exit-after-first` (admit first
 *   device, then user removes Steward from `$admission` in-browser and wipes host keys).
 */
import { bytesToHex, createLogGenesis, createSigningIdentity, decodeRecord, exportSigningIdentity, type JsonValue, type LogTopicSeed } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { addActivity } from './activity';
import { admissionAccounts, pendingAdmissions, prunePendingAdmissions, type SignedHostAttestationV2 } from './admissions';
import { selectedApplication } from './application';
import { reconcileHostEffects, withAuthorityMutation } from './authority';
import { getAccountEntitlements } from './billing/entitlements';
import {
  registerCloudParticipantRole, runCloudParticipantSession, saveCloudParticipantRecord,
  updateCloudParticipantConfig, type CloudParticipantRole, type StoredCloudParticipant,
} from './cloud-participants';
import { commitControlState, readControlState, replayBlindHostControl } from './control-replay';
import { admissionPolicy, GENESIS_KEY, isParanoid, readStoredGenesisBytes, rosterMembers } from './control-state';
import { notifyDiscoveryWatchers } from './discovery';
import type { Env } from './env';
import { createVersion, storeContent, type VersionFile } from './files';
import { getAccountHomes, setHomeTendril, type AccountHomes } from './home-tendrils';
import { hostAttestationKey, requireHostAttestationIdentity } from './host-attestation';
import { HttpError, isPlainObject, json, readJson } from './http';
import { generateWrapKeyPair } from './mcp-crypto';
import { createOwnerPage } from './owner-pages';
import { releaseBlobRef, releaseTreeRoot, setVersionTreeRoot } from './release-tree';
import { semanticPageSubdomain, setPageSubdomain } from './subdomains';
import type { Tendril } from './tendril';
import { registerDefaultUpstreamWatch } from './upstream-hints';
import { publicBase } from './urls';

export type StewardMode = 'stay' | 'exit-after-first';
export interface StewardConfig {
  readonly mode: StewardMode;
}

export const STEWARD_PARTICIPANT_ID = 'steward';
export const STEWARD_LABEL = 'Tendriller Cloud Steward';

interface HomeBundleManifest {
  readonly format: string;
  readonly version?: string;
  readonly sourceCommit?: string;
  readonly bundleHash?: string;
  readonly entry: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly type: string; readonly size: number; readonly sha256: string }>;
  readonly definition: string;
}

interface HomeBundleDefinition {
  readonly imports: Record<string, string>;
  readonly topics: Record<string, { readonly module: string; readonly export?: string; readonly initialState?: JsonValue }>;
  readonly groups?: Record<string, unknown>;
  readonly agentGrant?: { readonly reader?: boolean; readonly writer?: boolean; readonly administrator?: boolean; readonly publisher?: boolean };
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

const ROLE_GRANTS: Record<string, { reader: boolean; writer: boolean; administrator: boolean; publisher: boolean }> = {
  admin: { reader: true, writer: true, administrator: true, publisher: true },
  writer: { reader: true, writer: true, administrator: false, publisher: false },
  reader: { reader: true, writer: false, administrator: false, publisher: false },
};

function determineStewardRoleGrant(
  t: Tendril,
  state: NonNullable<Awaited<ReturnType<typeof readControlState>>>,
  attestation: SignedHostAttestationV2,
): { reader: boolean; writer: boolean; administrator: boolean; publisher: boolean } | null {
  const policy = admissionPolicy(state);
  if (!policy) return null;
  const owner = t.db.get<string | null>('owner_account', null);
  const p = attestation.payload;
  if (owner && p.accountId === owner && p.subject === 'device') {
    const g = policy.grant;
    return {
      reader: g?.reader ?? true,
      writer: g?.writer ?? true,
      administrator: g?.administrator ?? true,
      publisher: (g as { publisher?: boolean } | undefined)?.publisher ?? true,
    };
  }
  const rules = policy.groupPolicy?.rules ?? [];
  const attestedGroups = Array.isArray(p.groups) ? p.groups.map(g => g.toLowerCase()) : [];
  if (rules.length > 0 && attestedGroups.length > 0 && p.subject === 'device') {
    const rank = { reader: 1, writer: 2, admin: 3 } as const;
    let best: 'reader' | 'writer' | 'admin' | null = null;
    for (const rule of rules) {
      if (typeof rule?.group === 'string' && attestedGroups.includes(rule.group.toLowerCase())) {
        const role = rule.role === 'admin' || rule.role === 'writer' || rule.role === 'reader' ? rule.role : 'reader';
        if (!best || rank[role] > rank[best]) best = role;
      }
    }
    if (best) return ROLE_GRANTS[best];
  }
  return null;
}

/**
 * Admit a freshly attested browser device using an active Steward cloud participant.
 * Must be called inside `withAuthorityMutation(t)`.
 */
export async function admitAttestedDeviceViaSteward(
  t: Tendril,
  participant: StoredCloudParticipant<StewardConfig>,
  attestation: SignedHostAttestationV2,
): Promise<{ admitted: boolean; already?: boolean; reason?: string; mode?: StewardMode; stewardPublicKey?: string }> {
  const state = await readControlState(t);
  if (!state) return { admitted: false, reason: 'uninitialized' };
  if (isParanoid(state)) return { admitted: false, reason: 'paranoid_mode' };
  const p = attestation.payload;
  if (rosterMembers(state).some(m => m.publicKey === p.publicKey)) {
    return { admitted: true, already: true, mode: participant.config.mode, stewardPublicKey: participant.publicKey };
  }
  const roleGrant = determineStewardRoleGrant(t, state, attestation);
  if (!roleGrant) return { admitted: false, reason: 'not_authorized_for_auto_admit' };

  await runCloudParticipantSession(t, participant.id, async session => {
    if (session.isMember(p.publicKey)) return;
    await session.admitMember({
      publicKey: p.publicKey,
      wrapKey: p.wrapKey,
      label: p.label || 'Browser device',
      subject: p.subject,
      ...roleGrant,
      attestation,
    });
  }, { includeAppHistory: false });

  return { admitted: true, mode: participant.config.mode, stewardPublicKey: participant.publicKey };
}

export const STEWARD_ROLE: CloudParticipantRole<StewardConfig> = {
  kind: 'steward',
  defaultLabel: STEWARD_LABEL,
  description: 'Admits your signed-in browsers over pure HTTP (no WebSockets) and bootstraps Home Tendrils.',
  requiredRole: 'reader',
  needsAppHistory: false,
  defaultConfig: { mode: 'stay' },
  validateConfig(raw, previous = { mode: 'stay' }) {
    if (!isPlainObject(raw)) return previous;
    const mode: StewardMode = raw.mode === 'exit-after-first' ? 'exit-after-first' : raw.mode === 'stay' ? 'stay' : previous.mode;
    return { mode };
  },
  async onDeviceAttested(t, participant, attestation) {
    return admitAttestedDeviceViaSteward(t, participant, attestation);
  },
  async handleAction({ t, req, principal, participant, action, isOwner }) {
    if (action === 'admit') {
      return withAuthorityMutation(t, async () => {
        if (!participant) return json({ admitted: false, reason: 'not_attached' }, 200, HEADERS);
        const state = await readControlState(t);
        if (!state) throw new HttpError(409, 'application_uninitialized');
        const callerAccount = principal.kind === 'page' ? principal.accountId : null;
        if (!callerAccount) return json({ admitted: false, reason: 'browser_account_required' }, 200, HEADERS);
        const pending = pendingAdmissions(t, state);
        let match: SignedHostAttestationV2 | null = null;
        for (const rec of pending) {
          try {
            const decoded = decodeRecord<SignedHostAttestationV2>(authorityRecordBytes(rec, 16 * 1024));
            if (decoded?.payload?.accountId === callerAccount) { match = decoded; break; }
          } catch { /* skip malformed */ }
        }
        if (!match) return json({ admitted: false, reason: 'no_pending_enrollment' }, 200, HEADERS);
        return json(await admitAttestedDeviceViaSteward(t, participant, match), 200, HEADERS);
      });
    }
    if (action === 'mode') {
      if (!isOwner) throw new HttpError(403, 'owner_required', 'Only the page owner may configure Cloud Steward.');
      const body = await readJson(req, 4096);
      if (!isPlainObject(body) || (body.mode !== 'stay' && body.mode !== 'exit-after-first')) {
        throw new HttpError(400, 'invalid_mode', 'Expected { mode: "stay" | "exit-after-first" }.');
      }
      const id = participant?.id ?? STEWARD_PARTICIPANT_ID;
      const updated = updateCloudParticipantConfig<StewardConfig>(t, id, { mode: body.mode });
      return json({ ok: true, mode: updated.config.mode, publicKey: updated.publicKey }, 200, HEADERS);
    }
    throw new HttpError(404, 'participant_action_not_found');
  },
};

// Register the built-in Steward role on module load.
registerCloudParticipantRole(STEWARD_ROLE);

/**
 * Internal DO bootstrap (`POST https://tendril.internal/steward/bootstrap`):
 * loads the compiled Home bundle directly from `t.env.ASSETS` (zero base64 JSON over Worker→DO),
 * stores assets in R2, initializes private Chronolog genesis with Cloud Steward as founding admin,
 * and signs the initial on-log `$publications` release with verified `treeRoot`.
 */
export async function bootstrapStewardPage(t: Tendril, req: Request): Promise<Response> {
  const body = await readJson(req, 16 * 1024) as {
    accountId?: string;
    name?: string;
    scope?: string;
    org?: string | null;
    teamId?: string;
    teamSlug?: string;
    mode?: StewardMode;
  };
  const accountId = typeof body.accountId === 'string' ? body.accountId : t.db.get<string | null>('owner_account', null);
  if (!accountId) throw new HttpError(400, 'missing_owner');
  if (readStoredGenesisBytes(t) !== null) throw new HttpError(409, 'application_initialized');

  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : 'My Home';
  const scope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'account';
  const org = typeof body.org === 'string' && body.org.trim() ? body.org.trim() : null;
  const mode: StewardMode = body.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';

  await requireHostAttestationIdentity(t.env);
  const hostKey = hostAttestationKey(t.env);
  if (!hostKey) throw new HttpError(503, 'attestation_unconfigured');

  // 1. Read compiled Home bundle directly from t.env.ASSETS inside the DO (raw binary, zero base64).
  const baseOrigin = publicBase(t.env);
  const manifestBytes = await readAssetBytes(t.env, baseOrigin, '/_tendril/home-bundle/manifest.json');
  const manifest = JSON.parse(decoder.decode(manifestBytes)) as HomeBundleManifest;
  const defBytes = await readAssetBytes(t.env, baseOrigin, `/_tendril/home-bundle/${manifest.definition}`);
  const definition = JSON.parse(decoder.decode(defBytes)) as HomeBundleDefinition;

  const appId = selectedApplication(t).id;
  const pageUrlValue = t.mainPageUrl();
  const ent = await getAccountEntitlements(t.env, accountId, t.now()).catch(() => null);
  const pageLimit = ent?.quotas.pageStorageBytes;
  const versionMap = new Map<string, VersionFile>();
  const entries: Record<string, string> = Object.create(null);

  for (const item of manifest.files) {
    let bytes = await readAssetBytes(t.env, baseOrigin, `/_tendril/home-bundle/${item.path}`);
    if (item.path === 'index.html') {
      bytes = encoder.encode(decoder.decode(bytes).replaceAll('{{title}}', escapeHtml(name)));
    }
    const stored = await storeContent(t, blob(bytes), item.type, { pageLimit });
    versionMap.set(item.path, { path: item.path, hash: stored.hash, type: item.type, size: stored.size });
    entries[item.path] = releaseBlobRef(bytes);
  }

  const officialHomeUrl = t.env.OFFICIAL_HOME_TEMPLATE_URL?.trim() || null;
  const officialHomeLogId = t.env.OFFICIAL_HOME_TEMPLATE_LOG_ID?.trim() || null;
  const upstreamSpec = officialHomeUrl
    ? {
        name: 'official-home',
        kind: 'tendril',
        url: officialHomeUrl,
        ...(officialHomeLogId && /^[0-9a-f]{64}$/u.test(officialHomeLogId) ? { logId: officialHomeLogId } : {}),
        branch: 'main',
        ...(manifest.version ? { version: manifest.version } : {}),
        ...(manifest.sourceCommit ? { sourceCommit: manifest.sourceCommit } : {}),
        ...(manifest.bundleHash ? { bundleHash: manifest.bundleHash } : {}),
        policy: 'prompt',
      }
    : {
        name: 'official-home',
        kind: 'home-bundle',
        url: `${baseOrigin}/_tendril/home-bundle/manifest.json`,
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
    ...(definition.groups ? { groups: definition.groups } : {}),
  };
  const configBytes = encoder.encode(JSON.stringify(configObj, null, 2) + '\n');
  const storedConfig = await storeContent(t, blob(configBytes), 'application/json', { pageLimit });
  versionMap.set('configuration.json', { path: 'configuration.json', hash: storedConfig.hash, type: 'application/json', size: storedConfig.size });
  entries['configuration.json'] = releaseBlobRef(configBytes);

  const computedTreeRoot = releaseTreeRoot(entries);
  let version = 0;
  await createVersion(t, versionMap, null, `owner:${accountId}`, {
    entry: 'index.html',
    beforeCommit: async () => {},
    commit: v => { version = v; setVersionTreeRoot(t, v, computedTreeRoot); },
  });

  const identity = await createSigningIdentity();
  const exported = await exportSigningIdentity(identity);
  const wrap = await generateWrapKeyPair();
  const accounts = await admissionAccounts(t);

  const imports: Record<string, string> = {};
  const topics: Record<string, LogTopicSeed> = {};
  for (const [topicName, binding] of Object.entries(definition.topics ?? {})) {
    // Bind public control overlays (`$admission`, `$publications`) and the default `home` topic at genesis;
    // owner-only `homeRecovery` lives in the `recovery` key group (`agents: false`) materialized on owner visit.
    if (!topicName.startsWith('$') && topicName !== 'home') continue;
    topics[topicName] = {
      module: binding.module,
      ...(binding.export !== undefined ? { export: binding.export } : {}),
      ...(binding.initialState !== undefined ? { initialState: binding.initialState } : {}),
    };
    const src = definition.imports?.[binding.module];
    if (typeof src === 'string') imports[binding.module] = src;
  }

  const created = await createLogGenesis({
    creator: {
      publicKey: exported.publicKey,
      wrapKey: wrap.publicKeyHex,
      subject: 'agent',
      label: STEWARD_LABEL,
      scopes: ['steward'],
      reader: true,
      writer: false,
      administrator: false,
      publisher: true,
    } as any,
    privateLog: true,
    enableBranches: true,
    fuel: 'metered',
    admission: {
      hostKey,
      mode: 'attested',
      accounts,
      grant: { reader: true, writer: true, administrator: true, publisher: true },
      agentGrant: {
        reader: definition.agentGrant?.reader ?? true,
        writer: definition.agentGrant?.writer ?? true,
        administrator: definition.agentGrant?.administrator ?? false,
        publisher: definition.agentGrant?.publisher ?? false,
      },
      invites: [],
      ...(org ? { groupPolicy: { rules: [{ group: org, role: 'writer' }] } } : {}),
    } as any,
    ...(Object.keys(imports).length ? { imports } : {}),
    ...(Object.keys(topics).length ? { topics } : {}),
  });

  const state = await replayBlindHostControl({
    genesisBytes: created.genesisBytes,
    publicCas: created.casNodes,
    publicOps: [],
    checkpoints: [],
  });
  const acceptedCas = created.casNodes.filter(n => state.control.referencedCasHashes.has(n.hash));
  const wrapPrivateHex = bytesToHex(wrap.privateKeyBytes);
  const epoch0Hex = created.epoch0Key ? bytesToHex(created.epoch0Key) : undefined;
  wrap.privateKeyBytes.fill(0);
  created.epoch0Key?.fill(0);

  const sortedFiles = [...versionMap.values()]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(({ path, hash, size, type }) => ({ path, hash, size, type }));

  await withAuthorityMutation(t, async () => {
    await saveCloudParticipantRecord<StewardConfig>(t, {
      id: STEWARD_PARTICIPANT_ID,
      kind: 'steward',
      publicKey: exported.publicKey,
      signingPrivateKeyHex: exported.privateKey,
      wrapPublicKey: wrap.publicKeyHex,
      wrapPrivateKeyHex: wrapPrivateHex,
      ...(epoch0Hex ? { epoch0KeyHex: epoch0Hex } : {}),
      label: STEWARD_LABEL,
      config: { mode },
    });
    t.transaction(() => {
      t.db.set(GENESIS_KEY, authorityRecord(created.genesisBytes));
      for (const node of acceptedCas) {
        t.db.run('INSERT OR IGNORE INTO control_cas(hash, bytes) VALUES(?, ?)', node.hash, blob(node.bytes));
      }
      prunePendingAdmissions(t, state);
      reconcileHostEffects(t, state);
      notifyDiscoveryWatchers(t, 'c');
      commitControlState(t, state);
      addActivity(t, {
        kind: 'steward_bootstrap',
        summary: `Cloud Steward initialized Home Tendril (${mode === 'stay' ? 'staying on board for device admittance' : 'ready for first-device handover'})`,
        by: `owner:${accountId}`,
      });
    });
    // Sign the initial `$publications` release on-log so this Home is immediately `$publications`-managed.
    await runCloudParticipantSession(t, STEWARD_PARTICIPANT_ID, async session => {
      await session.publishRelease({
        entry: 'index.html',
        files: sortedFiles,
        treeRoot: computedTreeRoot,
      });
    }, { includeAppHistory: false });
  });

  // Register the default upstream watch on non-Paranoid Homes so Home & overview get instant hints.
  await registerDefaultUpstreamWatch(t, {
    id: 'upstream',
    url: upstreamSpec.url,
    logId: 'logId' in upstreamSpec && typeof upstreamSpec.logId === 'string' ? upstreamSpec.logId : null,
    branch: 'main',
    baseTreeRoot: computedTreeRoot,
    baseBundleHash: manifest.bundleHash ?? null,
  }).catch(() => {});

  return json({ id: t.tid, version, logId: created.logId, stewardPublicKey: exported.publicKey, mode, treeRoot: computedTreeRoot }, 201);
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
  mode: StewardMode;
  stewardPublicKey: string;
  home: AccountHomes;
}>>();

/**
 * Allocate, bootstrap, publish, and designate a Personal or Organization Home Tendril
 * backed by the Cloudflare-hosted Steward — zero CLI required.
 * Single-flight per `(accountId, org)` prevents double-click / concurrent-tab duplicate Homes.
 */
export async function provisionHomeWithSteward(
  env: Env,
  options: { accountId: string; name?: string; org?: string | null; mode?: StewardMode; replaceExisting?: boolean },
): Promise<{
  id: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  mode: StewardMode;
  stewardPublicKey: string;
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
  options: { accountId: string; name?: string; org: string | null; mode?: StewardMode; replaceExisting?: boolean },
): Promise<{
  id: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  mode: StewardMode;
  stewardPublicKey: string;
  home: AccountHomes;
}> {
  const org = options.org;
  const mode: StewardMode = options.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';

  let resolvedOrgScope: string | null = null;
  if (org) {
    const { resolveOrgScope } = await import('./home-tendrils');
    const resolved = await resolveOrgScope(env, options.accountId, org);
    const manager = await env.ACCOUNTS.prepare('SELECT 1 FROM org_home_managers WHERE scope_id = ? AND account_id = ?')
      .bind(resolved.scope, options.accountId).first();
    if (!manager) throw new HttpError(403, 'org_home_manager_required', 'Organization Home management requires delegation.');
    resolvedOrgScope = resolved.scope;
  }

  if (!options.replaceExisting) {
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
        mode,
        stewardPublicKey: '',
        home: existingHomes,
      };
    }
  }

  const title = (options.name?.trim() || (org ? `${org.split(':').pop()} Home` : 'My Home')).slice(0, 80);
  const created = await createOwnerPage(env, options.accountId, {
    name: title,
    icon: '🏠',
    theme_color: '#165c43',
    activitySummary: org ? `Created ${org} Home Tendril with Cloud Steward` : 'Created Personal Home Tendril with Cloud Steward',
  });

  const subCandidate = semanticPageSubdomain(org ? `home-${org.split(':').pop()}` : 'home', created.id, env);
  if (subCandidate) {
    await setPageSubdomain(env, options.accountId, created.id, subCandidate, `owner:${options.accountId}`).catch(() => null);
  }

  const bootRes = await env.TENDRIL.get(env.TENDRIL.idFromName(created.id)).fetch(new Request('https://tendril.internal/steward/bootstrap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: options.accountId, name: title, scope: org ? `org:${org}` : 'account', org, mode }),
  }));
  if (!bootRes.ok) {
    const err = await bootRes.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(bootRes.status, err?.error?.code ?? 'steward_bootstrap_failed', err?.error?.message ?? 'Could not bootstrap Home Tendril.');
  }
  const boot = await bootRes.json() as { stewardPublicKey: string; mode: StewardMode };
  const home = await setHomeTendril(env, { accountId: options.accountId, agentId: null, pageId: created.id, org });
  const targetEntry = org ? home.orgs.find(o => o.id === created.id) : home.account;
  const bareUrl = targetEntry?.bare_url ?? created.page_url;
  const summaryRes = await env.TENDRIL.get(env.TENDRIL.idFromName(created.id)).fetch(new Request('https://tendril.internal/account/summary', {
    headers: { 'x-account-id': options.accountId },
  })).catch(() => null);
  const summary = summaryRes?.ok ? await summaryRes.json() as { open_url?: string; bare_url?: string } : null;
  const openUrl = summary?.open_url ?? created.open_url ?? bareUrl;
  return {
    id: created.id,
    name: title,
    page_url: summary?.bare_url ?? bareUrl,
    open_url: openUrl,
    bare_url: summary?.bare_url ?? bareUrl,
    mode: boot.mode,
    stewardPublicKey: boot.stewardPublicKey,
    home,
  };
}

/**
 * Resolve a signed-in account's Personal Home destination, auto-provisioning a fresh Personal Home
 * with Cloud Steward on first visit when the account has none yet.
 */
export async function resolveOrProvisionPersonalHome(env: Env, accountId: string): Promise<string> {
  const homes = await getAccountHomes(env, accountId).catch(() => ({ account: null, orgs: [] }));
  if (homes.account) {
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
  try {
    const created = await provisionHomeWithSteward(env, { accountId, mode: 'stay', replaceExisting: false });
    return created.open_url || created.bare_url;
  } catch {
    return '/dashboard/recovery?reason=provision_failed';
  }
}

/**
 * Provision a canonical Team Home Tendril backed by Cloud Steward (zero GitHub/Google org required).
 * Returns its page ID, pinned `logId`, and isolated URLs for registration in `teams`.
 */
export async function provisionTeamHomeWithSteward(
  env: Env,
  options: { accountId: string; teamId: string; teamSlug: string; name?: string; mode?: StewardMode },
): Promise<{
  id: string;
  logId: string;
  name: string;
  page_url: string;
  open_url: string;
  bare_url: string;
  mode: StewardMode;
  stewardPublicKey: string;
}> {
  const mode: StewardMode = options.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';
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
      mode,
    }),
  }));
  if (!bootRes.ok) {
    const err = await bootRes.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(bootRes.status, err?.error?.code ?? 'steward_bootstrap_failed', err?.error?.message ?? 'Could not bootstrap Team Home Tendril.');
  }
  const boot = await bootRes.json() as { logId: string; stewardPublicKey: string; mode: StewardMode };
  const summaryRes = await env.TENDRIL.get(env.TENDRIL.idFromName(created.id)).fetch(new Request('https://tendril.internal/account/summary', {
    headers: { 'x-account-id': options.accountId },
  })).catch(() => null);
  const summary = summaryRes?.ok ? await summaryRes.json() as { open_url?: string; bare_url?: string } : null;
  const bareUrl = summary?.bare_url ?? created.page_url;
  const openUrl = summary?.open_url ?? created.open_url ?? bareUrl;
  return {
    id: created.id,
    logId: boot.logId,
    name: title,
    page_url: bareUrl,
    open_url: openUrl,
    bare_url: bareUrl,
    mode: boot.mode,
    stewardPublicKey: boot.stewardPublicKey,
  };
}
