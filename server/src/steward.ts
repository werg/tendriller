/**
 * Cloud Steward: the first specialized role registered on the generalized
 * Cloudflare-hosted Chronolog v2 Participant Runtime (`cloud-participants.ts`).
 *
 * Responsibilities:
 * - Provision Personal or Organization Home Tendrils with zero local CLI (`provisionHomeWithSteward`).
 * - Automatically admit attested owner / org devices over pure HTTP (zero WebSockets) via
 *   `onDeviceAttested` (triggered during `POST _tendril/application` `enroll`) or explicit
 *   `POST _tendril/participants/steward/admit` (aliased at `POST _tendril/steward/admit`).
 * - Support both `stay` (ongoing multi-device admittance) and `exit-after-first` (admit first
 *   device, then user removes Steward from `$admission` in-browser and wipes host keys).
 */
import { bytesToHex, createLogGenesis, createSigningIdentity, decodeRecord, exportSigningIdentity } from '@chronolog/peer-session';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import type { Principal } from './access';
import { addActivity } from './activity';
import { admissionAccounts, pendingAdmissions, prunePendingAdmissions, type SignedHostAttestationV2 } from './admissions';
import { selectedApplication } from './application';
import { reconcileHostEffects, withAuthorityMutation } from './authority';
import { getAccountEntitlements } from './billing/entitlements';
import {
  attachCloudParticipant, detachCloudParticipant, getCloudParticipantStatus,
  registerCloudParticipantRole, runCloudParticipantSession, saveCloudParticipantRecord,
  updateCloudParticipantConfig, type CloudParticipantRole, type StoredCloudParticipant,
} from './cloud-participants';
import { commitControlState, readControlState, replayBlindHostControl } from './control-replay';
import { admissionPolicy, GENESIS_KEY, isParanoid, readStoredGenesisBytes, rosterMembers } from './control-state';
import { notifyDiscoveryWatchers } from './discovery';
import type { Env } from './env';
import { createVersion, storeContent, type VersionFile } from './files';
import { setHomeTendril, type AccountHomes } from './home-tendrils';
import { hostAttestationKey, requireHostAttestationIdentity } from './host-attestation';
import { HttpError, isPlainObject, json, readJson } from './http';
import { generateWrapKeyPair } from './mcp-crypto';
import { createOwnerPage } from './owner-pages';
import { releaseBlobRef, releaseTreeRoot, setVersionTreeRoot } from './release-tree';
import { semanticPageSubdomain, setPageSubdomain } from './subdomains';
import type { Tendril } from './tendril';
import { publicBase } from './urls';

export type StewardMode = 'stay' | 'exit-after-first';
export interface StewardConfig {
  readonly mode: StewardMode;
}

export const STEWARD_PARTICIPANT_ID = 'steward';
export const STEWARD_LABEL = 'Tendriller Cloud Steward';

interface HomeBundleManifest {
  readonly format: string;
  readonly entry: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly type: string; readonly size: number; readonly sha256: string }>;
  readonly definition: string;
}

interface HomeBundleDefinition {
  readonly imports: Record<string, string>;
  readonly topics: Record<string, { readonly module: string }>;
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
      ...(typeof p.pqWrapKey === 'string' ? { pqWrapKey: p.pqWrapKey } : {}),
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
  requiredRole: 'administrator',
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
 * uploads the compiled Home bundle files to R2, initializes private Chronolog genesis with
 * Cloud Steward as founding admin, and persists its sealed keys via `cloud-participants.ts`.
 */
export async function bootstrapStewardPage(t: Tendril, req: Request): Promise<Response> {
  const body = await readJson(req, 16 * 1024 * 1024) as {
    accountId?: string;
    name?: string;
    scope?: string;
    org?: string | null;
    mode?: StewardMode;
    files?: Array<{ path: string; type: string; base64: string }>;
    definition?: HomeBundleDefinition;
  };
  const accountId = typeof body.accountId === 'string' ? body.accountId : t.db.get<string | null>('owner_account', null);
  if (!accountId) throw new HttpError(400, 'missing_owner');
  if (readStoredGenesisBytes(t) !== null) throw new HttpError(409, 'application_initialized');

  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : 'My Home';
  const scope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'account';
  const org = typeof body.org === 'string' && body.org.trim() ? body.org.trim() : null;
  const mode: StewardMode = body.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';
  const rawFiles = Array.isArray(body.files) ? body.files : [];
  if (rawFiles.length === 0) throw new HttpError(400, 'bundle_files_required');

  await requireHostAttestationIdentity(t.env);
  const hostKey = hostAttestationKey(t.env);
  if (!hostKey) throw new HttpError(503, 'attestation_unconfigured');

  const appId = selectedApplication(t).id;
  const pageUrlValue = t.mainPageUrl();
  const ent = await getAccountEntitlements(t.env, accountId, t.now()).catch(() => null);
  const pageLimit = ent?.quotas.pageStorageBytes;
  const versionMap = new Map<string, VersionFile>();
  const entries: Record<string, string> = Object.create(null);

  for (const item of rawFiles) {
    if (!item || typeof item.path !== 'string' || typeof item.type !== 'string' || typeof item.base64 !== 'string') {
      throw new HttpError(400, 'invalid_bundle_file');
    }
    const rawBin = atob(item.base64);
    let bytes: Uint8Array = Uint8Array.from(rawBin, c => c.charCodeAt(0));
    if (item.path === 'index.html') {
      bytes = encoder.encode(decoder.decode(bytes).replaceAll('{{title}}', escapeHtml(name)));
    }
    const stored = await storeContent(t, blob(bytes), item.type, { pageLimit });
    versionMap.set(item.path, { path: item.path, hash: stored.hash, type: item.type, size: stored.size });
    entries[item.path] = releaseBlobRef(bytes);
  }

  const configObj: Record<string, unknown> = {
    applicationId: appId,
    page_url: pageUrlValue,
    serviceOrigin: publicBase(t.env),
    params: { title: name, scope },
    ...(body.definition?.groups ? { groups: body.definition.groups } : {}),
  };
  const configBytes = encoder.encode(JSON.stringify(configObj, null, 2) + '\n');
  const storedConfig = await storeContent(t, blob(configBytes), 'application/json', { pageLimit });
  versionMap.set('configuration.json', { path: 'configuration.json', hash: storedConfig.hash, type: 'application/json', size: storedConfig.size });
  entries['configuration.json'] = releaseBlobRef(configBytes);

  let version = 0;
  await createVersion(t, versionMap, null, `owner:${accountId}`, {
    entry: 'index.html',
    beforeCommit: async () => {},
    commit: v => { version = v; setVersionTreeRoot(t, v, releaseTreeRoot(entries)); },
  });

  const identity = await createSigningIdentity();
  const exported = await exportSigningIdentity(identity);
  const wrap = await generateWrapKeyPair();
  const accounts = await admissionAccounts(t);

  const imports: Record<string, string> = {};
  const topics: Record<string, { module: string }> = {};
  if (body.definition?.imports?.['app/home']) {
    imports['app/home'] = body.definition.imports['app/home'];
    topics.home = { module: 'app/home' };
  }

  const created = await createLogGenesis({
    creator: {
      publicKey: exported.publicKey,
      wrapKey: wrap.publicKeyHex,
      subject: 'agent',
      label: STEWARD_LABEL,
      reader: true,
      writer: true,
      administrator: true,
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
      agentGrant: { reader: true, writer: true, administrator: false, publisher: true },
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
  });

  return json({ id: t.tid, version, logId: created.logId, stewardPublicKey: exported.publicKey, mode }, 201);
}

async function readAssetBytes(env: Env, origin: string, path: string): Promise<Uint8Array> {
  const res = await env.ASSETS.fetch(new Request(new URL(path, origin).href, { method: 'GET' }));
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(503, 'home_bundle_unavailable', `Built Home bundle asset missing: ${path}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

/**
 * Allocate, bootstrap, publish, and designate a Personal or Organization Home Tendril
 * backed by the Cloudflare-hosted Steward — zero CLI required.
 */
export async function provisionHomeWithSteward(
  env: Env,
  options: { accountId: string; name?: string; org?: string | null; mode?: StewardMode },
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
  const mode: StewardMode = options.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';
  const baseOrigin = publicBase(env);

  if (org) {
    const { resolveOrgScope } = await import('./home-tendrils');
    const resolved = await resolveOrgScope(env, options.accountId, org);
    const manager = await env.ACCOUNTS.prepare('SELECT 1 FROM org_home_managers WHERE scope_id = ? AND account_id = ?')
      .bind(resolved.scope, options.accountId).first();
    if (!manager) throw new HttpError(403, 'org_home_manager_required', 'Organization Home management requires delegation.');
  }

  const manifestBytes = await readAssetBytes(env, baseOrigin, '/_tendril/home-bundle/manifest.json');
  const manifest = JSON.parse(decoder.decode(manifestBytes)) as HomeBundleManifest;
  const defBytes = await readAssetBytes(env, baseOrigin, `/_tendril/home-bundle/${manifest.definition}`);
  const definition = JSON.parse(decoder.decode(defBytes)) as HomeBundleDefinition;
  const files = await Promise.all(manifest.files.map(async f => ({
    path: f.path,
    type: f.type,
    base64: bytesToBase64(await readAssetBytes(env, baseOrigin, `/_tendril/home-bundle/${f.path}`)),
  })));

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
    body: JSON.stringify({ accountId: options.accountId, name: title, scope: org ? `org:${org}` : 'account', org, mode, files, definition }),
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

/** Convenience `/_tendril/steward/*` alias delegating directly to the generalized `'steward'` cloud participant. */
export async function handleStewardRequest(t: Tendril, req: Request, sub: string, principal: Principal): Promise<Response> {
  if (principal.kind !== 'page' || !principal.accountId || principal.role === 'display') {
    throw new HttpError(403, 'browser_account_required', 'Sign in to manage or contact the Cloud Steward.');
  }
  const m = req.method;
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  const isOwner = Boolean(ownerAccount && principal.role === 'owner' && principal.accountId === ownerAccount);

  if (sub === 'steward/status' && m === 'GET') {
    const info = await getCloudParticipantStatus<StewardConfig>(t, STEWARD_PARTICIPANT_ID);
    return json({
      attached: info.attached,
      onLog: info.onLog,
      ...(info.attached ? { publicKey: info.publicKey, wrapKey: info.wrapKey, label: info.label, mode: info.config?.mode ?? 'stay' } : {}),
    }, 200, HEADERS);
  }

  const served = req.headers.get('x-tendril-origin');
  if (m === 'POST' && (!served || req.headers.get('Origin') !== served)) {
    throw new HttpError(403, 'origin_forbidden', 'Invalid page origin.');
  }

  if (sub === 'steward/admit' && m === 'POST') {
    const info = await getCloudParticipantStatus<StewardConfig>(t, STEWARD_PARTICIPANT_ID);
    const { readStoredCloudParticipant } = await import('./cloud-participants');
    const participant = info.attached ? readStoredCloudParticipant<StewardConfig>(t, STEWARD_PARTICIPANT_ID) : null;
    return STEWARD_ROLE.handleAction!({ t, req, principal, participant, action: 'admit', isOwner });
  }

  if (!isOwner) throw new HttpError(403, 'owner_required', 'Only the page owner may connect, configure, or disconnect Cloud Steward.');

  if (sub === 'steward/connect' && m === 'POST') {
    const body = await readJson(req, 4096).catch(() => ({}));
    const mode: StewardMode = isPlainObject(body) && body.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';
    const rec = await attachCloudParticipant<StewardConfig>(t, {
      id: STEWARD_PARTICIPANT_ID,
      kind: 'steward',
      config: { mode },
      accountId: principal.accountId,
    });
    return json({ connected: true, publicKey: rec.publicKey, wrapKey: rec.wrapPublicKey, label: rec.label, mode: rec.config.mode }, 201, HEADERS);
  }

  if (sub === 'steward/mode' && m === 'POST') {
    const { readStoredCloudParticipant } = await import('./cloud-participants');
    const participant = readStoredCloudParticipant<StewardConfig>(t, STEWARD_PARTICIPANT_ID);
    return STEWARD_ROLE.handleAction!({ t, req, principal, participant, action: 'mode', isOwner });
  }

  if (sub === 'steward/exit' && m === 'POST') {
    return json(detachCloudParticipant(t, STEWARD_PARTICIPANT_ID, principal.accountId), 200, HEADERS);
  }

  throw new HttpError(404, 'not_found');
}
