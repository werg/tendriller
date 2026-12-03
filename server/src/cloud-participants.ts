/**
 * Generalized Cloudflare-hosted Chronolog v2 Participant Runtime.
 *
 * Enables specialized, opt-in, revocable, pure-HTTP (zero-WebSocket) cloud participants
 * inside any Tendril Durable Object — starting with the `steward` role (Home provisioning &
 * 1-RTT HTTP device admittance) and extensible to future roles (webhook ingestors, scheduled
 * archivers, cloud bridges, etc.).
 *
 * Core security & sovereignty invariants enforced uniformly across ALL cloud participant roles:
 * 1. Zero plaintext keys in DO SQLite: each participant's ML-DSA-65 signing key, X-Wing wrap key,
 *    and optional creator epoch-0 key are AES-256-GCM wrapped under an HKDF key derived from the
 *    host secret and bound via AAD to `(tid, participantId, publicKey)`.
 * 2. Strict on-log revocability: every cloud participant is an ordinary visible `$admission`
 *    member. Before EVERY run (and on status reads), its required on-log role (`administrator`,
 *    `writer`, or `reader`) is checked against `readControlState(t)`; if removed from `$admission`,
 *    its stored keys are immediately wiped from DO SQLite and the request is refused.
 * 3. Ephemeral RAM-only execution: keys are unsealed strictly inside `runCloudParticipantSession`
 *    and zeroed in `finally`; signed deltas commit through `storeSyncFacts` like any other replica.
 * 4. Pure HTTP trigger surface (`/_tendril/participants/*`): connect, inspect, configure, invoke
 *    role-specific HTTP push actions, and sovereignly exit without WebSockets.
 */
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { observationProofModules } from './observation-proof';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, createSigningIdentity, exportSigningIdentity, destroySigningPrivateKey,
  decodeRecord, encodeRecord, hexToBytes, importSigningIdentity, type AdmissionEvidence, type ApplicationSession,
} from '@chronolog/peer-session';
import { runEphemeralHostedSession } from '@chronolog/peer-session/kernel';
import type { Principal } from './access';
import { addActivity } from './activity';
import type { SignedHostAttestationV2 } from './admissions';
import { withAuthorityMutation } from './authority';
import { readControlState } from './control-replay';
import {
  canWrite, isAdministrator, isParanoid, isReader, listCheckpointRows, readStoredGenesisBytes, type ControlState,
} from './control-state';
import type { Env } from './env';
import { envelopeHistory, loadControlCasRows, loadControlOpRows } from './history-archive';
import { HttpError, isPlainObject, json, readJson } from './http';
import { generateWrapKeyPair } from './mcp-crypto';
import { storeSyncFacts, type SyncWriter } from './sync-store';
import type { Tendril } from './tendril';

export const CLOUD_PARTICIPANTS_KEY = 'cloud_participants';
const PARTICIPANT_ID_RE = /^[a-z][a-z0-9:_-]{0,63}$/u;

export type RequiredOnLogRole = 'administrator' | 'writer' | 'reader';

export interface StoredCloudParticipant<Config = Record<string, unknown>> {
  readonly v: 1;
  readonly id: string;
  readonly kind: string;
  readonly publicKey: string;
  readonly wrapPublicKey: string;
  readonly label: string;
  readonly config: Config;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly ivHex: string;
  readonly ctHex: string;
}

export interface CloudParticipantPublicInfo<Config = Record<string, unknown>> {
  readonly attached: boolean;
  readonly onLog: boolean;
  readonly id: string;
  readonly kind?: string;
  readonly publicKey?: string;
  readonly wrapKey?: string;
  readonly label?: string;
  readonly config?: Config;
}

interface CloudParticipantSecrets {
  readonly signingPrivateKeyHex: string;
  readonly wrapPrivateKeyHex: string;
  readonly epoch0KeyHex?: string;
}

export interface CloudParticipantActionContext<Config = Record<string, unknown>> {
  readonly t: Tendril;
  readonly req: Request;
  readonly principal: Principal;
  readonly participant: StoredCloudParticipant<Config> | null;
  readonly action: string;
  readonly isOwner: boolean;
}

export interface CloudParticipantRole<Config = Record<string, unknown>> {
  readonly kind: string;
  readonly defaultLabel: string;
  readonly description: string;
  readonly requiredRole: RequiredOnLogRole;
  /** False for control-only participants (e.g. steward) so execution stays O(1) without decrypting app history. */
  readonly needsAppHistory?: boolean;
  readonly defaultConfig: Config;
  validateConfig?(raw: unknown, previous?: Config): Config;
  /** Optional hook invoked automatically after `attestDevice` during HTTP enrollment. */
  onDeviceAttested?(
    t: Tendril,
    participant: StoredCloudParticipant<Config>,
    attestation: SignedHostAttestationV2,
  ): Promise<unknown>;
  /** Optional HTTP push action handler for `POST /_tendril/participants/:id/:action`. */
  handleAction?(ctx: CloudParticipantActionContext<Config>): Promise<Response>;
}

const roles = new Map<string, CloudParticipantRole<any>>();

/** Register a specialized cloud-hosted participant role. */
export function registerCloudParticipantRole<Config>(role: CloudParticipantRole<Config>): void {
  roles.set(role.kind, role);
}

export function getCloudParticipantRole(kind: string): CloudParticipantRole<any> | null {
  return roles.get(kind) ?? null;
}

export function listRegisteredCloudParticipantRoles(): Array<{ kind: string; defaultLabel: string; description: string; requiredRole: RequiredOnLogRole }> {
  return [...roles.values()].map(r => ({
    kind: r.kind,
    defaultLabel: r.defaultLabel,
    description: r.description,
    requiredRole: r.requiredRole,
  }));
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function asBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out.buffer;
}

function wrappingSecret(env: Env): string {
  const secret = env.OAUTH_SIGNING_JWK || env.HOST_ATTESTATION_KEY;
  if (!secret) throw new HttpError(503, 'cloud_participant_unconfigured', 'Host key wrapping secret is not configured.');
  return secret;
}

async function deriveParticipantKek(env: Env, tid: string, id: string, usage: ('encrypt' | 'decrypt')[]): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', encoder.encode(wrappingSecret(env)), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: encoder.encode(`tendriller-cloud-participant-v1:${tid}:${id}`), info: encoder.encode('participant-secrets') },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  );
}

async function sealSecrets(
  env: Env,
  tid: string,
  id: string,
  publicKey: string,
  secrets: CloudParticipantSecrets,
): Promise<{ ivHex: string; ctHex: string }> {
  const key = await deriveParticipantKek(env, tid, id, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`cloud-participant:${tid}:${id}:${publicKey}`);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(aad) },
    key,
    asBuffer(encoder.encode(JSON.stringify(secrets))),
  ));
  return { ivHex: bytesToHex(iv), ctHex: bytesToHex(ct) };
}

async function unsealSecrets(env: Env, tid: string, row: StoredCloudParticipant<any>): Promise<CloudParticipantSecrets | null> {
  try {
    const key = await deriveParticipantKek(env, tid, row.id, ['decrypt']);
    const iv = hexToBytes(row.ivHex);
    const ct = hexToBytes(row.ctHex);
    const aad = encoder.encode(`cloud-participant:${tid}:${row.id}:${row.publicKey}`);
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(aad) },
      key,
      asBuffer(ct),
    ));
    try {
      const parsed = JSON.parse(decoder.decode(plain)) as Partial<CloudParticipantSecrets>;
      if (!parsed || typeof parsed.signingPrivateKeyHex !== 'string' || typeof parsed.wrapPrivateKeyHex !== 'string') return null;
      return {
        signingPrivateKeyHex: parsed.signingPrivateKeyHex,
        wrapPrivateKeyHex: parsed.wrapPrivateKeyHex,
        ...(typeof parsed.epoch0KeyHex === 'string' ? { epoch0KeyHex: parsed.epoch0KeyHex } : {}),
      };
    } finally {
      plain.fill(0);
    }
  } catch {
    return null;
  }
}

function readParticipantMap(t: Tendril): Record<string, StoredCloudParticipant<any>> {
  return t.db.get<Record<string, StoredCloudParticipant<any>>>(CLOUD_PARTICIPANTS_KEY, {});
}

function writeParticipantMap(t: Tendril, map: Record<string, StoredCloudParticipant<any>>): void {
  if (Object.keys(map).length === 0) t.db.del(CLOUD_PARTICIPANTS_KEY);
  else t.db.set(CLOUD_PARTICIPANTS_KEY, map);
}

export function readStoredCloudParticipant<Config = Record<string, unknown>>(
  t: Tendril,
  id: string,
): StoredCloudParticipant<Config> | null {
  const map = readParticipantMap(t);
  return (map[id] as StoredCloudParticipant<Config> | undefined) ?? null;
}

export function hasRequiredOnLogRole(state: ControlState, publicKey: string, required: RequiredOnLogRole): boolean {
  if (required === 'administrator') return isAdministrator(state, publicKey);
  if (required === 'writer') return canWrite(state, publicKey);
  return isReader(state, publicKey);
}

/**
 * Load a stored cloud participant and verify it still holds its required on-log role in `$admission`.
 * If the log exists and the participant was revoked on-log, immediately wipe its stored keys.
 */
export async function loadActiveCloudParticipant<Config = Record<string, unknown>>(
  t: Tendril,
  id: string,
): Promise<{ participant: StoredCloudParticipant<Config>; role: CloudParticipantRole<Config>; state: ControlState } | null> {
  const stored = readStoredCloudParticipant<Config>(t, id);
  if (!stored) return null;
  const role = getCloudParticipantRole(stored.kind) as CloudParticipantRole<Config> | null;
  if (!role) return null;
  const state = await readControlState(t);
  if (!state) return null;
  if (!hasRequiredOnLogRole(state, stored.publicKey, role.requiredRole)) {
    t.transaction(() => {
      const next = { ...readParticipantMap(t) };
      delete next[id];
      writeParticipantMap(t, next);
    });
    return null;
  }
  return { participant: stored, role, state };
}

/**
 * Seal & persist a founding cloud participant (caller already generated its identity, wrap key,
 * and genesis epoch-0 key). Call inside a DO transaction or authority mutation.
 */
export async function saveCloudParticipantRecord<Config = Record<string, unknown>>(
  t: Tendril,
  input: {
    id: string;
    kind: string;
    publicKey: string;
    signingPrivateKeyHex: string;
    wrapPublicKey: string;
    wrapPrivateKeyHex: string;
    epoch0KeyHex?: string;
    label: string;
    config: Config;
  },
): Promise<StoredCloudParticipant<Config>> {
  const sealed = await sealSecrets(t.env, t.tid, input.id, input.publicKey, {
    signingPrivateKeyHex: input.signingPrivateKeyHex,
    wrapPrivateKeyHex: input.wrapPrivateKeyHex,
    ...(input.epoch0KeyHex ? { epoch0KeyHex: input.epoch0KeyHex } : {}),
  });
  const now = t.now();
  const record: StoredCloudParticipant<Config> = {
    v: 1,
    id: input.id,
    kind: input.kind,
    publicKey: input.publicKey,
    wrapPublicKey: input.wrapPublicKey,
    label: input.label,
    config: input.config,
    createdAt: now,
    updatedAt: now,
    ...sealed,
  };
  const next = { ...readParticipantMap(t), [input.id]: record };
  writeParticipantMap(t, next);
  return record;
}

/** Generate fresh revocable ML-DSA-65 + X-Wing keys and attach a cloud participant to this Tendril. */
export async function attachCloudParticipant<Config = Record<string, unknown>>(
  t: Tendril,
  input: {
    id: string;
    kind: string;
    label?: string;
    config?: unknown;
    accountId: string;
  },
): Promise<StoredCloudParticipant<Config>> {
  if (!PARTICIPANT_ID_RE.test(input.id)) throw new HttpError(400, 'invalid_participant_id', 'Invalid participant ID.');
  const role = getCloudParticipantRole(input.kind) as CloudParticipantRole<Config> | null;
  if (!role) throw new HttpError(400, 'unknown_participant_kind', `Unknown cloud participant kind "${input.kind}".`);
  const config = role.validateConfig ? role.validateConfig(input.config, role.defaultConfig) : role.defaultConfig;
  const label = typeof input.label === 'string' && input.label.trim() ? input.label.trim().slice(0, 80) : role.defaultLabel;

  const identity = await createSigningIdentity();
  let wrap: Awaited<ReturnType<typeof generateWrapKeyPair>> | undefined;
  try {
    const exported = await exportSigningIdentity(identity);
    wrap = await generateWrapKeyPair();
    const sealed = await sealSecrets(t.env, t.tid, input.id, exported.publicKey, {
      signingPrivateKeyHex: exported.privateKey,
      wrapPrivateKeyHex: bytesToHex(wrap.privateKeyBytes),
    });
    const now = t.now();
    const record: StoredCloudParticipant<Config> = {
      v: 1,
      id: input.id,
      kind: input.kind,
      publicKey: exported.publicKey,
      wrapPublicKey: wrap.publicKeyHex,
      label,
      config,
      createdAt: now,
      updatedAt: now,
      ...sealed,
    };
    t.transaction(() => {
      const next = { ...readParticipantMap(t), [input.id]: record };
      writeParticipantMap(t, next);
      addActivity(t, {
        kind: 'cloud_participant_connect',
        summary: `Connected cloud participant ${label} (${input.kind})`,
        by: `owner:${input.accountId}`,
      });
    });
    return record;
  } finally {
    wrap?.privateKeyBytes.fill(0);
    destroySigningPrivateKey(identity.privateKey);
  }
}

export function updateCloudParticipantConfig<Config = Record<string, unknown>>(
  t: Tendril,
  id: string,
  rawConfig: unknown,
): StoredCloudParticipant<Config> {
  const existing = readStoredCloudParticipant<Config>(t, id);
  if (!existing) throw new HttpError(404, 'participant_not_attached', `Cloud participant "${id}" is not attached.`);
  const role = getCloudParticipantRole(existing.kind) as CloudParticipantRole<Config> | null;
  if (!role) throw new HttpError(400, 'unknown_participant_kind');
  const nextConfig = role.validateConfig ? role.validateConfig(rawConfig, existing.config) : existing.config;
  const updated: StoredCloudParticipant<Config> = { ...existing, config: nextConfig, updatedAt: t.now() };
  t.transaction(() => {
    const next = { ...readParticipantMap(t), [id]: updated };
    writeParticipantMap(t, next);
  });
  return updated;
}

export function detachCloudParticipant(t: Tendril, id: string, accountId: string): { exited: true; removedKeys: boolean } {
  const existing = readStoredCloudParticipant(t, id);
  t.transaction(() => {
    if (!existing) return;
    const next = { ...readParticipantMap(t) };
    delete next[id];
    writeParticipantMap(t, next);
    addActivity(t, {
      kind: 'cloud_participant_exit',
      summary: `${existing.label} removed; stored host keys wiped`,
      by: `owner:${accountId}`,
    });
  });
  return { exited: true, removedKeys: Boolean(existing) };
}

export async function getCloudParticipantStatus<Config = Record<string, unknown>>(
  t: Tendril,
  id: string,
): Promise<CloudParticipantPublicInfo<Config>> {
  const stored = readStoredCloudParticipant<Config>(t, id);
  if (!stored) return { attached: false, onLog: false, id };
  const role = getCloudParticipantRole(stored.kind);
  const state = await readControlState(t);
  const onLog = Boolean(role && state && hasRequiredOnLogRole(state, stored.publicKey, role.requiredRole));
  const pausedByParanoid = Boolean(state && isParanoid(state));
  if (state && !onLog) {
    // Allow a brief grace window after `connect` so the browser can submit the on-log admission op.
    if (t.now() - stored.createdAt <= 60_000) {
      return {
        attached: true,
        onLog: false,
        id: stored.id,
        kind: stored.kind,
        publicKey: stored.publicKey,
        wrapKey: stored.wrapPublicKey,
        label: stored.label,
        config: stored.config,
        ...(pausedByParanoid ? { pausedByParanoid: true } : {}),
      };
    }
    // Auto-purge keys once removed from `$admission`.
    t.transaction(() => {
      const next = { ...readParticipantMap(t) };
      delete next[id];
      writeParticipantMap(t, next);
    });
    return { attached: false, onLog: false, id };
  }
  return {
    attached: true,
    onLog,
    id: stored.id,
    kind: stored.kind,
    publicKey: stored.publicKey,
    wrapKey: stored.wrapPublicKey,
    label: stored.label,
    config: stored.config,
    ...(pausedByParanoid ? { pausedByParanoid: true } : {}),
  };
}

export async function listCloudParticipants(t: Tendril): Promise<CloudParticipantPublicInfo[]> {
  const map = readParticipantMap(t);
  const ids = Object.keys(map).sort();
  const out: CloudParticipantPublicInfo[] = [];
  for (const id of ids) {
    const status = await getCloudParticipantStatus(t, id);
    if (status.attached) out.push(status);
  }
  return out;
}

/**
 * Execute `work(session)` as an active cloud participant in an ephemeral in-memory Chronolog
 * `ApplicationSession`, committing signed control ops and encrypted envelopes via `storeSyncFacts`
 * and zeroing all plaintext key material in `finally`.
 * Callers must already hold `withAuthorityMutation(t)` if committing control/mailbox mutations.
 */
export async function runCloudParticipantSession<T, Config = Record<string, unknown>>(
  t: Tendril,
  id: string,
  work: (session: ApplicationSession, ctx: { participant: StoredCloudParticipant<Config>; state: ControlState }) => Promise<T>,
  options: { includeAppHistory?: boolean } = {},
): Promise<{ value: T; controlOpsAdded: number; envelopesAdded: number }> {
  const active = await loadActiveCloudParticipant<Config>(t, id);
  if (!active) throw new HttpError(403, 'participant_not_active', `Cloud participant "${id}" is not active on this page.`);
  const { participant, role, state } = active;
  const genesisBytes = readStoredGenesisBytes(t);
  if (!genesisBytes) throw new HttpError(409, 'application_uninitialized');
  const secrets = await unsealSecrets(t.env, t.tid, participant);
  if (!secrets) throw new HttpError(500, 'participant_unwrap_failed', 'Could not unseal cloud participant keys.');

  const wrapPrivateBytes = hexToBytes(secrets.wrapPrivateKeyHex);
  const epoch0Bytes = secrets.epoch0KeyHex ? hexToBytes(secrets.epoch0KeyHex) : null;
  const wrapKey = { publicKey: participant.wrapPublicKey, privateKey: wrapPrivateBytes.slice() };
  let signer: Awaited<ReturnType<typeof importSigningIdentity>> | undefined;
  try {
    signer = await importSigningIdentity({ publicKey: participant.publicKey, privateKey: secrets.signingPrivateKeyHex });
    const [publicOpRows, publicCasRows] = await Promise.all([
      loadControlOpRows(t),
      loadControlCasRows(t),
    ]);
    const evidence = listCheckpointRows(t).map(r => decodeRecord<AdmissionEvidence>(r.raw));
    const encryptedEnvelopes: Uint8Array[] = [];
    if (options.includeAppHistory ?? role.needsAppHistory ?? false) {
      for await (const row of envelopeHistory(t, state.logId)) encryptedEnvelopes.push(row.raw);
    }
    const { value, delta } = await runEphemeralHostedSession(
      {
        genesisBytes,
        signer,
        wrapKey,
        ...(epoch0Bytes ? { epochKeys: new Map([[0, epoch0Bytes]]) } : {}),
        publicOps: publicOpRows.map(r => r.raw),
        encryptedEnvelopes,
        publicCasNodes: publicCasRows,
        evidence,
        wasmModule: quickJsWasm, observationProofModules,
        sqliteWasmModule: sqliteCasWasm,
        maxSnapshotBytes: 0,
      },
      session => work(session, { participant, state }),
    );
    const publicFacts = [...delta.newPublicOps, ...delta.newEvidence.map(value => encodeRecord(value))];
    const publicCas = (delta.newPublicCasNodes ?? []).map(n => ({ hash: n.hash, bytes: n.bytes }));
    const writer: SyncWriter = { principal: null, writer: { uploader: `cloud:${participant.id}`, owner: true } };
    if (publicFacts.length > 0 || publicCas.length > 0) {
      const res = await storeSyncFacts(t, 'control', publicFacts, publicCas, writer);
      if (res.rejected || res.refused) {
        throw new HttpError(409, 'participant_export_rejected', 'The host refused control operations authored by the cloud participant.');
      }
    }
    if (delta.newEnvelopes.length > 0) {
      const res = await storeSyncFacts(t, 'mailbox', delta.newEnvelopes.map(item => item.raw), [], writer);
      if (res.rejected) {
        throw new HttpError(409, 'participant_export_rejected', 'The host refused envelopes authored by the cloud participant.');
      }
    }
    return { value, controlOpsAdded: delta.newPublicOps.length, envelopesAdded: delta.newEnvelopes.length };
  } finally {
    if (signer) destroySigningPrivateKey(signer.privateKey);
    wrapKey.privateKey.fill(0);
    wrapPrivateBytes.fill(0);
    epoch0Bytes?.fill(0);
  }
}

/** Notify every active attached cloud participant whose role implements `onDeviceAttested`. */
export async function dispatchDeviceAttestedToParticipants(
  t: Tendril,
  attestation: SignedHostAttestationV2,
): Promise<void> {
  const map = readParticipantMap(t);
  for (const id of Object.keys(map)) {
    const active = await loadActiveCloudParticipant(t, id);
    if (!active?.role.onDeviceAttested) continue;
    await active.role.onDeviceAttested(t, active.participant, attestation).catch(() => null);
  }
}

const HEADERS = { 'Cache-Control': 'private, no-store' };

/**
 * Unified pure-HTTP page route handler for `/_tendril/participants*`:
 * - `GET  _tendril/participants`             -> list active participants + registered roles
 * - `GET  _tendril/participants/:id`         -> single participant status
 * - `POST _tendril/participants/:id/connect` -> attach participant (owner)
 * - `POST _tendril/participants/:id/config`  -> update role config (owner)
 * - `POST _tendril/participants/:id/exit`    -> wipe stored keys (owner)
 * - `POST _tendril/participants/:id/:action` -> invoke role-specific HTTP push action
 */
export async function handleCloudParticipantsRequest(
  t: Tendril,
  req: Request,
  sub: string,
  principal: Principal,
): Promise<Response> {
  if (principal.kind !== 'page' || !principal.accountId || principal.role === 'display') {
    throw new HttpError(403, 'browser_account_required', 'Sign in to interact with cloud participants.');
  }
  const m = req.method;
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  const isOwner = Boolean(ownerAccount && principal.role === 'owner' && principal.accountId === ownerAccount);

  if (sub === 'participants' && m === 'GET') {
    return json({
      participants: await listCloudParticipants(t),
      roles: listRegisteredCloudParticipantRoles(),
    }, 200, HEADERS);
  }

  const singleMatch = /^participants\/([a-z][a-z0-9:_-]{0,63})$/.exec(sub);
  if (singleMatch && m === 'GET') {
    return json(await getCloudParticipantStatus(t, singleMatch[1]), 200, HEADERS);
  }

  const actionMatch = /^participants\/([a-z][a-z0-9:_-]{0,63})\/([a-z][a-z0-9_-]{0,31})$/.exec(sub);
  if (actionMatch && m === 'POST') {
    const served = req.headers.get('x-tendril-origin');
    if (!served || req.headers.get('Origin') !== served) {
      throw new HttpError(403, 'origin_forbidden', 'Invalid page origin.');
    }
    const [, id, action] = actionMatch;

    if (action === 'connect') {
      if (!isOwner) throw new HttpError(403, 'owner_required', 'Only the page owner may connect cloud participants.');
      const body = await readJson(req, 8192).catch(() => ({}));
      const kind = isPlainObject(body) && typeof body.kind === 'string' ? body.kind : id;
      const label = isPlainObject(body) && typeof body.label === 'string' ? body.label : undefined;
      const config = isPlainObject(body) ? body.config : undefined;
      const rec = await attachCloudParticipant(t, { id, kind, label, config, accountId: principal.accountId });
      return json({
        connected: true,
        id: rec.id,
        kind: rec.kind,
        publicKey: rec.publicKey,
        wrapKey: rec.wrapPublicKey,
        label: rec.label,
        config: rec.config,
      }, 201, HEADERS);
    }

    if (action === 'config') {
      if (!isOwner) throw new HttpError(403, 'owner_required', 'Only the page owner may configure cloud participants.');
      const body = await readJson(req, 8192);
      const updated = updateCloudParticipantConfig(t, id, body);
      return json({ ok: true, id: updated.id, kind: updated.kind, publicKey: updated.publicKey, config: updated.config }, 200, HEADERS);
    }

    if (action === 'exit') {
      if (!isOwner) throw new HttpError(403, 'owner_required', 'Only the page owner may disconnect cloud participants.');
      return json(detachCloudParticipant(t, id, principal.accountId), 200, HEADERS);
    }

    const stored = readStoredCloudParticipant(t, id);
    const role = stored ? getCloudParticipantRole(stored.kind) : getCloudParticipantRole(id);
    if (!role?.handleAction) throw new HttpError(404, 'participant_action_not_found', `No action "${action}" for participant "${id}".`);
    return role.handleAction({ t, req, principal, participant: stored, action, isOwner });
  }

  throw new HttpError(404, 'not_found');
}
