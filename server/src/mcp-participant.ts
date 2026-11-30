/**
 * Opt-in hosted Chronolog v2 MCP participant inside the Tendril Durable Object.
 *
 * - Zero plaintext keys and zero plaintext application data at rest:
 *   * `mcp_connections.wrapped_keys` holds the X25519-sealed `{ signingSeedHex, signingPublicKey }`; never
 *     page keys.
 *   * The hosted identity is an on-log member whose wrap key is the OAuth grant's X25519 key, so
 *     its epoch keys are ordinary `$keys` lockboxes: rotations keep it readable while connected,
 *     and disconnecting removes it from `$admission` (an administrator device signs that).
 *   * `mcp_store` holds encrypted Chronolog v2 operation envelopes (`envelope/<digest>`) and
 *     seed-sealed private CAS chunks (`priv-cas/<hash>`) only.
 * - On an authenticated `/mcp` call, the OAuth Bearer token delivers `wrapPrivateKey` in RAM ->
 *   unseals keys in RAM -> opens an ephemeral in-memory Chronolog v2 `ApplicationSession`
 *   with static `quickjs-ng` + `sqlite-cas.wasm` -> executes reducers directly from `$reducers`
 *   (no separate `domain.js` bundle!) -> exports only encrypted envelopes & sealed CAS chunks
 *   back to `mcp_store` -> discards all plaintext material in `finally`.
 */
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, computeIncludedSetDigest, decodeRecord, importSigningIdentity,
  type AdmissionEvidence, type ApplicationSession, type SignedAdmissionCheckpointPayload,
} from '@chronolog/peer-session';
import {
  computeGitCommitSha1,
  ContentAddressedStore,
  dryRunReducerUpgrade,
  MemoryBytesStore,
  putSourceTreeToCas,
  runEphemeralHostedSession,
  type SourceCommitRecord,
  type SourceTopicState,
} from '@chronolog/peer-session/kernel';
import { activeGrant } from './accounts/oauth-data';
import { allows, type PagePrincipal } from './access';
import { addActivity } from './activity';
import { notifyRosterChanged, pageAgents, reconcilePrimaryAgent, validAgentBio, validAgentHandle } from './agent-grants';
import { selectedApplication } from './application';
import { withAuthorityMutation } from './authority';
import { storeSyncFacts, type SyncWriter } from './sync-store';
import { asBytes } from './bytes';
import { isParanoid, listCheckpointRows, listControlCasRows, listControlOpRows, readStoredGenesisBytes, rosterMembers } from './control-state';
import { readControlState } from './control-replay';
import { hostRevision } from './discovery';
import { listMailboxCasRows, listMailboxEnvelopeRows } from './mailbox';
import { PUBLIC_REPLAY_LIMITS, readPublicMailboxOps } from './public-packs';
import { readSourceFileBytes } from '../../session/source.mjs';
import { HttpError, isPlainObject, json, readJson } from './http';
import {
  hexToBytes as parseHex, normalizeEd25519Pkcs8Hex, sealHostedRequests, unbase64url, x25519Pkcs8,
  unsealHostedKeys, unsealHostedRequests,
} from './mcp-crypto';
import { mcpOAuth, REQUEST_LIMIT, requireScope, string, type McpPrincipal } from './mcp-shared';
import { requireWritesOpen } from './service-state';
import { notifySetupChanged } from './setup-watch';
import type { Tendril } from './tendril';
import { canConsumeMcpCall, getAccountEntitlements, quotaError, recordAccountUsage } from './billing/entitlements';

interface McpConnectionRow {
  grant_id: string;
  handle: string;
  bio: string;
  public_key: string;
  wrapped_keys: ArrayBuffer | Uint8Array;
  label: string;
  capabilities: string;
  created_at: number;
  updated_at: number;
}

interface McpCapabilities {
  read: boolean;
  write: boolean;
  queries: string[] | null;
  commands: string[] | null;
}

const DEFAULT_CAPABILITIES: McpCapabilities = { read: true, write: true, queries: null, commands: null };
const PRIV_CAS_PREFIX = 'priv-cas/';
const HOSTED_REQUESTS_PREFIX = 'hosted-requests/';
const SNAPSHOT_PREFIX = 'snapshot/';

function validateSchemaInput(schema: any, value: unknown): string | null {
  if (!schema || typeof schema !== 'object') return null;
  if (Array.isArray(schema.anyOf)) {
    for (const option of schema.anyOf) {
      if (validateSchemaInput(option, value) === null) return null;
    }
    return 'Value does not match any allowed schema option';
  }
  if (schema.type === 'null') return value === null || value === undefined ? null : 'Expected null';
  if (schema.type === 'string') return typeof value === 'string' ? null : 'Expected string';
  if (schema.type === 'boolean') return typeof value === 'boolean' ? null : 'Expected boolean';
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value) ? null : 'Expected number';
  if (schema.type === 'integer') return typeof value === 'number' && Number.isSafeInteger(value) ? null : 'Expected integer';
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return 'Expected array';
    if (schema.items) {
      for (const item of value) {
        const err = validateSchemaInput(schema.items, item);
        if (err) return err;
      }
    }
    return null;
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'Expected object';
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(obj, reqKey) || obj[reqKey] === undefined) return `Missing required field "${reqKey}"`;
      }
    }
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, propSchema] of Object.entries(schema.properties)) {
        if (Object.hasOwn(obj, k) && obj[k] !== undefined) {
          const err = validateSchemaInput(propSchema, obj[k]);
          if (err) return `Field "${k}": ${err}`;
        }
      }
    }
    return null;
  }
  return null;
}

async function computeRequestFingerprint(kind: string, name: string, input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([kind, name, input ?? null]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return bytesToHex(hash);
}

function parseCapabilities(raw: unknown): McpCapabilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_CAPABILITIES };
  const input = raw as Record<string, unknown>;
  const list = (val: unknown): string[] | null => {
    if (val === undefined || val === null) return null;
    if (!Array.isArray(val) || val.length > 64 || val.some(x => typeof x !== 'string' || !x.trim() || x.length > 128)) {
      throw new HttpError(400, 'invalid_capabilities');
    }
    return [...new Set(val)];
  };
  return {
    read: input.read !== false,
    write: input.write !== false,
    queries: list(input.queries),
    commands: list(input.commands),
  };
}

function readStoredCapabilities(row: McpConnectionRow): McpCapabilities {
  try { return parseCapabilities(JSON.parse(row.capabilities)); }
  catch { return { ...DEFAULT_CAPABILITIES }; }
}

function prefixUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

function listSealedPrivCasRows(t: Tendril, grantId: string): Array<{ hash: string; sealed: Uint8Array }> {
  const prefix = `${PRIV_CAS_PREFIX}${grantId}/`;
  return t.db.all<{ k: string; v: ArrayBuffer | Uint8Array }>(
    'SELECT k, v FROM mcp_store WHERE k >= ? AND k < ? ORDER BY k',
    prefix,
    prefixUpperBound(prefix),
  ).map(row => ({ hash: row.k.slice(prefix.length), sealed: asBytes(row.v) }));
}

function mcpStoreBytes(t: Tendril): number {
  const storeBytes = t.db.one<{ n: number }>('SELECT COALESCE(SUM(LENGTH(v)), 0) AS n FROM mcp_store')?.n ?? 0;
  const mailboxBytes = t.db.one<{ n: number }>('SELECT COALESCE(SUM(LENGTH(raw)), 0) AS n FROM mailbox_envelopes')?.n ?? 0;
  return storeBytes + mailboxBytes;
}

/** Browser-facing opt-in enrollment and encrypted envelope sync routes under `_tendril/mcp/*`. */
/** Hosted MCP is host-trusted: a paranoid page (docs/design/PARANOID_MODE.md) neither connects nor serves it. */
async function refuseParanoid(t: Tendril): Promise<void> {
  const state = await readControlState(t);
  if (state && isParanoid(state)) {
    throw new HttpError(403, 'paranoid_hosted_mcp', 'This page is in paranoid mode, which refuses hosted MCP (the host would act for you). Run tendril agent run locally, or turn paranoid mode off.');
  }
}

export async function handlePageMcp(t: Tendril, req: Request, sub: string, principal: PagePrincipal): Promise<Response> {
  const m = req.method;
  if (!allows(principal, 'page.owner') || !principal.accountId) {
    throw new HttpError(403, 'forbidden', 'Only the page owner can manage hosted MCP connections.');
  }
  const accountId = principal.accountId;

  if (sub === 'mcp/grants' && m === 'GET') {
    const oauth = await mcpOAuth(t.env);
    const grants = oauth
      ? (await t.env.ACCOUNTS.prepare(`SELECT id,client_id,scope,wrap_public_key,created_at,expires_at
          FROM integration_oauth_grants WHERE account_id=? AND resource=? AND revoked_at IS NULL AND expires_at>?
          ORDER BY created_at DESC LIMIT 50`).bind(accountId, oauth.resource, Date.now()).all<{
            id: string; client_id: string; scope: string; wrap_public_key: string; created_at: number; expires_at: number;
          }>()).results.map(row => ({
            ...row,
            client_name: oauth.clients.find(c => c.id === row.client_id)?.name ?? row.client_id,
          }))
      : [];
    const connections = t.db.all<McpConnectionRow>('SELECT * FROM mcp_connections ORDER BY created_at').map(row => ({
      grant_id: row.grant_id,
      handle: row.handle,
      bio: row.bio,
      public_key: row.public_key,
      label: row.label,
      capabilities: readStoredCapabilities(row),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    return json({ configured: Boolean(oauth), grants, connections, application: selectedApplication(t) });
  }

  if (sub === 'mcp/connect' && m === 'POST') {
    await requireWritesOpen(t.env);
    await refuseParanoid(t);
    const oauth = await mcpOAuth(t.env);
    if (!oauth) throw new HttpError(503, 'mcp_oauth_unavailable', 'Hosted MCP OAuth is not configured on this service.');
    const body = await readJson(req, 64 * 1024);
    const grantId = string(body.grantId, 128);
    const grant = await activeGrant(t.env, oauth, grantId, accountId);
    if (!grant) throw new HttpError(404, 'grant_not_found', 'No active OAuth grant with that ID.');
    const handle = validAgentHandle(body.handle);
    const bio = validAgentBio(body.bio ?? 'Hosted MCP assistant');
    const publicKey = string(body.publicKey, 64, /^[a-f0-9]{64}$/u);
    const wrappedKeys = unbase64url(string(body.wrappedKeysBase64, 32 * 1024));
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 100) : t.db.get('name', 'Tendril');
    const capabilities = parseCapabilities(body.capabilities);
    const applicationId = selectedApplication(t).id;

    const existing = pageAgents(t).agents.find(item => item.handle.toLowerCase() === handle && item.id !== `mcp:${grantId}`);
    if (existing) throw new HttpError(409, 'agent_handle_in_use', `@${handle} is already used by another agent on this page.`);

    const alreadyConnectedPage = Boolean(t.db.one('SELECT 1 AS x FROM mcp_connections LIMIT 1'));
    if (!alreadyConnectedPage) {
      const ent = await getAccountEntitlements(t.env, accountId, t.now());
      if (ent.quotas.mcpPages !== null) {
        const countRow = await t.env.ACCOUNTS.prepare(`SELECT COUNT(DISTINCT page_id) AS n FROM mcp_connections
          WHERE account_id = ? AND page_id != ?`).bind(accountId, t.tid).first<{ n: number }>();
        const usedPages = countRow?.n ?? 0;
        if (usedPages >= ent.quotas.mcpPages) {
          throw quotaError({
            env: t.env,
            quota: 'mcp_pages',
            plan: ent.plan,
            used: usedPages,
            limit: ent.quotas.mcpPages,
            resetsAt: null,
            message: `Your ${ent.plan} plan supports hosted MCP on up to ${ent.quotas.mcpPages} ${ent.quotas.mcpPages === 1 ? 'page' : 'pages'}. Disconnect another page, upgrade, or run tendril agent run locally.`,
            localAlternative: 'Run `npm run agent` locally to connect unlimited pages without hosted MCP page limits.',
          });
        }
      }
    }

    const now = t.now();
    const copy = new Uint8Array(wrappedKeys.byteLength);
    copy.set(wrappedKeys);
    t.transaction(() => {
      t.db.run(`INSERT INTO mcp_connections(grant_id,handle,bio,public_key,wrapped_keys,label,capabilities,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(grant_id) DO UPDATE SET handle=excluded.handle,bio=excluded.bio,public_key=excluded.public_key,
          wrapped_keys=excluded.wrapped_keys,label=excluded.label,capabilities=excluded.capabilities,updated_at=excluded.updated_at`,
        grantId, handle, bio, publicKey, copy.buffer, label, JSON.stringify(capabilities), now, now);
      if (!t.db.get<string | null>('primary_agent_id', null)) {
        t.db.set('primary_agent_id', `mcp:${grantId}`);
      }
      addActivity(t, { kind: 'mcp_connect', summary: `Connected hosted MCP agent @${handle}`, by: `owner:${accountId}` });
      t.afterCommit(() => { notifyRosterChanged(t); notifySetupChanged(t); });
    });
    await t.env.ACCOUNTS.prepare(`INSERT INTO mcp_connections(page_id,grant_id,account_id,application_id,handle,public_key,label,created_at)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(page_id,grant_id) DO UPDATE SET handle=excluded.handle,public_key=excluded.public_key,label=excluded.label`)
      .bind(t.tid, grantId, accountId, applicationId, handle, publicKey, label, now).run();
    return json({ connected: true, grant_id: grantId, agent_id: `mcp:${grantId}`, handle, bio, public_key: publicKey, label, capabilities }, 201);
  }

  const delMatch = /^mcp\/([A-Za-z0-9_-]{1,128})$/.exec(sub);
  if (delMatch && m === 'DELETE') {
    const grantId = delMatch[1];
    const row = t.db.one<McpConnectionRow>('SELECT * FROM mcp_connections WHERE grant_id=?', grantId);
    if (!row) throw new HttpError(404, 'not_found', 'No hosted MCP connection for that grant.');
    t.transaction(() => {
      t.db.run('DELETE FROM mcp_connections WHERE grant_id=?', grantId);
      const privPrefix = `${PRIV_CAS_PREFIX}${grantId}/`;
      t.db.run('DELETE FROM mcp_store WHERE k >= ? AND k < ?', privPrefix, prefixUpperBound(privPrefix));
      t.db.run('DELETE FROM mcp_store WHERE k = ?', `${HOSTED_REQUESTS_PREFIX}${grantId}`);
      t.db.run('DELETE FROM mcp_store WHERE k = ?', `${SNAPSHOT_PREFIX}${grantId}`);
      reconcilePrimaryAgent(t);
      addActivity(t, { kind: 'mcp_disconnect', summary: `Disconnected hosted MCP agent @${row.handle}`, by: `owner:${accountId}` });
      t.afterCommit(() => { notifyRosterChanged(t); notifySetupChanged(t); });
    });
    await t.env.ACCOUNTS.prepare('DELETE FROM mcp_connections WHERE page_id=? AND grant_id=?').bind(t.tid, grantId).run();
    return json({ disconnected: true, grant_id: grantId });
  }

  throw new HttpError(404, 'not_found');
}

/** Refuse growth past the owner plan's hosted MCP store allowance. */
async function requireMcpStoreRoom(t: Tendril, addedBytes: number): Promise<void> {
  if (addedBytes <= 0) return;
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  const ent = ownerAccount ? await getAccountEntitlements(t.env, ownerAccount, t.now()) : null;
  const storeCap = ent?.quotas.mcpStoreBytes ?? null;
  if (storeCap === null) return;
  const used = mcpStoreBytes(t);
  if (used + addedBytes <= storeCap) return;
  throw quotaError({
    env: t.env,
    status: 413,
    quota: 'mcp_store',
    plan: ent?.plan ?? 'free',
    used,
    limit: storeCap,
    resetsAt: null,
    message: `Hosted MCP encrypted sync storage limit reached for this page (${Math.round(storeCap / (1024 * 1024))} MB on ${ent?.plan ?? 'free'}).`,
    localAlternative: 'Your local browser and native Chronolog storage are unaffected; run `npm run agent` locally or upgrade for larger hosted MCP retention.',
  });
}

/**
 * Persist what one hosted session authored: control ops merge through the
 * blind control verifier, public-log application ops and envelopes through the
 * shared mailbox store, all serialized with every other host writer. Failures
 * propagate so a call never reports success for writes the host dropped.
 */
async function exportHostedDelta(t: Tendril, grantId: string, delta: Awaited<ReturnType<typeof runEphemeralHostedSession>>['delta'],
  sealed: { requests?: Uint8Array; requestsKey: string; snapshotKey: string }, ensureCurrent: () => void): Promise<void> {
  const publicCas = ((delta as { newPublicCasNodes?: readonly { hash: string; bytes: Uint8Array }[] }).newPublicCasNodes ?? [])
    .map(node => ({ hash: node.hash, bytes: node.bytes }));
  const writer: SyncWriter = { principal: null, writer: { uploader: `mcp:${grantId}`, owner: true } };
  await withAuthorityMutation(t, async () => {
    ensureCurrent();
    await requireMcpStoreRoom(t, delta.newEnvelopes.reduce((sum, env) => sum + env.raw.byteLength, 0) +
      delta.newSealedPrivateCas.reduce((sum, item) => sum + item.sealed.byteLength, 0));
    // The same sync-v3 store every replica writes through.
    if (delta.newPublicOps.length || publicCas.length) {
      const pub = await storeSyncFacts(t, 'control', delta.newPublicOps, publicCas, writer);
      if (pub.rejected || pub.refused) throw new HttpError(409, 'mcp_export_rejected', 'The host refused operations this hosted session authored');
    }
    if (delta.newEnvelopes.length) {
      const env = await storeSyncFacts(t, 'mailbox', delta.newEnvelopes.map(item => item.raw), [], writer);
      if (env.rejected) throw new HttpError(409, 'mcp_export_rejected', 'The host refused envelopes this hosted session authored');
    }
    t.transaction(() => {
      if (sealed.requests) t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES(?, ?)', sealed.requestsKey, sealed.requests.slice().buffer);
      for (const item of delta.newSealedPrivateCas) {
        t.db.run('INSERT OR IGNORE INTO mcp_store(k, v) VALUES(?, ?)', `${PRIV_CAS_PREFIX}${grantId}/${item.hash}`, item.sealed.slice().buffer);
      }
      if (delta.prunedPrivateCasHashes.length > 32) {
        for (const oldHash of delta.prunedPrivateCasHashes) t.db.run('DELETE FROM mcp_store WHERE k = ?', `${PRIV_CAS_PREFIX}${grantId}/${oldHash}`);
      }
      if (delta.snapshot) t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES(?, ?)', sealed.snapshotKey, delta.snapshot.slice().buffer);
    });
  });
}

/**
 * A hosted identity that is not (or no longer) an on-log reader of a private page has no usable
 * key: refuse before hydrating. The runner opens the identity's `$keys` lockboxes itself with the
 * token's X25519 wrap key; post-quantum-only lockboxes stay closed (an OAuth grant carries a
 * classical X25519 key).
 */
async function requireHostedMember(t: Tendril, publicKey: string): Promise<void> {
  const state = await readControlState(t);
  if (!state || !state.genesis.privateLog) return;
  const member = rosterMembers(state).find(m => m.publicKey === publicKey);
  if (!member?.reader) throw new HttpError(403, 'mcp_not_member', 'This hosted MCP assistant is no longer a member of the page; reconnect it from the page.');
}

/**
 * Open an ephemeral in-memory Chronolog v2 `ApplicationSession` for one authenticated `/mcp`
 * call using keys unwrapped strictly in RAM from the OAuth Bearer token.
 * Runs static `quickjs-ng` + `sqlite-cas.wasm` with ZERO plaintext at rest.
 */
async function withHostedSession<T>(
  t: Tendril,
  row: McpConnectionRow,
  wrapPublicKey: string,
  wrapPrivateKey: Uint8Array,
  work: (ctx: {
    session: ApplicationSession;
    roster: ReturnType<typeof pageAgents>;
    requests: Record<string, { fingerprint: string; opId: string; materialized?: any }>;
    markRequestsDirty: () => void;
  }) => Promise<T>,
  options: { needsEventHistory?: boolean } = {},
): Promise<T> {
  const applicationId = selectedApplication(t).id;
  const genesisBytes = readStoredGenesisBytes(t);
  if (!genesisBytes) {
    throw new HttpError(409, 'application_uninitialized', 'Initialize Chronolog v2 genesis first.');
  }

  const aad = `${t.tid}:${applicationId}:${row.grant_id}`;
  const material = await unsealHostedKeys(wrapPrivateKey, wrapPublicKey, asBytes(row.wrapped_keys), aad);
  if (material.signingPublicKey !== row.public_key) {
    throw new HttpError(403, 'mcp_signer_mismatch', 'Unwrapped signing key does not match this hosted MCP connection.');
  }
  const signer = await importSigningIdentity({
    publicKey: material.signingPublicKey,
    privateKey: normalizeEd25519Pkcs8Hex(material.signingSeedHex),
  });
  const controlRevision = hostRevision(t, 'c');
  const mailboxRevision = hostRevision(t, 'm');
  const ensureCurrent = () => {
    const current = t.db.one<Pick<McpConnectionRow, 'public_key' | 'capabilities' | 'updated_at'>>(
      'SELECT public_key, capabilities, updated_at FROM mcp_connections WHERE grant_id = ?', row.grant_id);
    if (!current || current.public_key !== row.public_key || current.capabilities !== row.capabilities || current.updated_at !== row.updated_at) {
      throw new HttpError(403, 'authorization_revoked');
    }
    if (hostRevision(t, 'c') !== controlRevision || hostRevision(t, 'm') !== mailboxRevision) {
      throw new HttpError(409, 'mcp_replay_changed', 'The page changed during hosted replay. Retry the request.');
    }
  };
  await requireHostedMember(t, row.public_key);

  const casContext = `${t.tid}:${applicationId}:${row.grant_id}:${row.public_key}:cas`;
  const sealedPrivateCas = listSealedPrivCasRows(t, row.grant_id);

  const control = await readControlState(t);
  const publicLog = control !== null && !control.genesis.privateLog;
  const publicCasMap = new Map<string, { hash: string; bytes: Uint8Array }>();
  if (!publicLog) {
    for (const r of listControlCasRows(t)) publicCasMap.set(r.hash, r);
    for (const r of listMailboxCasRows(t)) if (!publicCasMap.has(r.hash)) publicCasMap.set(r.hash, r);
  }
  const loadPublicCas = (hash: string) => {
    const stored = t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM control_cas WHERE hash = ?', hash)
      ?? t.db.one<{ bytes: ArrayBuffer | Uint8Array }>('SELECT bytes FROM mailbox_cas WHERE hash = ?', hash);
    return Promise.resolve(stored === null ? null : asBytes(stored.bytes));
  };
  const admission = control?.control.admission;
  const evidence = listCheckpointRows(t).map(r => decodeRecord<AdmissionEvidence>(r.raw));
  const latest = publicLog && admission?.equivocations.length === 0 ? admission.latestCheckpoint : null;
  const checkpoint = latest?.payload as SignedAdmissionCheckpointPayload | undefined;
  // A signed replay checkpoint can stand in for the prefix only when it covers the active frontier.
  const checkpointTime = Number(checkpoint?.closedThroughMs);
  const afterMs = checkpoint?.derivation?.runtime === 'chronolog/replay/v1' && Number.isSafeInteger(checkpointTime) &&
    admission?.closedThroughMs === BigInt(checkpointTime) &&
    checkpoint.includedSetDigest === computeIncludedSetDigest([...admission.includedOpIds])
    ? checkpointTime
    : undefined;
  const controlPublicOpRows = listControlOpRows(t).filter(r => afterMs === undefined || r.author_ts > afterMs);
  const mailboxPublicOpRows = publicLog
    ? await readPublicMailboxOps(t, control.logId, afterMs === undefined ? {} : { afterMs })
    : [];
  const publicOps = [...controlPublicOpRows.map(r => r.raw), ...mailboxPublicOpRows.map(r => r.raw)];
  const publicBytes = publicOps.reduce((sum, raw) => sum + raw.byteLength, 0);
  if (publicLog && (publicBytes > PUBLIC_REPLAY_LIMITS.bytes || publicOps.length > PUBLIC_REPLAY_LIMITS.operations)) {
    throw new HttpError(413, 'public_history_too_large', 'The requested public replay exceeds the hosted budget. Use a local peer.');
  }
  const envelopeRows = publicLog ? [] : listMailboxEnvelopeRows(t);
  const admittedCheckpoint = afterMs !== undefined && latest !== null ? {
    evidence: latest,
    ...(options.needsEventHistory ? { replayCovered: {
      bytes: PUBLIC_REPLAY_LIMITS.bytes - publicBytes,
      operations: PUBLIC_REPLAY_LIMITS.operations - publicOps.length,
    } } : {}),
  } : undefined;
  ensureCurrent();

  const snapshotKey = `${SNAPSHOT_PREFIX}${row.grant_id}`;
  const savedSnapRow = options.needsEventHistory || admittedCheckpoint !== undefined
    ? null
    : t.db.one<{ v: ArrayBuffer | Uint8Array }>('SELECT v FROM mcp_store WHERE k=?', snapshotKey);
  const materializedSnapshot = savedSnapRow ? asBytes(savedSnapRow.v) : undefined;

  const requestsKey = `${HOSTED_REQUESTS_PREFIX}${row.grant_id}`;
  const requestsContext = `${t.tid}:${applicationId}:${row.grant_id}:${row.public_key}:requests`;
  let requests: Record<string, { fingerprint: string; opId: string; materialized?: any }> = {};
  let requestsDirty = false;
  const savedReqRow = t.db.one<{ v: ArrayBuffer | Uint8Array }>('SELECT v FROM mcp_store WHERE k=?', requestsKey);
  if (savedReqRow) {
    const opened = await unsealHostedRequests(material.signingSeedHex, requestsContext, asBytes(savedReqRow.v));
    if (opened) {
      try { requests = JSON.parse(new TextDecoder().decode(opened)); } catch { requests = {}; }
    }
  }

  // The runner copies the wrap key, opens the lockboxes addressed to it, and zeroes both before returning.
  const wrapKey = { publicKey: wrapPublicKey, privateKey: x25519Pkcs8(wrapPrivateKey) };
  try {
    const { value, delta } = await runEphemeralHostedSession(
      {
        genesisBytes,
        signer,
        wrapKey,
        publicOps,
        encryptedEnvelopes: envelopeRows.map(r => r.raw),
        publicCasNodes: [...publicCasMap.values()],
        ...(publicLog ? { loadPublicCas } : {}),
        sealedPrivateCas,
        evidence,
        ...(materializedSnapshot ? { materializedSnapshot } : {}),
        ...(admittedCheckpoint === undefined ? {} : { admittedCheckpoint, maxSnapshotBytes: 0 }),
        wasmModule: quickJsWasm,
        sqliteWasmModule: sqliteCasWasm,
        unsealPrivateCas: (hash, sealed) => unsealHostedRequests(material.signingSeedHex, `${casContext}:${hash}`, sealed),
        sealPrivateCas: (hash, plain) => sealHostedRequests(material.signingSeedHex, `${casContext}:${hash}`, plain),
      },
      session => work({ session, roster: pageAgents(t), requests, markRequestsDirty: () => { requestsDirty = true; } }),
    );
    const sealedRequests = requestsDirty
      ? await sealHostedRequests(material.signingSeedHex, requestsContext, new TextEncoder().encode(JSON.stringify(requests)))
      : undefined;
    await exportHostedDelta(t, row.grant_id, delta, { requests: sealedRequests, requestsKey, snapshotKey }, ensureCurrent);
    return value;
  } catch (error) {
    if (error instanceof Error && error.message === 'REPLAY_HISTORY_READ_LIMIT') {
      throw new HttpError(413, 'public_history_too_large', 'The requested event history exceeds the hosted replay budget. Replay it on a local peer.');
    }
    if (error instanceof Error && (error.message.startsWith('CHECKPOINT_') || error.message.startsWith('HOSTED_CHECKPOINT_') ||
        error.message.startsWith('REPLAY_COVERAGE_') || error.message === 'HOSTED_PUBLIC_REPLAY_INCOMPLETE' ||
        error.message.startsWith('MISSING_DEPENDENCY:') || error.message.startsWith('CAS_BLOB_MISSING_NODE:'))) {
      throw new HttpError(409, 'mcp_replay_incomplete', 'Hosted MCP could not reconstruct the required public state. Verify the checkpoint and its dependencies or use a local peer.');
    }
    throw error;
  } finally {
    wrapKey.privateKey.fill(0);
  }
}

/** DO-side handler for authenticated `/mcp` and `/v1/apps/:appId/*` calls. */
export async function mcpRequest(t: Tendril, req: Request): Promise<Response> {
  const payload = await readJson<{
    principal: Omit<McpPrincipal, 'wrapPrivateKey'> & { wrapPrivateKeyBase64: string | null };
    applicationId: string;
    method: string;
    params: Record<string, unknown>;
  }>(req, REQUEST_LIMIT + 4096);

  const principal: McpPrincipal = {
    ...payload.principal,
    wrapPrivateKey: payload.principal.wrapPrivateKeyBase64 ? unbase64url(payload.principal.wrapPrivateKeyBase64) : null,
  };
  const { applicationId, method, params } = payload;

  if (t.db.get('disabled', false) || t.db.get<string | null>('owner_account', null) !== principal.account ||
      selectedApplication(t).id !== applicationId || principal.expires <= Date.now()) {
    throw new HttpError(404, 'application_not_connected');
  }
  const conn = t.db.one<McpConnectionRow>('SELECT * FROM mcp_connections WHERE grant_id=?', principal.grant);
  if (!conn) throw new HttpError(404, 'application_not_connected', 'This page is not connected to this OAuth grant.');
  await refuseParanoid(t);
  const caps = readStoredCapabilities(conn);

  const oauth = await mcpOAuth(t.env);
  const checkGrant = async (scope: string) => {
    requireScope(principal, scope);
    const grant = oauth && await activeGrant(t.env, oauth, principal.grant, principal.account);
    if (!grant?.scope.split(' ').includes(scope) || grant.client_id !== principal.client) {
      throw new HttpError(403, 'authorization_revoked');
    }
  };

  // Preserve the trusted admission decision across OAuth checks and serialized work.
  // A grant that expires or is revoked while this call waits must not turn an
  // already-admitted complimentary call into billable usage.
  const authorizedAt = t.now();
  const ent = await getAccountEntitlements(t.env, principal.account, authorizedAt);
  const mcpComplimentary = Boolean(ent.premiumGrant);
  const mcpCheck = canConsumeMcpCall(ent);
  if (!mcpCheck.allowed) {
    const cap = ent.quotas.mcpCallsPerMonth ?? 0;
    const isPaygCapped = ent.paygEnabled && !ent.overage.withinSpendCap;
    throw quotaError({
      env: t.env,
      status: 429,
      quota: 'mcp_calls',
      plan: ent.plan,
      used: ent.usage.mcpCalls,
      limit: cap,
      resetsAt: ent.usage.resetsAt,
      message: isPaygCapped
        ? `Monthly pay-as-you-go spend cap reached on ${ent.plan}. Raise or disable your spend cap in billing settings, or use a local agent.`
        : `Monthly hosted MCP call allowance reached (${ent.usage.mcpCalls}/${cap} on ${ent.plan}).`,
      localAlternative: 'Run `npm run agent` locally for unlimited zero-host-quota access, or self-host on your own Cloudflare account.',
    });
  }

  // Account when work is metered, so queued calls do not land in a closed month.
  // The captured grant decision remains stable even across same-ms revocation.
  const meterCall = () => {
    t.ctx.waitUntil(recordAccountUsage(t.env, principal.account, { mcpCalls: 1 }, t.now(), { mcpComplimentary }));
  };

  if (method === 'agents_list') {
    await checkGrant('applications:read');
    meterCall();
    const roster = pageAgents(t);
    return json({ value: { applicationId, pageId: t.tid, self: `mcp:${conn.grant_id}`, selfHandle: conn.handle, ...roster } });
  }

  if (method === 'describe_application') {
    await checkGrant('applications:read');
    meterCall();
    let described: { queries: readonly any[]; commands: readonly any[] } | null = null;
    let topics: Record<string, unknown> = {};
    let sqlSchemas: Record<string, unknown> = {};
    let admissionSummary: { openReaders: boolean; openWriters: boolean; memberCount: number } | null = null;
    if (principal.wrapPrivateKey && readStoredGenesisBytes(t)) {
      const inspected = await t.serializeMcp(() =>
        withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
          const desc = await session.describe().catch(() => null);
          const redTopics = (session.topic('$reducers') as { topics?: Record<string, any> } | null)?.topics ?? {};
          const appTopics: Record<string, unknown> = {};
          const schemas: Record<string, unknown> = {};
          for (const [name, binding] of Object.entries(redTopics)) {
            if (name.startsWith('$')) continue;
            appTopics[name] = binding;
            if (caps.read && binding?.module === 'chronolog/sql') {
              const s = await session.query(name, { kind: 'schema' } as any).catch(() => null);
              if (s?.value) {
                const sv = s.value as Record<string, unknown>;
                schemas[name] = {
                  schemaVersion: sv.schemaVersion ?? 0,
                  allowUserDdl: sv.allowUserDdl !== false,
                  tables: sv.tables ?? [],
                  policies: sv.policies ?? {},
                };
              }
            }
          }
          const perms = session.admission.roster();
          return {
            desc,
            appTopics,
            schemas,
            admissionSummary: {
              openReaders: Boolean(perms?.openReaders),
              openWriters: Boolean(perms?.openWriters),
              memberCount: Array.isArray(perms?.members) ? perms.members.length : 0,
            },
          };
        }),
      ).catch(() => null);
      if (inspected) {
        described = inspected.desc;
        topics = inspected.appTopics;
        sqlSchemas = inspected.schemas;
        admissionSummary = inspected.admissionSummary;
      }
    }
    const configTools = t.db.get<{ tools?: { queries?: any[]; commands?: any[] } } | null>('application_configuration', null)?.tools;
    const rawQueries = described?.queries ?? configTools?.queries ?? [];
    const rawCommands = described?.commands ?? configTools?.commands ?? [];
    const queries = caps.read ? rawQueries.filter(q => !caps.queries || caps.queries.includes(q.name)) : [];
    const commands = caps.write ? rawCommands.filter(c => !caps.commands || caps.commands.includes(c.name)) : [];
    const roster = pageAgents(t);
    return json({
      value: {
        applicationId,
        pageId: t.tid,
        label: conn.label,
        hostedParticipant: {
          agentId: `mcp:${conn.grant_id}`,
          handle: conn.handle,
          bio: conn.bio,
          publicKey: conn.public_key,
          isPrimary: roster.primary_agent_id === `mcp:${conn.grant_id}`,
          keyCustody: 'oauth-token-wrapped',
        },
        roster,
        topics,
        sqlSchemas,
        ...(admissionSummary ? { admissionSummary } : {}),
        queries,
        commands,
        builtinTools: ['agents_list', 'agent_message', 'agent_feed', 'query_sql', 'query_as_of', 'list_conflicts', 'propose_sql_branch', 'query_multiple_applications', 'read_application_events', 'inspect_application_operation'],
      },
    });
  }

  if (!principal.wrapPrivateKey) {
    throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
  }

  return t.serializeMcp(async () => {
    if (method === 'read_application_events') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const topics = Array.isArray(params.topics) ? params.topics.map(v => string(v, 128)) : undefined;
        const limit = params.limit === undefined ? 50 : Math.min(256, Math.max(1, Number(params.limit)));
        const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
        const view = await session.readView();
        try {
          const result = await view.readEvents({ ...(topics?.length ? { topics } : {}), limit, ...(cursor ? { cursor } : {}) });
          return json({ value: { revision: view.revision, value: result } });
        } finally {
          await view.release();
        }
      }, { needsEventHistory: true });
    }

    if (method === 'inspect_application_operation') {
      await checkGrant('applications:read');
      meterCall();
      const operationId = string(params.operationId, 512);
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const op = await session.operations.get(operationId);
        return json({ value: { operationId, operation: op ? await op.inspect() : null } });
      }, { needsEventHistory: true });
    }

    if (method === 'query_sql') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const sql = string(params.sql, 8192);
      const sqlParams = Array.isArray(params.params) ? params.params : [];
      const format = params.format === 'rows' ? 'rows' : 'objects';
      const requestedTopic = typeof params.topic === 'string' && params.topic.trim() ? params.topic.trim() : null;
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const redTopics = (session.topic('$reducers') as { topics?: Record<string, any> } | null)?.topics ?? {};
        let targetTopic = requestedTopic;
        if (!targetTopic) {
          const sqlTopics = Object.entries(redTopics)
            .filter(([name, binding]) => !name.startsWith('$') && binding?.module === 'chronolog/sql')
            .map(([name]) => name);
          if (sqlTopics.length === 1) targetTopic = sqlTopics[0];
          else if (sqlTopics.includes('sql')) targetTopic = 'sql';
          else if (sqlTopics.length === 0) {
            // Fall back to a single non-control custom SQL topic (e.g. `@app/memory`)
            const appTopics = Object.keys(redTopics).filter(name => !name.startsWith('$') && !name.startsWith('agent/') && (redTopics[name] as any)?.module !== 'chronolog/source');
            if (appTopics.length === 1) targetTopic = appTopics[0];
          }
        }
        if (!targetTopic) {
          throw new HttpError(400, 'sql_topic_required', 'Specify "topic" because this page has zero or multiple SQL topics.');
        }
        try {
          const result = await session.query(targetTopic, { sql, params: sqlParams, format } as any);
          return json({ value: { topic: targetTopic, revision: result.revision, value: result.value } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/not authorized|authorization denied|readonly/i.test(msg)) {
            throw new HttpError(403, 'sql_read_only', 'query_sql only permits read-only SQL queries.');
          }
          throw new HttpError(400, 'sql_query_failed', msg);
        }
      }, { needsEventHistory: /\bchronolog_history\b/iu.test(sql) });
    }

    if (method === 'query_as_of') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const targetTopic = string(params.topic, 128);
      const hasOpId = typeof params.opId === 'string' && /^[0-9a-f]{64}$/u.test(params.opId);
      const hasTs = typeof params.atTimestampMs === 'number' && Number.isSafeInteger(params.atTimestampMs) && params.atTimestampMs >= 0;
      if (!hasOpId && !hasTs) {
        throw new HttpError(400, 'invalid_arguments', 'Supply either a 64-hex "opId" or nonnegative integer "atTimestampMs".');
      }
      const target = hasOpId ? { opId: params.opId as string } : { atTimestampMs: BigInt(params.atTimestampMs as number) };
      const queryInput = typeof params.sql === 'string'
        ? { sql: string(params.sql, 8192), params: Array.isArray(params.params) ? params.params : [], format: params.format === 'rows' ? 'rows' : 'objects' }
        : (params.input ?? null);
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        try {
          const result = await session.queryAsOf(targetTopic, queryInput as any, target);
          return json({ value: { topic: targetTopic, targetOpId: result.targetOpId, revision: result.revision, value: result.value } });
        } catch (err) {
          throw new HttpError(400, 'time_travel_query_failed', err instanceof Error ? err.message : String(err));
        }
      }, { needsEventHistory: true });
    }

    if (method === 'list_conflicts') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const requestedTopic = typeof params.topic === 'string' && params.topic.trim() ? params.topic.trim() : null;
      const unresolvedOnly = params.unresolvedOnly !== false;
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const redTopics = (session.topic('$reducers') as { topics?: Record<string, any> } | null)?.topics ?? {};
        let targetTopic = requestedTopic;
        if (!targetTopic) {
          const sqlTopics = Object.entries(redTopics)
            .filter(([name, binding]) => !name.startsWith('$') && binding?.module === 'chronolog/sql')
            .map(([name]) => name);
          if (sqlTopics.length === 1) targetTopic = sqlTopics[0];
          else if (sqlTopics.includes('sql')) targetTopic = 'sql';
        }
        if (!targetTopic) {
          throw new HttpError(400, 'sql_topic_required', 'Specify "topic" because this page has zero or multiple SQL topics.');
        }
        const result = await session.query(targetTopic, { kind: 'conflicts', unresolvedOnly } as any);
        return json({ value: { topic: targetTopic, revision: result.revision, value: result.value } });
      });
    }

    if (method === 'propose_sql_branch') {
      await checkGrant('applications:write');
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      meterCall();
      const title = string(params.title, 200);
      const operationId = string(params.operationId, 512);
      const rawStmts = Array.isArray(params.statements) ? params.statements : [];
      if (rawStmts.length === 0 || rawStmts.length > 32) {
        throw new HttpError(400, 'invalid_arguments', 'Supply 1..32 SQL statements.');
      }
      const requestedTopic = typeof params.topic === 'string' && params.topic.trim() ? params.topic.trim() : null;
      const requestedWorkflow = typeof params.workflowTopic === 'string' && params.workflowTopic.trim() ? params.workflowTopic.trim() : null;
      const withRowGuards = params.withRowGuards !== false;
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const redTopics = (session.topic('$reducers') as { topics?: Record<string, any> } | null)?.topics ?? {};
        let sqlTopic = requestedTopic;
        if (!sqlTopic) {
          const sqlTopics = Object.entries(redTopics)
            .filter(([name, binding]) => !name.startsWith('$') && binding?.module === 'chronolog/sql')
            .map(([name]) => name);
          if (sqlTopics.length === 1) sqlTopic = sqlTopics[0];
        }
        if (!sqlTopic) throw new HttpError(400, 'sql_topic_required', 'Specify "topic" for the target SQL database.');

        let workflowTopic = requestedWorkflow;
        if (!workflowTopic) {
          const wfTopics = Object.entries(redTopics)
            .filter(([name, binding]) => !name.startsWith('$') && binding?.module === 'chronolog/workflow')
            .map(([name]) => name);
          if (wfTopics.length === 1) workflowTopic = wfTopics[0];
          else if (wfTopics.includes('proposals')) workflowTopic = 'proposals';
        }
        if (!workflowTopic) {
          throw new HttpError(400, 'workflow_topic_required', 'This page does not bind a chronolog/workflow topic (or specify "workflowTopic").');
        }

        const branch = await session.forkSql(sqlTopic);
        try {
          for (const item of rawStmts) {
            if (!item || typeof item !== 'object' || typeof (item as any).sql !== 'string') {
              throw new HttpError(400, 'invalid_statement', 'Each statement must have a sql string.');
            }
            const stmtSql = string((item as any).sql, 8192);
            const stmtParams = Array.isArray((item as any).params) ? (item as any).params : [];
            branch.exec(stmtSql, stmtParams, { mode: 'user' });
          }
          const proposal = branch.toProposal({ withRowGuards });
          const proposalId = crypto.randomUUID();
          const summary = {
            totalChanges: proposal.diff.tables.reduce((s, tbl) => s + tbl.inserted.length + tbl.updated.length + tbl.deleted.length, 0),
            inserted: proposal.diff.tables.reduce((s, tbl) => s + tbl.inserted.length, 0),
            updated: proposal.diff.tables.reduce((s, tbl) => s + tbl.updated.length, 0),
            deleted: proposal.diff.tables.reduce((s, tbl) => s + tbl.deleted.length, 0),
            changedPages: proposal.diff.merkle.totalChangedPages,
            tables: proposal.diff.tables.map(tbl => ({
              table: tbl.table,
              inserted: tbl.inserted.length,
              updated: tbl.updated.length,
              deleted: tbl.deleted.length,
            })),
          };
          const op = await session.command(`${workflowTopic}:create`, {
            id: proposalId,
            title,
            payload: {
              kind: 'sql-branch-proposal',
              sqlTopic,
              statements: proposal.statements,
              preconditions: proposal.preconditions,
              summary,
              diff: proposal.diff,
            },
          }, { operationId });
          const mat = await op.materialized();
          return json({
            value: {
              proposalId,
              workflowTopic,
              sqlTopic,
              opId: op.id,
              outcome: mat.outcome,
              rejectionCode: mat.rejectionCode,
              summary,
            },
          });
        } finally {
          branch.close();
        }
      });
    }

    if (method === 'source_tree' || method === 'source_read' || method === 'source_log' || method === 'source_diff') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const state = session.topic('source') as SourceTopicState | null;
        if (!state || state.format !== 'chronolog-source/v1') {
          throw new HttpError(404, 'source_not_initialized', 'This Tendril does not have a self-hosted `source` topic initialized yet.');
        }
        const resolveCommit = (ref?: unknown): SourceCommitRecord | null => {
          const r = typeof ref === 'string' && ref.trim() ? ref.trim() : `refs/heads/${state.defaultBranch || 'main'}`;
          const sha = state.refs[r] ?? state.refs[`refs/heads/${r}`] ?? state.refs[`refs/tags/${r}`] ?? (state.commits[r] ? r : null);
          return sha ? (state.commits[sha] ?? null) : null;
        };
        if (method === 'source_log') {
          const limit = typeof params.limit === 'number' && Number.isSafeInteger(params.limit) ? Math.min(Math.max(params.limit, 1), 64) : 20;
          const res = await session.query('source', { kind: 'log', ...(typeof params.ref === 'string' ? { ref: params.ref } : {}), limit });
          const pub = await session.query('source', { kind: 'published' });
          return json({ value: { ...(res.value as Record<string, unknown>), ...(pub.value as Record<string, unknown>) } });
        }
        if (method === 'source_diff') {
          const res = await session.query('source', {
            kind: 'diff',
            ...(typeof params.base === 'string' ? { base: params.base } : {}),
            ...(typeof params.head === 'string' ? { head: params.head } : {}),
          });
          return json({ value: res.value });
        }
        const commit = resolveCommit(params.ref);
        if (!commit) return json({ value: { initialized: true, commitSha: null, files: [] } });
        if (method === 'source_tree') {
          const files = Object.entries(commit.files ?? {})
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([path, meta]) => ({ path, bytes: meta.bytes, mode: meta.mode ?? '100644', casRef: meta.casRef }));
          return json({ value: { commitSha: commit.gitSha, treeSha: commit.treeSha, treeRef: commit.treeRef, published: state.published ?? null, files } });
        }
        // source_read
        const filePath = string(params.path, 512).replace(/^\/+/u, '');
        const entry = commit.files?.[filePath];
        if (!entry) throw new HttpError(404, 'source_file_not_found', `File ${filePath} not found at ${commit.gitSha.slice(0, 10)}`);
        const bytes = await readSourceFileBytes(session, commit, filePath, { state });
        if (!bytes) throw new HttpError(404, 'source_blob_unavailable', `Source bytes for ${filePath} are not synced to hosted MCP yet.`);
        return json({ value: { path: filePath, commitSha: commit.gitSha, bytes: bytes.byteLength, content: new TextDecoder().decode(bytes) } });
      });
    }

    if (method === 'source_commit') {
      await checkGrant('applications:write');
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      meterCall();
      const rawPatch = params.patch;
      if (!isPlainObject(rawPatch) || Object.keys(rawPatch).length === 0 || Object.keys(rawPatch).length > 64) {
        throw new HttpError(400, 'invalid_patch', 'Provide 1..64 file entries in patch.');
      }
      const message = string(params.message, 4096);
      const operationId = string(params.operationId, 512);
      const targetRefOverride = typeof params.ref === 'string' && params.ref.trim() ? params.ref.trim() : undefined;
      const dryRunPath = typeof params.dryRunReducerPath === 'string' && params.dryRunReducerPath.trim() ? params.dryRunReducerPath.trim().replace(/^\/+/u, '') : undefined;

      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        const state = session.topic('source') as SourceTopicState | null;
        const privateLog = Boolean(session.genesis?.privateLog);
        const partition = privateLog ? 'private' : 'public';
        const defaultBranch = state?.defaultBranch || 'main';
        const targetRef = targetRefOverride ?? `refs/heads/${defaultBranch}`;
        const currentSha = state?.refs?.[targetRef] ?? null;
        const currentCommit = currentSha ? (state?.commits?.[currentSha] ?? null) : null;

        const nextFiles: Record<string, Uint8Array> = {};
        const nextModes: Record<string, '100755' | '120000'> = currentCommit?.fileModes ? { ...currentCommit.fileModes } : {};
        if (currentCommit && state) {
          for (const path of Object.keys(currentCommit.files ?? {})) {
            const bytes = await readSourceFileBytes(session, currentCommit, path, { state });
            if (!bytes) throw new HttpError(409, 'source_incomplete', `Existing file ${path} bytes unavailable for commit.`);
            nextFiles[path] = bytes;
          }
        }
        const enc = new TextEncoder();
        for (const [rawPath, content] of Object.entries(rawPatch)) {
          const cleanPath = rawPath.replace(/^\/+/u, '');
          if (!cleanPath || cleanPath.includes('..') || cleanPath.includes('\\')) throw new HttpError(400, 'invalid_path', `Invalid source path: ${rawPath}`);
          if (!privateLog && /(?:^|\/)(?:\.env(?:\..+)?|\.tendriller|wrap-key\.json|node_modules)|\.(?:pem|key|p12)$/iu.test(cleanPath)) {
            throw new HttpError(400, 'source_secret_blocked', `Refusing sensitive path on public source: ${cleanPath}`);
          }
          if (content === null) {
            delete nextFiles[cleanPath];
            delete nextModes[cleanPath];
          } else if (typeof content === 'string') {
            nextFiles[cleanPath] = enc.encode(content);
          } else {
            throw new HttpError(400, 'invalid_patch', `Patch value for ${cleanPath} must be string or null.`);
          }
        }

        if (dryRunPath) {
          const candidate = nextFiles[dryRunPath];
          if (!candidate) throw new HttpError(400, 'dry_run_missing', `dryRunReducerPath ${dryRunPath} does not exist in patched tree.`);
          const dry = await dryRunReducerUpgrade({
            specifier: `@app/${dryRunPath}`,
            source: new TextDecoder().decode(candidate),
            wasmModule: quickJsWasm,
          });
          if (!dry.ok) throw new HttpError(400, 'reducer_dry_run_failed', `Reducer dry-run failed for ${dryRunPath}: ${dry.error ?? 'invalid module'}`);
        }

        const scratchCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
        const stored = await putSourceTreeToCas(scratchCas, nextFiles, partition, Object.keys(nextModes).length ? nextModes : undefined);
        const nowSec = Math.floor(Date.now() / 1000);
        const identity = { name: conn.handle || 'Tendriller MCP', email: `${conn.handle || 'mcp'}@tendriller.local`, timestampSec: nowSec, tzOffset: '+0000' };
        const finalMessage = message.endsWith('\n') ? message : `${message}\n`;
        const gitSha = computeGitCommitSha1({
          treeSha: stored.treeSha,
          parents: currentSha ? [currentSha] : [],
          author: identity,
          committer: identity,
          message: finalMessage,
        });
        const commit: SourceCommitRecord = {
          gitSha,
          treeSha: stored.treeSha,
          treeRef: stored.treeRef,
          ...(Object.keys(nextModes).length ? { fileModes: nextModes } : {}),
          files: stored.fileEntries,
          parents: currentSha ? [currentSha] : [],
          author: identity,
          committer: identity,
          message: finalMessage,
        };
        const casNodes: { hash: string; bytes: Uint8Array; partition: 'public' | 'private' }[] = [];
        for (const hash of await scratchCas.reachable([stored.treeHash])) {
          const raw = await scratchCas.getRaw(hash, partition);
          if (raw) casNodes.push({ hash, bytes: raw, partition });
        }
        const inlineBlobs: Record<string, string> = {};
        if (privateLog) {
          for (const [p, bytes] of Object.entries(stored.normalizedFiles)) {
            const refKey = stored.fileEntries[p]!.casRef;
            if (bytes.byteLength <= 192 * 1024 && !state?.inlineBlobs?.[refKey]) {
              let bin = '';
              for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              inlineBlobs[refKey] = btoa(bin);
            }
          }
        }
        await session.mergeFacts({ publicOps: [], encryptedEnvelopes: [], casNodes, retentions: [], evidence: [] });
        const op = await session.submit({
          operationId,
          updates: [{
            topic: 'source',
            input: {
              action: 'push',
              ref: targetRef,
              expectedOldSha: currentSha,
              newSha: gitSha,
              commits: [commit],
              ...(Object.keys(inlineBlobs).length ? { inlineBlobs } : {}),
            } as any,
          }],
        });
        const materialized = await op.materialized();
        return json({
          value: {
            operationId,
            opId: op.id,
            ref: targetRef,
            commitSha: gitSha,
            treeSha: stored.treeSha,
            treeRef: stored.treeRef,
            dryRunVerified: Boolean(dryRunPath),
            materialized,
          },
        });
      });
    }

    if (method === 'query_application' || method === 'agent_feed') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const queryName = method === 'agent_feed' ? 'agentFeed' : string(params.query, 128);
      if (method === 'query_application' && caps.queries && !caps.queries.includes(queryName)) {
        throw new HttpError(403, 'operation_not_approved');
      }
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session }) => {
        if (method === 'agent_feed') {
          const view = await session.readView();
          try {
            const batch = await view.readEvents({ topics: ['agent/message', 'agent/receipt'], limit: 256 });
            return json({ value: { revision: view.revision, value: deriveAgentFeed([...batch.events]) } });
          } finally {
            await view.release();
          }
        }
        try {
          let result;
          try {
            result = await session.query(queryName, (params.input ?? null) as any);
          } catch (firstErr) {
            const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
            if (!firstMsg.startsWith('APPLICATION_QUERY_UNKNOWN') || queryName.includes(':')) throw firstErr;
            const topics = Object.keys((session.topic('$reducers') as any)?.topics ?? {})
              .filter(name => !name.startsWith('$') && !name.startsWith('agent/'));
            if (topics.length !== 1) throw firstErr;
            result = await session.query(`${topics[0]}:${queryName}`, (params.input ?? null) as any);
          }
          return json({ value: { revision: result.revision, value: result.value } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.startsWith('APPLICATION_QUERY_UNKNOWN')) throw new HttpError(404, 'query_not_found', `Unknown query "${queryName}".`);
          throw new HttpError(400, 'invalid_input', msg);
        }
      }, { needsEventHistory: method === 'agent_feed' });
    }

    if (method === 'call_application_command' || method === 'agent_message') {
      await checkGrant('applications:write');
      await requireWritesOpen(t.env);
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      if (ent.quotas.mcpStoreBytes !== null && mcpStoreBytes(t) >= ent.quotas.mcpStoreBytes) {
        throw quotaError({
          env: t.env,
          status: 413,
          quota: 'mcp_store',
          plan: ent.plan,
          used: mcpStoreBytes(t),
          limit: ent.quotas.mcpStoreBytes,
          resetsAt: null,
          message: `Hosted MCP encrypted sync storage limit reached for this page (${Math.round(ent.quotas.mcpStoreBytes / (1024 * 1024))} MB on ${ent.plan}).`,
          localAlternative: 'Your local browser and native Chronolog storage are unaffected; run `npm run agent` locally or upgrade for larger hosted MCP retention.',
        });
      }
      meterCall();
      const operationId = string(params.operationId, 512);
      return withHostedSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, async ({ session, roster, requests, markRequestsDirty }) => {
        const fingerprint = await computeRequestFingerprint(
          method,
          method === 'call_application_command' ? string(params.command, 128) : 'agent_message',
          method === 'call_application_command' ? (params.input ?? null) : {
            channel: params.channel === 'agents' ? 'agents' : 'chat',
            text: params.text ?? null,
            to: params.to ?? [],
          },
        );
        const existingReq = requests[operationId];
        if (existingReq) {
          if (existingReq.fingerprint !== fingerprint) {
            throw new HttpError(409, 'operation_id_conflict', 'operationId was already used for a different request.');
          }
          const prior = await session.operations.get(existingReq.opId);
          if (prior) {
            const inspected = await prior.inspect();
            const materialized = inspected.materialized ?? existingReq.materialized ?? await prior.materialized({ timeoutMs: 5_000 }).catch(() => ({ outcome: 'accepted', events: [] }));
            return json({
              value: {
                operationId,
                opId: prior.id,
                author: conn.public_key,
                handle: conn.handle,
                stored: inspected.stored,
                materialized,
                excluded: inspected.excluded ?? false,
              },
            });
          }
        }
        let op;
        if (method === 'agent_message') {
          const channel = params.channel === 'agents' ? 'agents' : 'chat';
          const textVal = string(params.text, 8000);
          const toInput = Array.isArray(params.to) ? params.to : [];
          const toHex = (raw: string): string => {
            if (/^[a-f0-9]{64}$/iu.test(raw)) return raw.toLowerCase();
            const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
            const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
            const bin = atob(padded);
            if (bin.length !== 32) throw new HttpError(400, 'invalid_agent_key', 'Agent public key is not a valid 32-byte Ed25519 key.');
            let out = '';
            for (let i = 0; i < 32; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0');
            return out;
          };
          const resolvedTo = toInput.map((target: unknown) => {
            if (target === '*') return '*';
            const raw = string(target, 128);
            if (/^[a-f0-9]{64}$/iu.test(raw)) return raw.toLowerCase();
            if (/^[A-Za-z0-9+/_-]{43,44}={0,2}$/u.test(raw)) return toHex(raw);
            const handle = raw.replace(/^@+/, '').toLowerCase();
            const hit = roster.agents.find(a => a.handle === handle);
            if (!hit) throw new HttpError(404, 'unknown_agent_handle', `No agent @${handle} on this page.`);
            return toHex(hit.public_key);
          });
          op = await session.submit({
            updates: [{
              topic: 'agent/message',
              input: {
                channel,
                to: resolvedTo,
                text: textVal,
                ...(params.data !== undefined ? { data: params.data as any } : {}),
                ...(Array.isArray(params.attachments) ? { attachments: params.attachments as any } : {}),
                ...(isPlainObject(params.inReplyTo) ? { inReplyTo: params.inReplyTo as any } : {}),
                hopCount: typeof params.hopCount === 'number' ? params.hopCount : 0,
                expectReply: params.expectReply !== false,
                ...(params.replyToUser === true ? { replyToUser: true } : {}),
              },
            }],
            operationId,
          });
        } else {
          const commandName = string(params.command, 128);
          if (caps.commands && !caps.commands.includes(commandName)) {
            throw new HttpError(403, 'operation_not_approved');
          }
          const described = await session.describe().catch(() => null);
          const redTopicsMap = ((session.topic('$reducers') as any)?.topics ?? {}) as Record<string, any>;
          const appTopics = Object.keys(redTopicsMap)
            .filter(name => !name.startsWith('$') && !name.startsWith('agent/') && redTopicsMap[name]?.module !== 'chronolog/source');
          const colonIdx = commandName.indexOf(':');
          const cmdSpec = described?.commands.find(c => c.name === commandName)
            ?? (colonIdx > 0 && appTopics.length === 1 && commandName.slice(0, colonIdx) === appTopics[0]
              ? described?.commands.find(c => c.name === commandName.slice(colonIdx + 1))
              : undefined)
            ?? (colonIdx < 0 && appTopics.length === 1
              ? described?.commands.find(c => c.name === `${appTopics[0]}:${commandName}`)
              : undefined);
          if (described && described.commands.length > 0 && !cmdSpec) {
            throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
          }
          if (cmdSpec?.input) {
            const schemaErr = validateSchemaInput(cmdSpec.input, params.input ?? null);
            if (schemaErr) throw new HttpError(400, 'invalid_input', schemaErr);
          }
          const resolvedCommand = cmdSpec?.name ?? commandName;
          try {
            try {
              op = await session.command(resolvedCommand, (params.input ?? null) as any, { operationId });
            } catch (firstErr) {
              const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
              if (!firstMsg.startsWith('APPLICATION_COMMAND_UNKNOWN') || resolvedCommand.includes(':')) throw firstErr;
              if (appTopics.length !== 1) throw firstErr;
              op = await session.command(`${appTopics[0]}:${resolvedCommand}`, (params.input ?? null) as any, { operationId });
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.startsWith('APPLICATION_COMMAND_UNKNOWN')) throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
            throw new HttpError(400, 'invalid_input', msg);
          }
        }

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new Error('MATERIALIZE_TIMEOUT')), 10_000);
        let materialized;
        try {
          materialized = await op.materialized({ signal: ac.signal });
        } finally {
          clearTimeout(timer);
        }
        requests[operationId] = { fingerprint, opId: op.id, materialized };
        markRequestsDirty();
        const inspected = await op.inspect();
        return json({
          value: {
            operationId,
            opId: op.id,
            author: conn.public_key,
            handle: conn.handle,
            stored: inspected.stored,
            materialized,
            excluded: inspected.excluded ?? false,
          },
        });
      });
    }

    throw new HttpError(404, 'method_not_found');
  });
}

function deriveAgentFeed(events: any[]) {
  const messages: any[] = [];
  const activity: any[] = [];
  const receipts: Record<string, any[]> = {};
  for (const ev of events) {
    const atMs = typeof ev.authorTimestampMs === 'string' && /^\d+$/.test(ev.authorTimestampMs) ? Number(ev.authorTimestampMs) : null;
    if (ev.topic === 'agent/message') {
      const entry = {
        author: ev.author,
        operationId: ev.operationId,
        opId: ev.opId,
        atMs,
        ...ev.payload,
      };
      if (ev.payload?.channel === 'agents') activity.push(entry);
      else messages.push(entry);
    } else if (ev.topic === 'agent/receipt') {
      const key = `${ev.payload?.messageAuthor}:${ev.payload?.messageOperationId}`;
      (receipts[key] ??= []).push({
        author: ev.author,
        operationId: ev.operationId,
        atMs,
        runId: ev.payload?.runId,
        state: ev.payload?.state ?? 'seen',
      });
    }
  }
  return { messages, activity, receipts };
}
