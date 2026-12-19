/**
 * Opt-in hosted MCP participant inside the page's Durable Object, on the page log.
 *
 * Each connection is a device of account `mcp:<grant>` on the page log (`mcp-log-session.ts`):
 * - its ML-DSA-65 signing seed is kept only sealed to the OAuth grant's ML-KEM-768 key
 *   (`mcp_connections.wrapped_keys`); the Bearer token carries the unwrapping key, so the keys are
 *   in RAM only for one call;
 * - it joins with the host's attestation of its account, and the owner's devices give that account
 *   its role (writer, or reader for a read-only connection) and seal it the page key;
 * - its device state is kept between calls sealed under its signing seed (`mcp_store`).
 * Commands and queries follow the application definition the owner's device or agent stated
 * (`_tendril/log/definition`). Hosted MCP is host-trusted: the host runs it with your keys.
 */
import { PAGE, SIGNED_IN, applicationCommand, bindApplicationSession, bytesToHex, normalizeJsonValue, type ApplicationDefinition } from '@chronolog/peer-session';
import { computeBlobDagHash, computeCasHash, encodeTreeNode, putBlobDag } from '@chronolog/peer-session/kernel';
import type { LogApplicationSession, LogOperation } from '@chronolog/peer-session/log-service';
import type { BytesStore } from '@chronolog/peer-session';
import { readHistoryEvents } from '../../contract/history-events.mjs';
import { activeGrant } from './accounts/oauth-data';
import { allows, type PagePrincipal } from './access';
import { addActivity } from './activity';
import { notifyRosterChanged, pageAgents, reconcilePrimaryAgent, validAgentBio, validAgentHandle } from './agent-grants';
import { selectedApplication } from './application';
import { storeContent } from './files';
import { HttpError, isPlainObject, json, readJson } from './http';
import { sha256Hex } from './ids';
import { unbase64url } from './mcp-crypto';
import { deleteHostedDevice, hostedReducerSandbox, withHostedLogSession } from './mcp-log-session';
import { computerRoute, computerRoutes, hostedComputerTools, rawAccessAllowed, validComputerInput } from './mcp-computer';
import { checkReducerModule, runSourceTool, sourceTool } from '../../contract/source-tools.mjs';
import { createSourceRepo } from '../../contract/source.mjs';
import {
  desktopDrawExcalidraw,
  desktopNotebookRun,
  desktopOpenApp,
  desktopSnapshot,
  discoverLogTools,
  encodeBase64Bytes,
  execOsSandbox,
  forkAndTestSandbox,
  inspectPageAstOnSandbox,
  invokeLogTool,
  notebookSandboxOp,
  pageEnvApply,
  pageFsOp,
  pagePackageInstall,
  runSandboxPageBuild,
} from '../../contract/sandbox-tools.mjs';
import { mcpOAuth, REQUEST_LIMIT, requireScope, string, UNPORTED_TOOLS, type McpPrincipal } from './mcp-shared';
import { pageLogId, pageLogParanoid } from './log-service';
import { pageDefinition } from './log-definition';
import { requireWritesOpen } from './service-state';
import { notifySetupChanged } from './setup-watch';
import type { Tendril } from './tendril';
import { canConsumeMcpCall, getAccountEntitlements, quotaError, recordAccountUsage } from './billing/entitlements';
import { cancelOwnerWait, checkOwnerWait, startOwnerWait, WAIT_CANCEL_METHOD, WAIT_CHECK_METHOD, WAIT_TOOL } from './mcp-wait';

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
/** The device store key of a connection's operationId → request map (sealed with the device state). */
const REQUESTS_KEY = 'mcp/requests';
const MATERIALIZE_WAIT_MS = 10_000;


type Bound = LogApplicationSession & { command(name: string, input?: unknown, options?: { operationId?: string }): Promise<LogOperation>; query(name: string, input?: unknown): Promise<{ revision: unknown; value: unknown }> };

function mapApplicationError(error: unknown, kind: 'command' | 'query', name: string): HttpError {
  if (error instanceof HttpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code : '';
  if (kind === 'command' && (code === 'UNKNOWN_COMMAND' || message.startsWith('UNKNOWN_COMMAND'))) {
    return new HttpError(404, 'command_not_found', `Unknown command "${name}".`);
  }
  if (kind === 'query' && (message.startsWith('UNKNOWN_TOPIC') || message.startsWith('UNKNOWN_QUERY'))) {
    return new HttpError(404, 'query_not_found', `Unknown query "${name}".`);
  }
  if (/unauthorized|forbidden|not authorized|authorization denied|not_admitted|capability|NOT_MEMBER|DENIED/i.test(`${code} ${message}`)) {
    return new HttpError(403, 'forbidden', message);
  }
  if (/fuel|stack_exhausted|reducer:crash|runtime/i.test(`${code} ${message}`)) {
    return new HttpError(422, 'execution_failed', message);
  }
  return new HttpError(400, 'invalid_input', message);
}

async function computeRequestFingerprint(kind: string, name: string, input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([kind, name, normalizeJsonValue(input ?? null)]));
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

function mcpStoreBytes(t: Tendril): number {
  return t.db.one<{ n: number }>('SELECT COALESCE(SUM(LENGTH(v)), 0) AS n FROM mcp_store')?.n ?? 0;
}

/** Hosted MCP is host-trusted: a paranoid page (docs/design/PARANOID_MODE.md) neither connects nor serves it. */
async function refuseParanoidPage(t: Tendril): Promise<void> {
  if (await pageLogParanoid(t)) throw new HttpError(403, 'paranoid_hosted_mcp', 'This page is in paranoid mode, which turns hosted MCP off.');
}

/** The page's bound topics (`app` topics in its log's domains), with their program identity. */
function boundTopics(app: LogApplicationSession): Record<string, { programHash: string; domain: string }> {
  const bindings = app.session.authority?.latest().registers.bindings ?? new Map();
  const out: Record<string, { programHash: string; domain: string }> = {};
  for (const [topic, b] of [...bindings].sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))) out[topic] = { programHash: b.programHash, domain: b.domain };
  return out;
}

/**
 * The page's Git source repository as this hosted connection sees it on the page log
 * (`createSourceRepo` over the connection's log session): what the page owner's `source.*` and
 * `branches.list` extensions answer on a device, from the log's registers. A hosted connection never
 * binds the source topic, and pushes only where the log lets it publish (`bind`).
 */
function hostedSourceSession(app: LogApplicationSession) {
  const registers = () => app.session.authority?.latest().registers;
  const meta = () => {
    const binding = registers()?.bindings?.get('source');
    const bound = Boolean(binding && binding.exportName === 'sourceRepo');
    return {
      log: true,
      available: app.genesis.domains.some(d => d.topics.includes('source')),
      bound,
      privateLog: app.genesis.domains.some(d => d.privacy.content !== 'public'),
      paranoid: app.admissionMode === 'approval',
      // Writers push; the first push binds the topic, which needs `bind`
      canPush: app.can('writer') && (bound || app.can('bind')),
    };
  };
  const branches = () => {
    const routes = app.routes();
    const releases = app.releases();
    const policies = app.branchPolicies?.() ?? {};
    const names = [...new Set([...Object.keys(releases), ...Object.keys(policies)])].sort();
    return {
      defaultBranch: routes.default ?? 'main',
      branches: names.map(name => ({ name, ...(releases[name] ? { treeRoot: releases[name].treeRoot } : {}), policy: policies[name] ?? { read: { mode: 'all' } } })),
      routes: Object.fromEntries(Object.entries(routes).filter(([key]) => key !== 'default')),
    };
  };
  return {
    identity: { publicKey: app.publicKeyHex },
    content: app.content,
    query: (topic: string, input: unknown) => app.query(topic, input),
    submit: (params: Parameters<LogApplicationSession['submit']>[0]) => app.submit(params),
    extensions: {
      call: async (name: string) => {
        if (name === 'source.meta') return meta();
        if (name === 'branches.list') return branches();
        if (name === 'source.init') {
          throw new HttpError(409, 'source_uninitialized', 'This page has no source repository yet: its owner or agent program pushes first (tendril source push, git push).');
        }
        throw new HttpError(409, 'source_method_unavailable', `${name} is not available to a hosted connection.`);
      },
    },
  };
}

/** A topic's SQL schema, when its program is SQL (`chronolog/sql`); null otherwise. */
async function sqlSchema(app: LogApplicationSession, topic: string): Promise<Record<string, unknown> | null> {
  try {
    const value = await app.query<Record<string, unknown> | null>(topic, { query: 'schema', arguments: {} });
    return value && typeof value === 'object' && Array.isArray((value as { tables?: unknown }).tables) ? value : null;
  } catch { return null; }
}

/** The SQL topic a call targets: the one named, or the page's only SQL topic. */
async function sqlTopic(app: LogApplicationSession, requested: string | null): Promise<string> {
  if (requested) return requested;
  const sql: string[] = [];
  for (const topic of Object.keys(boundTopics(app))) if (await sqlSchema(app, topic)) sql.push(topic);
  if (sql.length === 1) return sql[0]!;
  if (sql.includes('sql')) return 'sql';
  throw new HttpError(400, 'sql_topic_required', 'Specify "topic" because this page has zero or multiple SQL topics.');
}

async function readRequests(store: BytesStore): Promise<Record<string, { fingerprint: string; operationId: string }>> {
  const raw = await store.get(REQUESTS_KEY).catch(() => null);
  if (!raw) return Object.create(null);
  try { return Object.assign(Object.create(null), JSON.parse(new TextDecoder().decode(raw))); } catch { return Object.create(null); }
}

async function settleWithin(op: LogOperation, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([op.materialized(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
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
    await refuseParanoidPage(t);
    const oauth = await mcpOAuth(t.env);
    if (!oauth) throw new HttpError(503, 'mcp_oauth_unavailable', 'Hosted MCP OAuth is not configured on this service.');
    const body = await readJson(req, 64 * 1024);
    const grantId = string(body.grantId, 128);
    const grant = await activeGrant(t.env, oauth, grantId, accountId);
    if (!grant) throw new HttpError(404, 'grant_not_found', 'No active OAuth grant with that ID.');
    const handle = validAgentHandle(body.handle);
    const bio = validAgentBio(body.bio ?? 'Hosted MCP assistant');
    const publicKey = string(body.publicKey, 3904, /^[a-f0-9]{3904}$/u);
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
            localAlternative: 'Run `tendril agent run` locally to connect unlimited pages without hosted MCP page limits.',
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
      deleteHostedDevice(t, grantId);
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
    localAlternative: 'Your local browser and native Chronolog storage are unaffected; run `tendril agent run` locally or upgrade for larger hosted MCP retention.',
  });
}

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
  const authorizedAt = t.now();
  await refuseParanoidPage(t);
  const caps = readStoredCapabilities(conn);
  /** A tool that names its own topic, command or SQL: refused past an owner's approved queries or commands. */
  const requireRawAccess = (kind: 'read' | 'write') => {
    if (!rawAccessAllowed(caps, kind)) {
      throw new HttpError(403, 'operation_not_approved', `This connection may use only its approved ${caps.queries !== null ? 'queries' : 'commands'}; ${method} reaches past them.`);
    }
  };

  const oauth = await mcpOAuth(t.env);
  const checkGrant = async (scope: string) => {
    requireScope(principal, scope);
    const grant = oauth && await activeGrant(t.env, oauth, principal.grant, principal.account);
    if (!grant?.scope.split(' ').includes(scope) || grant.client_id !== principal.client) {
      throw new HttpError(403, 'authorization_revoked');
    }
  };

  // A wait task's poll (`tasks/get`) or cancel (`tasks/cancel`, mcp-wait.ts): envelope reads / memo
  // updates only, not metered (a client polls every few seconds for up to a week; wait_for_owner was)
  if (method === WAIT_CHECK_METHOD || method === WAIT_CANCEL_METHOD) {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    return json({ value: method === WAIT_CHECK_METHOD ? await checkOwnerWait(t, params) : await cancelOwnerWait(t, params) });
  }

  // Preserve the trusted admission decision across OAuth checks and serialized work.
  // A grant that expires or is revoked while this call waits must not turn an
  // already-admitted complimentary call into billable usage.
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
      localAlternative: 'Run `tendril agent run` locally for unlimited zero-host-quota access, or self-host on your own Cloudflare account.',
    });
  }

  // Account when work is metered, so queued calls do not land in a closed month.
  // The captured grant decision remains stable even across same-ms revocation.
  const meterCall = () => {
    t.ctx.waitUntil(recordAccountUsage(t.env, principal.account, { mcpCalls: 1 }, t.now(), { mcpComplimentary }));
  };

  const definition = pageDefinition(t) as ApplicationDefinition | null;
  /** Run `work` with this connection's session on the page log, bound to the page's definition. */
  const hosted = <T>(work: (ctx: { app: LogApplicationSession; bound: Bound | null; store: BytesStore }) => Promise<T>): Promise<T> => {
    if (pageLogId(t) === null) throw new HttpError(409, 'application_uninitialized', 'This page has no log yet: its owner opens it first.');
    const ensureCurrent = () => {
      const current = t.db.one<Pick<McpConnectionRow, 'public_key' | 'capabilities' | 'updated_at'>>(
        'SELECT public_key, capabilities, updated_at FROM mcp_connections WHERE grant_id = ?', conn.grant_id);
      if (!current || current.public_key !== conn.public_key || current.capabilities !== conn.capabilities || current.updated_at !== conn.updated_at) {
        throw new HttpError(403, 'authorization_revoked');
      }
    };
    return withHostedLogSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, applicationId, async (app, store) => {
      let bound: Bound | null = null;
      if (definition) {
        try { bound = bindApplicationSession(app as never, definition) as unknown as Bound; }
        catch (error) { throw new HttpError(409, 'definition_invalid', error instanceof Error ? error.message : String(error)); }
      }
      return work({ app, bound, store });
    }, { ensureCurrent, storeRoom: bytes => requireMcpStoreRoom(t, bytes) });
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
    let topics: Record<string, unknown> = {};
    let discoveredTools: Array<Record<string, unknown>> = [];
    const sqlSchemas: Record<string, unknown> = {};
    let membership: { memberCount: number; role: string | null; selfAdmitRole: string | null; canRead: boolean } | null = null;
    if (principal.wrapPrivateKey && pageLogId(t) !== null) {
      const inspected = await t.serializeMcp(() => hosted(async ({ app }) => {
        const bound = boundTopics(app);
        const rawRead = caps.read && rawAccessAllowed(caps, 'read');
        if (rawRead) for (const topic of Object.keys(bound)) {
          const schema = await sqlSchema(app, topic);
          if (schema) sqlSchemas[topic] = { schemaVersion: schema.schemaVersion ?? 0, allowUserDdl: schema.allowUserDdl !== false, tables: schema.tables ?? [], policies: schema.policies ?? {} };
        }
        const tools = rawRead ? await discoverLogTools(app).catch(() => []) : [];
        const members = app.members();
        return {
          topics: bound,
          tools,
          membership: {
            memberCount: members.length,
            role: members.find(m => m.principalHex === app.publicKeyHex)?.role ?? null,
            // The role a signed-in account the log names no other way gets: the `@signed-in` grant
            // on the page (none on a page that follows Home)
            selfAdmitRole: app.grants().find(g => g.subject === SIGNED_IN && g.target === PAGE)?.role ?? null,
            canRead: app.can('read'),
          },
        };
      })).catch(() => null);
      if (inspected) { topics = inspected.topics; discoveredTools = inspected.tools; membership = inspected.membership; }
    }
    const describe = (entries: Record<string, { description?: string; input?: unknown }> | undefined) =>
      Object.keys(entries ?? {}).sort().map(name => ({ name, description: entries![name]!.description ?? '', input: entries![name]!.input ?? {} }));
    const rawQueries = describe(definition?.queries as never);
    const rawCommands = describe(definition?.commands as never);
    const queries = caps.read ? rawQueries.filter(q => !caps.queries || caps.queries.includes(q.name)) : [];
    const commands = caps.write ? rawCommands.filter(c => !caps.commands || caps.commands.includes(c.name)) : [];
    const computer = computerRoutes(definition, caps);
    const roster = pageAgents(t);
    return json({
      value: {
        applicationId,
        pageId: t.tid,
        label: conn.label,
        hostedParticipant: {
          agentId: `mcp:${conn.grant_id}`,
          accountId: `mcp:${conn.grant_id}`,
          handle: conn.handle,
          bio: conn.bio,
          publicKey: conn.public_key,
          isPrimary: roster.primary_agent_id === `mcp:${conn.grant_id}`,
          keyCustody: 'oauth-token-wrapped',
        },
        roster,
        topics,
        tools: discoveredTools,
        sqlSchemas,
        ...(membership ? { membership } : {}),
        ...(definition ? {} : { definitionMissing: 'The page has not stated its commands and queries yet: open it once in the owner\'s browser, or run its agent.' }),
        queries,
        commands,
        computerRoutes: computer,
        builtinTools: ['agents_list', 'agent_message', 'agent_feed',
          ...(rawAccessAllowed(caps, 'read') ? ['read_application_events', 'query_sql', 'list_conflicts'] : []),
          'inspect_application_operation', 'inspect_seals',
          ...(rawAccessAllowed(caps, 'read') ? ['page_os_exec', 'page_fs', 'page_fork_and_test', 'page_notebook', 'page_build', 'page_tool_run', 'desktop_snapshot', 'desktop_open_app', 'desktop_draw_excalidraw', 'desktop_notebook_run', 'page_env_apply', 'page_package_install'] : []),
          ...new Set(computer.map(({ name }) => name))],
      },
    });
  }

  if (method === WAIT_TOOL) {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    meterCall();
    return json({ value: await startOwnerWait(t, params) });
  }

  if (!principal.wrapPrivateKey) {
    throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
  }

  const unported = UNPORTED_TOOLS[method];
  if (unported) throw new HttpError(409, 'mcp_tool_unported', `${unported} is not available on the page log yet; run it on a local peer (tendril mcp-stdio).`);
  const computer = hostedComputerTools.find(tool => tool.name === method);
  const source = sourceTool(method);
  if (source) {
    const write = source.scope === 'write';
    await checkGrant(write ? 'applications:write' : 'applications:read');
    if (write) await requireWritesOpen(t.env);
    if (!(write ? caps.write : caps.read)) throw new HttpError(403, write ? 'write_not_permitted' : 'read_not_permitted');
    requireRawAccess(write ? 'write' : 'read');
    meterCall();
    const { applicationId: _applicationId, ...args } = params;
    const handle = conn.handle || 'mcp';
    return t.serializeMcp(() => hosted(async ({ app }) => {
      try {
        return json({ value: await runSourceTool(method, createSourceRepo(hostedSourceSession(app) as unknown as Parameters<typeof createSourceRepo>[0]), args, {
          author: { name: conn.handle || 'Tendriller MCP', email: `${handle}@tendriller.local`, timestampSec: Math.floor(Date.now() / 1000), tzOffset: '+0000' },
          // Loaded as the page log runs programs, in a sandbox over the Worker's static modules
          dryRunReducer: async (path: string, code: string) => {
            const sandbox = hostedReducerSandbox();
            try {
              const dry = await checkReducerModule({ specifier: `@app/${path}`, source: code, sandbox });
              if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${dry.error}`), { code: 'reducer_dry_run_failed' });
            } finally { sandbox.dispose(); }
          },
        }) });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const code = (error as { code?: unknown }).code;
        throw new HttpError(409, typeof code === 'string' && /^[a-z][a-z0-9_:]{0,63}$/u.test(code) ? code : 'source_failed', error instanceof Error ? error.message : String(error));
      }
    }));
  }

  return t.serializeMcp(async () => {
    if (method === 'read_application_events') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      requireRawAccess('read');
      meterCall();
      const topics = Array.isArray(params.topics) ? params.topics.slice(0, 24).map(v => string(v, 128)) : undefined;
      const limit = params.limit === undefined ? 50 : Math.min(256, Math.max(1, Math.floor(Number(params.limit)) || 1));
      // The cursor remembers the not-yet-final commands it delivered (contract/history-events.mjs)
      const cursor = typeof params.cursor === 'string' && params.cursor ? string(params.cursor, 262_144) : undefined;
      return hosted(async ({ app }) => {
        // Commands as they happen, in authored order: the final ones, then, once the reader has caught
        // up, the ones not final yet as this device folds them (`final: false`). An agent sees a write
        // as soon as the page does, never waiting for finality, and once: it comes again only if its
        // outcome changes (`revised`), if it settles with another outcome (`final`, `revised`), or if
        // it leaves the log without settling (`refused`). The opId is the same each time.
        let page;
        try { page = await readHistoryEvents(app, { ...(topics?.length ? { topics } : {}), limit, ...(cursor ? { cursor } : {}) }); }
        catch (error) {
          if ((error as { code?: unknown }).code === 'HISTORY_CURSOR_INVALID') throw new HttpError(400, 'cursor_invalid', 'Pass the cursor a previous read_application_events returned.');
          throw error;
        }
        type Part = { topic: string; command?: string; input?: unknown; outcome?: string; reason?: string };
        const listed = page.commands.map(c => ({ ...c, parts: c.parts as readonly Part[] }));
        type Event = { opId: string; partIndex: number | null; author: string | null; authorTimeMs: number | null; topic: string | null; command: string | null; input: unknown; outcome: string; final: boolean; revised?: true; refused?: true; reason?: string };
        const events = listed.flatMap((c): Event[] => c.refused ? [{ opId: c.factId, partIndex: null, author: null, authorTimeMs: null, topic: null, command: null, input: null, outcome: 'refused', final: false, refused: true }] : c.parts.map((part, partIndex): Event => {
          // An application command is invoked as `{ command, arguments }`: show what its caller sent
          const invoked = part.input && typeof part.input === 'object' && !Array.isArray(part.input)
            && typeof (part.input as { command?: unknown }).command === 'string' && Object.hasOwn(part.input, 'arguments')
            ? part.input as { command: string; arguments: unknown } : null;
          return {
            opId: c.factId,
            partIndex,
            author: c.authorHex ?? null,
            authorTimeMs: c.authorTimeMs ?? null,
            topic: part.topic,
            command: invoked?.command ?? part.command ?? null,
            input: invoked ? invoked.arguments ?? null : part.input ?? null,
            outcome: part.outcome ?? 'pending',
            final: c.final,
            ...(c.revised ? { revised: true as const } : {}),
            ...(part.reason ? { reason: part.reason } : {}),
          };
        }));
        return json({ value: { revision: app.revision, value: { events, cursor: page.next, more: page.more } } });
      });
    }

    if (method === 'inspect_application_operation') {
      await checkGrant('applications:read');
      meterCall();
      const operationId = string(params.operationId, 512);
      return hosted(async ({ app }) => {
        const op = await app.operations.get(operationId);
        return json({ value: { operationId, operation: op ? await op.inspect() : null } });
      });
    }

    if (method === 'inspect_seals') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      return hosted(async ({ app }) => {
        const registers = app.session.authority?.latest().registers;
        return json({ value: { applicationId, sealed: [...(registers?.seals ?? [])].sort(), bindings: boundTopics(app) } });
      });
    }

    if (method === 'page_tool_run') {
      const preview = params.preview !== false;
      await checkGrant(preview ? 'applications:read' : 'applications:write');
      if (!preview) await requireWritesOpen(t.env);
      if (!(preview ? caps.read : caps.write)) throw new HttpError(403, preview ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(preview ? 'read' : 'write');
      meterCall();
      const topic = string(params.topic, 128);
      return hosted(async ({ app }) => {
        const out = await invokeLogTool(app, {
          topic,
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          ...(typeof params.command === 'string' ? { command: params.command } : {}),
          ...(typeof params.cmd === 'string' ? { cmd: params.cmd } : {}),
          ...(Array.isArray(params.argv) ? { argv: params.argv } : {}),
          ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
          ...(typeof params.stdin === 'string' ? { stdin: params.stdin } : {}),
          ...(isPlainObject(params.input) ? { input: params.input } : {}),
          ...(Array.isArray(params.writes) ? { writes: params.writes } : {}),
          preview,
          ...(typeof params.ephemeral === 'string' ? { ephemeral: params.ephemeral } : {}),
          ...(params.attest !== undefined ? { attest: params.attest } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_os_exec') {
      const preview = params.preview === true || params.ephemeral === 'always';
      await checkGrant(preview ? 'applications:read' : 'applications:write');
      if (!preview) await requireWritesOpen(t.env);
      if (!(preview ? caps.read : caps.write)) throw new HttpError(403, preview ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(preview ? 'read' : 'write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await execOsSandbox(app, {
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          ...(typeof params.cmd === 'string' ? { cmd: params.cmd } : {}),
          ...(Array.isArray(params.argv) ? { argv: params.argv } : {}),
          ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
          ...(typeof params.stdin === 'string' ? { stdin: params.stdin } : {}),
          preview: params.preview === true,
          ...(typeof params.ephemeral === 'string' ? { ephemeral: params.ephemeral } : {}),
          ...(params.attest !== undefined ? { attest: params.attest } : {}),
          ...(typeof params.operationId === 'string' ? { operationId: params.operationId } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_fs') {
      const op = typeof params.op === 'string' ? params.op : 'read';
      const readOnly = op === 'read' || op === 'list' || op === 'symbols' || op === 'search';
      await checkGrant(readOnly ? 'applications:read' : 'applications:write');
      if (!readOnly) await requireWritesOpen(t.env);
      if (!(readOnly ? caps.read : caps.write)) throw new HttpError(403, readOnly ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(readOnly ? 'read' : 'write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await pageFsOp(app, {
          op,
          ...(typeof params.path === 'string' ? { path: params.path } : {}),
          ...(typeof params.content === 'string' ? { content: params.content } : {}),
          ...(typeof params.oldText === 'string' ? { oldText: params.oldText } : {}),
          ...(typeof params.newText === 'string' ? { newText: params.newText } : {}),
          replaceAll: params.replaceAll === true,
          recursive: params.recursive === true,
          ...(typeof params.pattern === 'string' ? { pattern: params.pattern } : {}),
          ...(typeof params.glob === 'string' ? { glob: params.glob } : {}),
          ignoreCase: params.ignoreCase === true,
          ...(typeof params.drive === 'string' ? { drive: params.drive } : {}),
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          ...(typeof params.operationId === 'string' ? { operationId: params.operationId } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_fork_and_test') {
      const needsWrite = params.publishOnPass === true || (typeof params.proposeTitle === 'string' && params.proposeTitle.trim().length > 0);
      await checkGrant(needsWrite ? 'applications:write' : 'applications:read');
      if (needsWrite) await requireWritesOpen(t.env);
      if (!(needsWrite ? caps.write : caps.read)) throw new HttpError(403, needsWrite ? 'write_not_permitted' : 'read_not_permitted');
      requireRawAccess(needsWrite ? 'write' : 'read');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await forkAndTestSandbox(app, {
          ...(typeof params.cmd === 'string' ? { cmd: params.cmd } : {}),
          ...(Array.isArray(params.edits) ? { edits: params.edits } : {}),
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          ...(typeof params.drive === 'string' ? { drive: params.drive } : {}),
          publishOnPass: params.publishOnPass === true,
          ...(typeof params.proposeTitle === 'string' ? { proposeTitle: params.proposeTitle } : {}),
          ...(typeof params.proposalPath === 'string' ? { proposalPath: params.proposalPath } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_notebook') {
      const op = typeof params.op === 'string' ? params.op : 'status';
      const readOnly = op === 'status' || op === 'outputs';
      await checkGrant(readOnly ? 'applications:read' : 'applications:write');
      if (!readOnly) await requireWritesOpen(t.env);
      if (!(readOnly ? caps.read : caps.write)) throw new HttpError(403, readOnly ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(readOnly ? 'read' : 'write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await notebookSandboxOp(app, {
          op,
          ...(typeof params.pid === 'string' ? { pid: params.pid } : {}),
          ...(typeof params.cell === 'string' ? { cell: params.cell } : {}),
          ...(typeof params.source === 'string' ? { source: params.source } : {}),
          ...(typeof params.childPid === 'string' ? { childPid: params.childPid } : {}),
          ...(typeof params.maxQuanta === 'number' ? { maxQuanta: params.maxQuanta } : {}),
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          deviceKey: conn.public_key ?? null,
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'desktop_snapshot') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      requireRawAccess('read');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await desktopSnapshot(app, {
          ...(typeof params.vfsPath === 'string' ? { vfsPath: params.vfsPath } : {}),
          ...(typeof params.journalLimit === 'number' ? { journalLimit: params.journalLimit } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'desktop_open_app') {
      await checkGrant('applications:write');
      await requireWritesOpen(t.env);
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      requireRawAccess('write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await desktopOpenApp(app, {
          app: typeof params.app === 'string' ? params.app : 'terminal',
          ...(typeof params.id === 'string' ? { id: params.id } : {}),
          ...(typeof params.title === 'string' ? { title: params.title } : {}),
          ...(typeof params.seed === 'string' ? { seed: params.seed } : {}),
          ...(typeof params.build === 'string' ? { build: params.build } : {}),
          ...(typeof params.guests === 'string' ? { guests: params.guests } : {}),
          pinned: params.pinned === true,
          ...(typeof params.operationId === 'string' ? { operationId: params.operationId } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'desktop_draw_excalidraw') {
      await checkGrant('applications:write');
      await requireWritesOpen(t.env);
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      requireRawAccess('write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await desktopDrawExcalidraw(app, {
          ...(typeof params.windowId === 'string' ? { windowId: params.windowId } : {}),
          shapes: Array.isArray(params.shapes) ? params.shapes : [],
          replace: params.replace === true,
          ...(typeof params.label === 'string' ? { label: params.label } : {}),
          ...(typeof params.operationId === 'string' ? { operationId: params.operationId } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'desktop_notebook_run') {
      await checkGrant('applications:write');
      await requireWritesOpen(t.env);
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      requireRawAccess('write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await desktopNotebookRun(app, {
          ...(typeof params.windowId === 'string' ? { windowId: params.windowId } : {}),
          ...(typeof params.pid === 'string' ? { pid: params.pid } : {}),
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.cell === 'string' ? { cell: params.cell } : {}),
          source: typeof params.source === 'string' ? params.source : '',
          ...(typeof params.maxQuanta === 'number' ? { maxQuanta: params.maxQuanta } : {}),
          deviceKey: conn.public_key ?? null,
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_env_apply') {
      const preview = params.preview !== false;
      await checkGrant(preview ? 'applications:read' : 'applications:write');
      if (!preview) await requireWritesOpen(t.env);
      if (!(preview ? caps.read : caps.write)) throw new HttpError(403, preview ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(preview ? 'read' : 'write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await pageEnvApply(app, {
          lock: isPlainObject(params.lock) ? params.lock : null,
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.drive === 'string' ? { drive: params.drive } : {}),
          ...(typeof params.sqlTopic === 'string' ? { sqlTopic: params.sqlTopic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          prune: params.prune === true,
          preview,
          ...(typeof params.operationId === 'string' ? { operationId: params.operationId } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_package_install') {
      const preview = params.preview !== false;
      await checkGrant(preview ? 'applications:read' : 'applications:write');
      if (!preview) await requireWritesOpen(t.env);
      if (!(preview ? caps.read : caps.write)) throw new HttpError(403, preview ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(preview ? 'read' : 'write');
      meterCall();
      return hosted(async ({ app }) => {
        const out = await pagePackageInstall(app, {
          kind: params.kind === 'gui' ? 'gui' : 'cli',
          name: typeof params.name === 'string' ? params.name : '',
          ...(typeof params.title === 'string' ? { title: params.title } : {}),
          ...(typeof params.description === 'string' ? { description: params.description } : {}),
          ...(typeof params.vfsPath === 'string' ? { vfsPath: params.vfsPath } : {}),
          ...(typeof params.wasmBase64 === 'string' ? { wasmBase64: params.wasmBase64 } : {}),
          ...(typeof params.packageBase64 === 'string' ? { packageBase64: params.packageBase64 } : {}),
          ...(typeof params.strip === 'boolean' ? { strip: params.strip } : {}),
          ...(params.base !== undefined ? { base: typeof params.base === 'string' ? params.base : null } : {}),
          remove: params.remove === true,
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          preview,
          ...(typeof params.operationId === 'string' ? { operationId: params.operationId } : {}),
        });
        return json({ value: { applicationId, ...out } });
      });
    }

    if (method === 'page_build') {
      const publishBranch = typeof params.publishBranch === 'string' && params.publishBranch.trim() ? string(params.publishBranch, 128, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/u) : null;
      const preview = params.preview !== false;
      const needsWrite = !preview || publishBranch !== null;
      await checkGrant(needsWrite ? 'applications:write' : 'applications:read');
      if (needsWrite) await requireWritesOpen(t.env);
      if (!(needsWrite ? caps.write : caps.read)) throw new HttpError(403, needsWrite ? 'write_not_permitted' : 'read_not_permitted');
      requireRawAccess(needsWrite ? 'write' : 'read');
      meterCall();
      return hosted(async ({ app }) => {
        if (typeof params.astPath === 'string' && params.astPath.trim()) {
          const astOut = await inspectPageAstOnSandbox(app, {
            ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
            ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
            path: string(params.astPath, 256),
          });
          return json({ value: { applicationId, ...astOut } });
        }
        const prepareEntries = async (entries: Array<{ path: string; bytes: Uint8Array; type: string }>) => {
          const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
          const files: Array<{ path: string; hash: string; size: number; type: string }> = [];
          const assets = new Map<string, { hash: string; bytes: string }>();
          const tree: Record<string, string> = {};
          for (const { path, bytes, type } of sorted) {
            const hash = await sha256Hex(bytes);
            files.push({ path, hash, size: bytes.byteLength, type });
            if (!assets.has(hash)) assets.set(hash, { hash, bytes: encodeBase64Bytes(bytes) });
            tree[path] = `cas:sha256-${computeBlobDagHash(bytes)}`;
          }
          const node = encodeTreeNode({ format: 'chronolog-tree/v1', entries: tree });
          return {
            files,
            assets: [...assets.values()],
            tree: node,
            blobs: sorted.map(e => e.bytes),
            treeRoot: `cas:sha256-${computeCasHash(node.bytes, node.links)}`,
          };
        };
        const built = await runSandboxPageBuild(app, {
          ...(typeof params.topic === 'string' ? { topic: params.topic } : {}),
          ...(typeof params.domain === 'string' ? { domain: params.domain } : {}),
          ...(typeof params.pageDir === 'string' ? { pageDir: params.pageDir } : {}),
          ...(typeof params.outDir === 'string' ? { outDir: params.outDir } : {}),
          ...(typeof params.importmapPath === 'string' ? { importmapPath: params.importmapPath } : {}),
          ...(typeof params.minify === 'boolean' ? { minify: params.minify } : {}),
          ...(typeof params.lint === 'boolean' ? { lint: params.lint } : {}),
          ...(typeof params.lintOnly === 'boolean' ? { lintOnly: params.lintOnly } : {}),
          ...(isPlainObject(params.sourceFiles) ? { sourceFiles: params.sourceFiles } : {}),
          preview,
        }, {
          prepareEntries,
          persistCas: async (pub) => {
            const p = pub as { blobs: Uint8Array[]; tree: { bytes: Uint8Array; links: string[] } };
            for (const blob of p.blobs) await putBlobDag(app.cas, blob, 'public');
            await app.cas.put(p.tree.bytes, p.tree.links, 'public');
          },
        });
        let published: { branch: string; stored: number; treeRoot: string } | null = null;
        if (publishBranch !== null && built.ok === true && Array.isArray(built.entries) && typeof built.treeRoot === 'string') {
          if (!app.can('bind')) {
            throw new HttpError(403, 'bind_required', 'Publishing a release requires bind capability on this page.');
          }
          const pageLimit = ent.quotas.pageStorageBytes ?? undefined;
          let stored = 0;
          for (const entry of built.entries as Array<{ path: string; bytes: Uint8Array; type: string }>) {
            await storeContent(t, entry.bytes.slice().buffer, entry.type, { pageLimit });
            stored += 1;
          }
          const fileRecord = Object.fromEntries(
            (built.files as Array<{ path: string; hash: string; size: number; type: string }>).map(f => [f.path, { hash: f.hash, size: f.size, type: f.type }]),
          );
          await app.publishRelease({
            branch: publishBranch,
            treeRoot: built.treeRoot,
            entry: typeof built.html === 'string' ? built.html : 'index.html',
            files: fileRecord,
          });
          published = { branch: publishBranch, stored, treeRoot: built.treeRoot };
        }
        const { assets: _omitAssets, entries: _omitEntries, ...summary } = built;
        return json({ value: { applicationId, ...summary, ...(published ? { published } : {}) } });
      });
    }

    if (method === 'query_sql' || method === 'list_conflicts') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      requireRawAccess('read');
      meterCall();
      const requested = typeof params.topic === 'string' && params.topic.trim() ? params.topic.trim() : null;
      const input = method === 'query_sql'
        ? { query: 'sql', arguments: { sql: string(params.sql, 8192), params: Array.isArray(params.params) ? params.params : [], format: params.format === 'rows' ? 'rows' : 'objects' } }
        : { query: 'conflicts', arguments: { unresolvedOnly: params.unresolvedOnly !== false } };
      return hosted(async ({ app }) => {
        const topic = await sqlTopic(app, requested);
        try {
          const value = await app.query(topic, input);
          return json({ value: { topic, revision: app.revision, value } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (method === 'query_sql' && /not authorized|authorization denied|readonly/i.test(msg)) {
            throw new HttpError(403, 'sql_read_only', 'query_sql only permits read-only SQL queries.');
          }
          throw new HttpError(400, method === 'query_sql' ? 'sql_query_failed' : 'conflicts_query_failed', msg);
        }
      });
    }

    if (method === 'query_application' || method === 'agent_feed' || computer?.kind === 'query') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const queryName = computer ? computerRoute(computer, definition, caps, params)
        : method === 'agent_feed' ? 'agentFeed' : string(params.query, 128);
      if (!queryName || (method === 'query_application' && caps.queries && !caps.queries.includes(queryName))) {
        throw new HttpError(403, 'operation_not_approved');
      }
      return hosted(async ({ bound }) => {
        if (!bound || !Object.hasOwn(definition?.queries ?? {}, queryName)) throw new HttpError(404, 'query_not_found', `Unknown query "${queryName}".`);
        try {
          const rawIn = isPlainObject(params.input) ? params.input : {};
          const queryInput = computer
            ? (computer.topicKind === 'vfs'
                ? { ...rawIn, ...(computer.operation === 'readRange' && !rawIn.encoding ? { encoding: 'utf8' } : {}) }
                : {})
            : (params.input ?? null);
          if (computer?.topicKind === 'vfs' && !validComputerInput(computer, queryInput)) {
            throw new HttpError(400, 'invalid_arguments');
          }
          const result = await bound.query(queryName, queryInput as never) as { revision: unknown; value: unknown };
          return json({ value: { revision: result.revision, value: result.value } });
        } catch (err) {
          throw mapApplicationError(err, 'query', queryName);
        }
      });
    }

    if (method === 'call_application_command' || method === 'agent_message' || computer?.kind === 'command') {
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
          message: `Hosted MCP encrypted storage limit reached for this page (${Math.round(ent.quotas.mcpStoreBytes / (1024 * 1024))} MB on ${ent.plan}).`,
          localAlternative: 'Your local browser and native Chronolog storage are unaffected; run `tendril agent run` locally or upgrade for larger hosted MCP retention.',
        });
      }
      meterCall();
      const commandName = computer ? computerRoute(computer, definition, caps, params)
        : method === 'call_application_command' ? string(params.command, 128) : 'agentMessage';
      if (!commandName || (method === 'call_application_command' && caps.commands && !caps.commands.includes(commandName))) {
        throw new HttpError(403, 'operation_not_approved');
      }
      if (computer && (!validComputerInput(computer, params.input) ||
          (params.preview !== undefined && typeof params.preview !== 'boolean'))) throw new HttpError(400, 'invalid_arguments');
      if (computer && params.preview !== false) {
        return hosted(async ({ app, bound }) => {
          const route = definition?.commands[commandName];
          if (!route || !bound) throw new HttpError(404, 'command_not_found');
          try {
            const { outcomes } = await app.simulate({ updates: [applicationCommand(route, params.input)] });
            return json({ value: { preview: true, route: commandName, outcomes,
              accepted: outcomes.length > 0 && outcomes.every(item => item.outcome === 'accepted') } });
          } catch (error) { throw mapApplicationError(error, 'command', commandName); }
        });
      }
      const operationId = string(params.operationId, 512);
      return hosted(async ({ app, bound, store }) => {
        if (!bound || !Object.hasOwn(definition?.commands ?? {}, commandName)) throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
        const roster = pageAgents(t);
        let input: unknown;
        if (method === 'agent_message') {
          const toHex = (raw: string): string => {
            if (/^[a-f0-9]{3904}$/iu.test(raw)) return raw.toLowerCase();
            const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
            const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
            if (bin.length !== 1952) throw new HttpError(400, 'invalid_agent_key', 'Agent public key is not a valid 1952-byte ML-DSA-65 key.');
            let out = '';
            for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0');
            return out;
          };
          const to = (Array.isArray(params.to) ? params.to : []).map((target: unknown) => {
            if (target === '*') return '*';
            const raw = string(target, 3904);
            if (/^[a-f0-9]{3904}$/iu.test(raw)) return raw.toLowerCase();
            if (/^[A-Za-z0-9+/_-]{2603}=?$/u.test(raw)) return toHex(raw);
            const handle = raw.replace(/^@+/, '').toLowerCase();
            const hit = roster.agents.find(a => a.handle === handle);
            if (!hit) throw new HttpError(404, 'unknown_agent_handle', `No agent @${handle} on this page.`);
            return toHex(hit.public_key);
          });
          input = {
            channel: params.channel === 'agents' ? 'agents' : 'chat',
            to,
            text: string(params.text, 8000),
            ...(params.data !== undefined ? { data: params.data } : {}),
            ...(Array.isArray(params.attachments) ? { attachments: params.attachments } : {}),
            ...(isPlainObject(params.inReplyTo) ? { inReplyTo: params.inReplyTo } : {}),
            hopCount: typeof params.hopCount === 'number' ? params.hopCount : 0,
            expectReply: params.expectReply !== false,
            ...(params.replyToUser === true ? { replyToUser: true } : {}),
          };
        } else {
          input = params.input ?? null;
        }
        const fingerprint = await computeRequestFingerprint(method, commandName, input);
        const requests = await readRequests(store);
        const existing = requests[operationId];
        if (existing && existing.fingerprint !== fingerprint) {
          throw new HttpError(409, 'operation_id_conflict', 'operationId was already used for a different request.');
        }
        // A retried operationId is the same write on the log (its id is derived from it)
        let op: LogOperation | null = existing ? await app.operations.get(operationId) : null;
        if (!op) {
          try { op = await bound.command(commandName, input as never, { operationId }); }
          catch (error) { throw mapApplicationError(error, 'command', commandName); }
          requests[operationId] = { fingerprint, operationId };
          await store.put(REQUESTS_KEY, new TextEncoder().encode(JSON.stringify(requests)));
        }
        // A timeout is a pending observation, never an accepted outcome
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        const inspected = await op.inspect();
        return json({
          value: {
            operationId,
            opId: op.id,
            author: conn.public_key,
            handle: conn.handle,
            stored: inspected.stored,
            materialized,
            pending: inspected.pending,
            finalized: inspected.finalized,
            excluded: inspected.excluded,
          },
        });
      });
    }

    throw new HttpError(404, 'method_not_found');
  });
}
