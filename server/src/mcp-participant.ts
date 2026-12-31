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
import { capable, type ApplicationDefinition } from '@chronolog/peer-session';
import { principalIdOf } from '../../contract/principal.ts';
import type { LogApplicationSession, LogOperation } from '@chronolog/peer-session/log-service';
import { activeGrant } from './accounts/oauth-data';
import { assistantLogAccounts, forgetConnection, noteAssistantChoice, pageAssistants, requireAssistantPageRoom } from './assistant-access';
import { allows, type PagePrincipal } from './access';
import { addActivity } from './activity';
import { notifyRosterChanged, pageAgents, validAgentBio, validAgentHandle } from './agent-grants';
import { selectedApplication } from './application';
import { HttpError, isPlainObject, json, readJson } from './http';
import { base64url } from './accounts/oauth-support';
import { asBytes } from './bytes';
import { unbase64url } from './mcp-crypto';
import { withHostedUpstreams } from './source-upstreams';
import { startHostedPageLog } from './hosted-page-log';
import { DEVICE_PREFIX, HOSTED_EXHAUSTED_RETRY_MS, HOSTED_RUN_KEY, hostedReducerSandbox, NO_LOG, withCloudAgentLogSession, withHostedLogSession, type HeldSignals } from './mcp-log-session';
import { computerRoutes, rawAccessAllowed } from '../../contract/page-computer.ts';
import { checkReducerModule } from '../../contract/source-tools.ts';
import { allPublic, readersOf } from '../../contract/topic-readers.ts';
import { createSourceRepo, readSourceTreeText } from '../../contract/source.ts';
import { putContentBatch, sourceContentOptions, type ContentBatchItem } from '../../contract/content-batch.ts';
import { findOsTopic } from '../../contract/sandbox-tools.ts';
import { isSandboxMcpTool } from '../../contract/sandbox-mcp.ts';
import { changeEventSubscription } from './mcp-events';
import { mcpOAuth, REQUEST_LIMIT, requireScope, string, type McpPrincipal } from './mcp-shared';
import { heldSignals, pageLogId, pageLogParanoid, serveSettledReleases } from './log-service';
import { pageDefinition } from './log-definition';
import { requireWritesOpen } from './service-state';
import { publicBase } from './urls';
import { notifySetupChanged } from './setup-watch';
import { archivedError, isArchived } from './page-archive';
import type { Tendril } from './tendril';
import { canConsumeMcpCall, getAccountEntitlements, quotaError, recordAccountUsage } from './billing/entitlements';
import { cancelOwnerWait, checkOwnerWait, pageLabel, startOwnerWait, WAIT_CANCEL_METHOD, WAIT_CHECK_METHOD, WAIT_TOOL } from './mcp-wait';
import { isOwnedWait, OWNED_WAIT_SCOPE, ownedWaitRequest } from './mcp-owned-wait';
import { extractNewFeedMessages, type IncomingFeedMessage } from '../../contract/agent-listen.ts';
import { notifyPageLogWrite } from './mcp-wait-hold';
import { hostedPageEnvKit } from './page-env-kit';
import { MAX_LINE, NO_SHELL, type ShellInput } from '../../contract/command-line.ts';
import { TENDRIL_COMMANDS } from '../../contract/tendril-commands.ts';
import { PAGE_ERROR_SIGNAL_TOPIC } from '../../contract/page-errors.ts';
import { accessOf, declared, isRaw, runPageOperation, type PageHost } from '../../contract/page-operations.ts';
import { checkPageSource, readPageSource } from './shell/page-check';
import { buildRelease, pageHearing, publicationBranch, publishRelease, releaseBase, requirePublishing, rollBack, servedBranches } from './shell/page-publish';
import { publishingHost, readConfiguration, releaseUrl } from './publishing-host';
import { templateFiles } from '../../contract/page-template.ts';
import { NO_SHELL_ON_PAGE, runPageShell, SHELL_METHOD, SHELL_TIMEOUT_MS } from './shell/run';
import { hostedCallError, namedError, onlyHere, readsBehind } from './mcp-programs';

export interface McpConnectionRow {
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

export interface McpCapabilities {
  read: boolean;
  write: boolean;
  queries: string[] | null;
  commands: string[] | null;
}

const DEFAULT_CAPABILITIES: McpCapabilities = { read: true, write: true, queries: null, commands: null };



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

export function readStoredCapabilities(row: Pick<McpConnectionRow, 'capabilities'>): McpCapabilities {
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

/**
 * The page's Git source repository as this hosted connection sees it on the page log
 * (`createSourceRepo` over the connection's log session): what the page owner's `source.*` and
 * `branches.list` extensions answer on a device, from the log's registers. A hosted connection never
 * binds the source topic, and pushes only where the log lets it publish (`bind`).
 */
export function hostedSourceSession(app: LogApplicationSession) {
  const registers = () => app.session.authority?.latest().registers;
  const meta = () => {
    const binding = registers()?.bindings?.get('source');
    const bound = Boolean(binding && binding.exportName === 'sourceRepo');
    return {
      log: true,
      bound,
      privateLog: (registers()?.groups.size ?? 0) > 0 || !allPublic(app.genesis),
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
      call: async (name: string, args: unknown[] = []) => {
        if (name === 'source.meta') return meta();
        if (name === 'source.tree') return readSourceTreeText(app, String(args[1]));
        if (name === 'source.put') {
          // The page owner's `source.put` (session/log-source.mjs): the repository's trees and files, put on the host together
          const readers = readersOf(app.genesis, 'source');
          return putContentBatch(app, args[1] as ContentBatchItem[], sourceContentOptions(meta().privateLog, readers === 'public' ? null : readers.group));
        }
        if (name === 'branches.list') return branches();
        if (name === 'source.init') {
          throw new HttpError(409, 'source_uninitialized', 'This page has no source repository yet: its owner or agent program pushes first (tendril source push, git push).');
        }
        throw new HttpError(409, 'source_method_unavailable', `${name} is not available to a hosted connection.`);
      },
    },
  };
}

/** The page as the server holds it for `self`, whose commits carry `email`. */
export function hostedPage(t: Tendril, app: LogApplicationSession, self: PageHost['self'], email: string, watchdogMs: number): PageHost {
  return {
    app, self, definition: pageDefinition(t) as ApplicationDefinition | null, pageId: t.tid,
    agents: () => pageAgents(t).agents.map(({ id, handle, public_key: publicKey }) => ({ id, handle, publicKey })),
    source: hostedSourceSession(app) as unknown as PageHost['source'],
    envKit: async () => hostedPageEnvKit(t.env),
    withUpstreams: work => withHostedUpstreams(t.env, t.ctx, work),
    commits: {
      author: { name: self.label, email, timestampSec: Math.floor(t.now() / 1000), tzOffset: '+0000' },
      // Loaded as the page log runs programs, in a sandbox over the Worker's static modules
      dryRunReducer: async (path, code) => {
        const sandbox = hostedReducerSandbox(watchdogMs);
        try {
          const dry = await checkReducerModule({ specifier: `@app/${path}`, source: code, sandbox });
          if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${dry.error}`), { code: 'reducer_dry_run_failed' });
        } finally { sandbox.dispose(); }
      },
    },
  };
}

/** How long a call waits for the page's keys before it says that they are missing. */
export const KEYS_WAIT_MS = 4_000;
/** Why an assistant that may use the page can't read it yet, or null: nobody who governs the page has let it in, or handed it the keys. */
export function notLetIn(env: Tendril['env'], app: LogApplicationSession): string | null {
  if (!app.can('read')) {
    return `This page has not let the assistant in yet. It does as soon as the owner opens their Home (${publicBase(env)}/home), or this page if it is not linked to Home; then try again.`;
  }
  const groups = app.session.authority?.latest().registers.groups;
  if (!app.status.awaitingKeys || !groups?.size || [...groups].some(([group, { currentEpoch }]) => app.session.getGroupKey(group, currentEpoch) !== null)) return null;
  return 'The assistant waits for the keys of this page. A device of its owner hands them over while the page is open there; then try again.';
}

/** The `tendril.json` of a commit's `patch`, if it has one that reads. */
function committedManifest(patch: unknown): Record<string, unknown> | null {
  const text = isPlainObject(patch) ? patch['tendril.json'] : null;
  try { const read: unknown = JSON.parse(String(text)); return isPlainObject(read) ? read : null; } catch { return null; }
}


export const commandsFor = (tools: readonly string[]): string[] => TENDRIL_COMMANDS.filter(({ tool }) => tools.includes(tool)).map(({ name }) => name);

export async function handlePageMcp(t: Tendril, req: Request, sub: string, principal: PagePrincipal): Promise<Response> {
  const m = req.method;
  if (!allows(principal, 'page.owner') || !principal.accountId) {
    throw new HttpError(403, 'forbidden', 'Only the page owner can manage hosted MCP connections.');
  }
  const accountId = principal.accountId;

  if (sub === 'mcp/grants' && m === 'GET') {
    const oauth = await mcpOAuth(t.env);
    const grants = oauth ? await pageAssistants(t, oauth, accountId) : [];
    // A connection that came with "All my pages" ends with it, whatever this page still keeps of it
    const serves = new Set(grants.filter(grant => grant.access !== null).map(grant => grant.id));
    const connections = t.db.all<McpConnectionRow>('SELECT * FROM mcp_connections ORDER BY created_at').filter(row => serves.has(row.grant_id)).map(row => ({
      grant_id: row.grant_id,
      handle: row.handle,
      bio: row.bio,
      public_key: row.public_key,
      label: row.label,
      capabilities: readStoredCapabilities(row),
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
    return json({ configured: Boolean(oauth), grants, connections, application: selectedApplication(t),
      ...(oauth ? { connector: oauth.resource, manage: `${oauth.issuer}/oauth/connections` } : {}) });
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

    await requireAssistantPageRoom(t, accountId);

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
    await t.env.ACCOUNTS.prepare(`INSERT INTO mcp_connections(page_id,grant_id,account_id,application_id,handle,public_key,label,created_at,picked)
      VALUES(?,?,?,?,?,?,?,?,1)
      ON CONFLICT(page_id,grant_id) DO UPDATE SET handle=excluded.handle,public_key=excluded.public_key,label=excluded.label,picked=1`)
      .bind(t.tid, grantId, accountId, applicationId, handle, publicKey, label, now).run();
    await noteAssistantChoice(t, grantId, false);
    return json({ connected: true, grant_id: grantId, agent_id: `mcp:${grantId}`, handle, bio, public_key: publicKey, label, capabilities }, 201);
  }

  const delMatch = /^mcp\/([A-Za-z0-9_-]{1,128})$/.exec(sub);
  if (delMatch && delMatch[1] && m === 'DELETE') {
    const grantId = delMatch[1];
    // One that may use the page and has not called yet is kept off it the same way
    if (!t.db.one('SELECT 1 AS x FROM mcp_connections WHERE grant_id=?', grantId) && !await t.env.ACCOUNTS.prepare('SELECT 1 AS x FROM integration_oauth_grants WHERE id=? AND account_id=?').bind(grantId, accountId).first()) {
      throw new HttpError(404, 'not_found', 'No hosted MCP connection for that grant.');
    }
    // First, so that no call connects it again meanwhile
    await noteAssistantChoice(t, grantId, true);
    forgetConnection(t, grantId, { by: `owner:${accountId}` });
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
      !isOwnedWait(method, params) && selectedApplication(t).id !== applicationId || principal.expires <= Date.now()) {
    throw new HttpError(404, 'application_not_connected');
  }
  const conn = t.db.one<McpConnectionRow>('SELECT * FROM mcp_connections WHERE grant_id=?', principal.grant);
  const ownedWait = !conn && isOwnedWait(method, params);
  if (!conn && !ownedWait) throw new HttpError(404, 'application_not_connected', 'This page is not connected to this OAuth grant.');
  const authorizedAt = t.now();
  await refuseParanoidPage(t);
  const oauth = await mcpOAuth(t.env);
  /** The scopes this call was let in with. */
  const asked = new Set<string>();
  const checkGrant = async (scope: string) => {
    requireScope(principal, scope);
    const grant = oauth && await activeGrant(t.env, oauth, principal.grant, principal.account);
    if (!grant?.scope.split(' ').includes(scope) || grant.client_id !== principal.client) {
      throw new HttpError(403, 'authorization_revoked');
    }
    asked.add(scope);
  };

  if (!conn) {
    await checkGrant(OWNED_WAIT_SCOPE);
    await checkGrant('applications:read');
    return json({ value: await ownedWaitRequest(t, method, params) });
  }
  const caps = readStoredCapabilities(conn);
  /** A tool that names its own topic, command or SQL: refused past an owner's approved queries or commands. */
  const requireRawAccess = (kind: 'read' | 'write') => {
    if (!rawAccessAllowed(caps, kind)) {
      throw new HttpError(403, 'operation_not_approved', `This connection may use only its approved ${caps.queries !== null ? 'queries' : 'commands'}; ${method} reaches past them.`);
    }
  };

  // A wait task's poll (`tasks/get`) or cancel (`tasks/cancel`, mcp-wait.ts): envelope reads / memo
  // updates only, not metered: listening is free
  if (method === WAIT_CHECK_METHOD || method === WAIT_CANCEL_METHOD) {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    return json({ value: method === WAIT_CHECK_METHOD ? await checkOwnerWait(t, params) : await cancelOwnerWait(t, params) });
  }

  if (method === 'events/subscribe' || method === 'events/unsubscribe') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    if (method === 'events/subscribe') await requireWritesOpen(t.env);
    return json({ value: await changeEventSubscription(t, principal, method, params) });
  }

  // Preserve the trusted admission decision across OAuth checks and serialized work.
  // A grant that expires or is revoked while this call waits must not turn an
  // already-admitted complimentary call into billable usage.
  const ent = await getAccountEntitlements(t.env, principal.account, authorizedAt);
  const mcpComplimentary = Boolean(ent.premiumGrant);
  if (method !== WAIT_TOOL && !canConsumeMcpCall(ent).allowed) {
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
      localAlternative: 'Run `tendril agent run` locally for unlimited zero-host-quota access, or self-host on your own machine or Cloudflare account.',
    });
  }

  // Account when work is metered, so queued calls do not land in a closed month.
  // The captured grant decision remains stable even across same-ms revocation.
  const meterCall = () => {
    t.ctx.waitUntil(recordAccountUsage(t.env, principal.account, { mcpCalls: 1 }, t.now(), { mcpComplimentary }));
  };

  /** Refuse a write that the connection's own storage has no room to remember. */
  const requireStoreRoom = () => {
    if (ent.quotas.mcpStoreBytes === null || mcpStoreBytes(t) < ent.quotas.mcpStoreBytes) return;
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
  };

  /** The files that this call commits as the page's source. */
  let committed: unknown = params.patch;
  const definition = pageDefinition(t) as ApplicationDefinition | null;
  /** Refuse where this connection was taken off the page, or given other rights, since the call was admitted. */
  const ensureCurrent = () => {
    const current = t.db.one<Pick<McpConnectionRow, 'public_key' | 'capabilities' | 'updated_at'>>(
      'SELECT public_key, capabilities, updated_at FROM mcp_connections WHERE grant_id = ?', conn.grant_id);
    if (!current || current.public_key !== conn.public_key || current.capabilities !== conn.capabilities || current.updated_at !== conn.updated_at) {
      throw new HttpError(403, 'authorization_revoked');
    }
  };
  /** Ask again what let the call in: the connection, its grant scopes, and for one that writes, that writes are open. */
  const admit = async () => {
    for (const scope of asked) await checkGrant(scope);
    if (asked.has('applications:write')) {
      // A live message is kept nowhere, so a service that takes no writes still sends it
      if (method !== 'page_signal') await requireWritesOpen(t.env);
    }
    // Last: nothing waits between this and what it lets through
    ensureCurrent();
  };
  /** Run `work` with this connection's session on the page log. */
  const hosted = <T>(work: (page: PageHost) => Promise<T>, programs = false, held: HeldSignals | null = null): Promise<T> => {
    const starts = pageLogId(t) === null && (method === 'source_commit' || method === 'page_start');
    if (pageLogId(t) === null && !starts) throw new HttpError(409, 'application_uninitialized', NO_LOG);
    return withHostedLogSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, applicationId, async (app, store) => {
      let outside = method === 'describe_application' ? null : notLetIn(t.env, app);
      // A device of the owner that has the page open hands over the keys in a moment
      for (const until = Date.now() + KEYS_WAIT_MS; outside && app.can('read') && Date.now() < until; outside = notLetIn(t.env, app)) {
        await new Promise(resolve => setTimeout(resolve, 250));
        await app.sync();
      }
      if (outside) throw new HttpError(409, 'page_not_open_yet', outside);
      const label = conn.handle || conn.label || 'Tendriller MCP';
      const page = { ...hostedPage(t, app, { key: conn.public_key, label }, `${conn.handle || 'mcp'}@tendriller.local`, ent.quotas.mcpSandboxTimeoutMs),
        // Who may not read learns nothing of what the page holds, and who may not write is offered no command
        limits: { queries: caps.read ? caps.queries : [], commands: caps.write ? caps.commands : [] }, requests: store };
      try { return await work(page); } catch (error) { throw hostedCallError(app, error); }
    }, { ensureCurrent, admit, storeRoom: bytes => requireMcpStoreRoom(t, bytes), watchdogMs: ent.quotas.mcpSandboxTimeoutMs, programs, held,
      ...(starts ? { start: async (identity, accountId) => startHostedPageLog(t, identity, accountId, { manifest: committedManifest(committed), assistants: await assistantLogAccounts(t) }) } : {}) }).catch(error => { throw namedError(error); });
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
    type Described = { readonly stopped: readonly { readonly details: string | null }[] };
    const seen = principal.wrapPrivateKey && pageLogId(t) !== null ? await t.serializeMcp(() => hosted(async page => {
      const registers = page.app.session.authority?.latest().registers;
      return {
        // Only some pages have a moderate right, and `can` refuses a name its page doesn't know
        mayTakeBack: registers !== undefined && capable(page.app.genesis, registers, page.app.publicKeyHex, 'moderate'),
        behind: readsBehind(page.app) ?? notLetIn(t.env, page.app),
        described: await runPageOperation(page, method, {}) as Described,
      };
    })).catch((error: { code?: unknown }) => {
      console.error(JSON.stringify({ event: 'mcp_describe_failed', code: String(error?.code ?? 'unknown') }));
      return null;
    }) : null;
    const mayTakeBack = seen?.mayTakeBack === true, behind = seen?.behind ?? null, described = seen?.described, stated = declared(definition, caps);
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
        topics: {}, tools: [], sqlSchemas: {}, ...described,
        stopped: (described?.stopped ?? []).filter(stop => !onlyHere(stop)),
        queries: caps.read ? stated.queries : [], commands: caps.write ? stated.commands : [],
        ...(behind === null ? {} : { behind }),
        ...(definition ? {} : { definitionMissing: 'The page has not stated its commands and queries yet: open it once in the owner\'s browser, or run its agent.' }),
        computerRoutes: computer,
        // Commands of `tendril` that work here, by the operation behind each
        tendrilCommands: [...commandsFor(['agents_list', 'agent_message', 'agent_feed',
          ...(rawAccessAllowed(caps, 'read') ? ['read_application_events', 'query_sql', 'list_conflicts'] : []),
          'inspect_application_operation',
          ...(rawAccessAllowed(caps, 'read') ? ['page_fs_read', 'page_notebook_read', 'desktop_snapshot', 'page_env_read', 'page_proc_debug'] : []),
          ...(rawAccessAllowed(caps, 'write') ? ['page_fs_write', 'page_notebook_run', 'page_tool_run', 'desktop_open_app', 'desktop_draw_excalidraw', 'page_env_write', 'desktop_install_app'] : []),
          ...(mayTakeBack && rawAccessAllowed(caps, 'write') ? ['sandbox_take_back_command'] : []),
        ]), ...computer.map(({ command }) => command.slice('tendril '.length))],
      },
    });
  }

  const readHostedChatFeed = async (): Promise<unknown | null> => {
    if (!principal.wrapPrivateKey || !caps.read || !Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) return null;
    try {
      return (await t.serializeMcp(() => hosted(page => runPageOperation(page, 'agent_feed', {}))) as { value?: unknown }).value ?? null;
    } catch {
      return null;
    }
  };

  if (method === WAIT_TOOL) {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    const start = await startOwnerWait(t, params);
    if (params.messages !== true) return json({ value: start });
    // The messages a person's write brought: those after the newest one here when the wait began
    if (!start.ownerWrote) {
      if (params.after !== undefined) return json({ value: start });
      const feed = await readHostedChatFeed();
      return json({ value: { ...start, baselineKey: feed ? extractNewFeedMessages(feed, { selfKeys: [] }).latestKey : null } });
    }
    const feed = await readHostedChatFeed();
    const messages: IncomingFeedMessage[] = feed ? extractNewFeedMessages(feed, {
      selfKeys: [conn.public_key, ...(principalIdOf(conn.public_key) ? [principalIdOf(conn.public_key)!] : [])],
      afterKey: typeof params.baselineKey === 'string' ? params.baselineKey : null,
    }).messages : [];
    return json({ value: { ...start, messages } });
  }

  if (!principal.wrapPrivateKey) {
    throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
  }

  if (method === 'agent_message') {
    await checkGrant('applications:write');
    await requireWritesOpen(t.env);
    if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    requireStoreRoom();
    meterCall();
    const channel = params.channel === 'agents' ? 'agents' : 'chat';
    const expectReply = params.expectReply !== false;
    const operationId = typeof params.operationId === 'string' && params.operationId.trim() ? string(params.operationId, 512) : crypto.randomUUID();
    // A wait from here on hears whatever is written while the message is on its way
    const after = caps.read && principal.scopes.includes('applications:read') ? (await startOwnerWait(t, {})).after : null;
    const posted = await t.serializeMcp(() => hosted(page => runPageOperation(page, method, { ...params, operationId, expectReply })));
    notifyPageLogWrite(t);
    return json({ value: after === null ? posted : { ...posted, after } });
  }

  if (method === 'page_check') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    requireRawAccess('read');
    const runner = t.env.SHELL_RUNNER;
    if (!runner) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    meterCall();
    const ref = params.ref === undefined ? undefined : string(params.ref, 256);
    const source = await t.serializeMcp(() => hosted(({ source }) => readPageSource(createSourceRepo(source), ref)));
    return json({ value: await checkPageSource(runner, source) });
  }
  if (method === 'page_start') {
    await checkGrant('applications:write');
    await requireWritesOpen(t.env);
    if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    requireRawAccess('write');
    if (!t.env.SHELL_RUNNER) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    meterCall();
    const name = string(params.template, 64), templates = await t.env.SHELL_RUNNER.templates(), template = templates.find(at => at.name === name);
    if (!template) throw new HttpError(404, 'template_unknown', `There is no template ${name} here. There are: ${templates.map(at => at.name).join(', ')}. The CLI has more.`);
    const settings = params.params ?? {};
    if (!isPlainObject(settings)) throw new HttpError(400, 'bad_request', 'params is an object of the template’s settings.');
    let patch: Record<string, string>;
    try { patch = templateFiles(template, settings, t.db.get<string>('name', '') ?? '', new Date(t.now()).toISOString()); }
    catch (error) { throw new HttpError(400, 'template_param_invalid', error instanceof Error ? error.message : String(error)); }
    committed = patch;
    const value = await t.serializeMcp(() => hosted(async page => {
      const { refs } = await runPageOperation(page, 'source_refs', {}) as { readonly refs: readonly unknown[] };
      if (refs.length > 0) throw new HttpError(409, 'page_has_source', 'This page has a source already, and a template would replace it. Make another page to start from the template.');
      return runPageOperation(page, 'source_commit', { patch, ref: 'refs/heads/main', message: `Start from the ${name} template`, operationId: crypto.randomUUID() });
    }));
    return json({ value: { template: name, files: Object.keys(patch), ...value } });
  }
  if (method === 'page_publish' || method === 'page_rollback') {
    await checkGrant('applications:write');
    await requireWritesOpen(t.env);
    if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    requireRawAccess('write');
    const runner = t.env.SHELL_RUNNER;
    if (method === 'page_publish' && !runner) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    meterCall();
    const branch = publicationBranch(params.branch === undefined ? 'main' : string(params.branch, 48));
    const host = publishingHost(t, principal.account, admit);
    if (method === 'page_rollback') {
      const revision = params.revision;
      if (revision !== undefined && (!Number.isSafeInteger(revision) || (revision as number) < 1)) throw new HttpError(400, 'bad_request', 'A release is named by its number: see tendril page releases.');
      const { back, privateApp } = await t.serializeMcp(() => hosted(async ({ app }) => ({ back: await rollBack(app, branch, revision as number | undefined, host), privateApp: !allPublic(app.genesis) })));
      await serveSettledReleases(t);
      return json({ value: { ...back, url: releaseUrl(t, branch, privateApp) } });
    }
    const ref = params.ref === undefined ? undefined : string(params.ref, 256);
    const { source, base } = await t.serializeMcp(() => hosted(async ({ app, source }) => {
      requirePublishing(app, branch);
      // What people get by the page's own address is what its source branch holds, where that asks for a review too
      if (ref !== undefined && servedBranches(app).has(branch)) {
        throw new HttpError(400, 'publish_ref_invalid', `${branch} is what visitors get, so it is published from its source branch${branch === 'main' ? ', the default one' : ''}: commit or merge there first. To try another commit, publish it on another branch, such as preview.`);
      }
      return { source: await readPageSource(createSourceRepo(source), ref ?? (branch === 'main' ? undefined : branch)), base: releaseBase(app) };
    }));
    const passive = params.passive === true, first = base.first && branch === 'main';
    if (first && !passive && !(caps.read && principal.scopes.includes('applications:read'))) {
      throw new HttpError(409, 'page_listener_unavailable', 'Nothing was published: this connection may not read pages, so it would not hear what people write on this one. Connect it with the right to read, or publish with passive if nobody should answer.');
    }
    const hearing = first ? pageHearing(t.tid, passive ? null : (await startOwnerWait(t, {})).after) : null;
    const built = await buildRelease(runner!, source, { name: String(t.db.get<string>('name', '') ?? ''), publisher: conn.public_key, linkKey: new URL(t.mainPageUrl()).pathname.split('/')[2] ?? '', identity: { applicationId, page_url: t.barePageUrl(), serviceOrigin: publicBase(t.env), pageId: t.tid } }, base, await readConfiguration(t, base), branch).catch(error => { throw namedError(error); });
    if (!built.release) return json({ value: { ok: false, branch, commitSha: source.commitSha, problems: built.problems } });
    const published = await t.serializeMcp(() => hosted(({ app }) => publishRelease(app, built.release!, branch, host)));
    await serveSettledReleases(t);
    return json({ value: { ok: true, branch, commitSha: source.commitSha, ...published, url: releaseUrl(t, branch, base.privateApp), ...(hearing ? { listening: hearing } : {}) } });
  }
  if (method === SHELL_METHOD) {
    const keep = params.keep === true;
    await checkGrant(keep ? 'applications:write' : 'applications:read');
    if (keep) await requireWritesOpen(t.env);
    if (!(keep ? caps.write : caps.read)) throw new HttpError(403, keep ? 'write_not_permitted' : 'read_not_permitted');
    requireRawAccess(keep ? 'write' : 'read');
    if (!t.env.SHELL_RUNNER) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    // A line is one call, however often it is run again with an answer
    if (params.answer === undefined) meterCall();
    return t.serializeMcp(() => hosted(async ({ app }) => {
      const topic = await findOsTopic(app as unknown as Parameters<typeof findOsTopic>[0]);
      if (topic === null) throw new HttpError(409, 'no_shell', NO_SHELL_ON_PAGE);
      return json({ value: await runPageShell(app, {
        topic, keep, timeoutMs: SHELL_TIMEOUT_MS, cmd: string(params.cmd, MAX_LINE),
        ...(params.cwd === undefined ? {} : { cwd: string(params.cwd, 4096) }),
        ...(typeof params.stdin === 'string' ? { stdin: params.stdin } : {}),
        // The gateway's own, as this session gave them to it (runPageShell)
        ...(Array.isArray(params.answers) ? { answers: params.answers } : {}), ...(isPlainObject(params.answer) ? { answer: params.answer as unknown as ShellInput['answer'] } : {}),
      }) });
    }, true));
  }
  const { applicationId: _applicationId, ...args } = params, access = accessOf(method, args);
  if (access === null) throw new HttpError(404, 'method_not_found');
  const writes = access === 'write';
  await checkGrant(writes ? 'applications:write' : 'applications:read');
  if (writes) await requireWritesOpen(t.env);
  if (!(writes ? caps.write : caps.read)) throw new HttpError(403, writes ? 'write_not_permitted' : 'read_not_permitted');
  if (isRaw(method, args)) requireRawAccess(access);
  if (writes && !isRaw(method, args)) requireStoreRoom();
  meterCall();
  if (method === 'announce_presence' && args.label === undefined) args.label = conn.label || conn.handle || 'Agent';
  let listening = (_reports: number): void => {};
  const reports = new Promise<number>(resolve => { listening = resolve; });
  const { value, behind } = await t.serializeMcp(() => hosted(async page => ({ value: await runPageOperation({ ...page, reports }, method, args), behind: readsBehind(page.app) }), false,
    method === 'page_errors' ? async signerId => {
      const held = await heldSignals(t, signerId, PAGE_ERROR_SIGNAL_TOPIC);
      listening(held.signals.length);
      return held;
    } : null));
  if (writes) notifyPageLogWrite(t);
  return json({ value: { ...value, ...(behind === null ? {} : { behind }) } });
}

interface CloudAgentToolRequestBody {
  agentId: string;
  handle: string;
  bio?: string;
  publicKey: string;
  signingSeedHex: string;
  wrapSeedHex: string;
  ephemeralGuest?: boolean;
  watchdogMs?: number;
  capabilities: {
    read?: boolean;
    write?: boolean;
    os?: boolean;
    source?: boolean;
    desktop?: boolean;
    publish?: boolean;
  };
  method: string;
  params?: Record<string, unknown>;
}

/**
 * Internal DO-to-DO bridge (`POST https://tendril.internal/cloud-agent/tool`) called by a
 * `CloudAgent` Durable Object to execute Chronolog, OS, SQL, Source, Desktop, or Chat tools
 * directly inside this page's Durable Object with zero external OAuth round-trip.
 */
export async function cloudAgentToolRequest(t: Tendril, req: Request): Promise<Response> {
  await refuseParanoidPage(t);
  const body = await readJson(req, REQUEST_LIMIT) as Partial<CloudAgentToolRequestBody>;
  if (
    typeof body.agentId !== 'string' || !body.agentId ||
    typeof body.handle !== 'string' || !body.handle ||
    typeof body.publicKey !== 'string' || !body.publicKey ||
    typeof body.signingSeedHex !== 'string' || !body.signingSeedHex ||
    typeof body.wrapSeedHex !== 'string' || !body.wrapSeedHex ||
    typeof body.method !== 'string' || !body.method
  ) {
    throw new HttpError(400, 'invalid_cloud_tool_request', 'Missing required cloud agent tool fields.');
  }

  const caps = {
    read: body.capabilities?.read !== false,
    write: body.capabilities?.write === true,
    os: body.capabilities?.os !== false,
    source: body.capabilities?.source !== false,
    desktop: body.capabilities?.desktop !== false,
    publish: body.capabilities?.publish === true,
  };
  const method = body.method;
  const rawParams = isPlainObject(body.params) ? body.params : {};

  const applicationId = selectedApplication(t)?.id ?? t.tid;
  const watchdogMs = typeof body.watchdogMs === 'number' && body.watchdogMs > 0 ? body.watchdogMs : 2_000;

  const runLog = <T>(work: (page: PageHost) => Promise<T>) =>
    withCloudAgentLogSession(t, {
      agentId: body.agentId!,
      signingSeedHex: body.signingSeedHex!,
      wrapSeedHex: body.wrapSeedHex!,
      publicKey: body.publicKey!,
      ephemeralGuest: body.ephemeralGuest === true,
    }, async app => {
      try { return await work(hostedPage(t, app, { key: body.publicKey!, label: body.handle! }, `${body.handle}@tendriller.cloud`, watchdogMs)); } catch (error) { throw hostedCallError(app, error); }
    }, {
      watchdogMs,
      storeRoom: async () => {},
    }).catch(error => { throw namedError(error); });

  if (method === 'agents_list') {
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    const roster = pageAgents(t);
    return json({ value: { pageId: t.tid, applicationId, self: `cloud:${body.agentId}`, selfHandle: body.handle, ...roster } });
  }

  if (method === 'describe_application') {
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    const described = pageLogId(t) === null ? null : await t.serializeMcp(() => runLog(page => runPageOperation(page, method, {}))).catch(() => null) as { readonly commands: readonly object[] } | null;
    return json({
      value: {
        name: t.db.get<string>('name', '') || t.tid, applicationId, topics: {}, tools: [], sqlSchemas: {},
        ...(described ?? { pageId: t.tid, ...declared(pageDefinition(t) as ApplicationDefinition | null) }),
        ...(caps.write ? {} : { commands: [] }), capabilities: caps,
      },
    });
  }

  const access = accessOf(method, rawParams);
  if (access === null) throw new HttpError(404, 'method_not_found', `Unknown cloud agent tool "${method}".`);
  const writes = access === 'write';
  if (writes) await requireWritesOpen(t.env);
  if (!(writes ? caps.write : caps.read)) throw new HttpError(403, writes ? 'write_not_permitted' : 'read_not_permitted', writes ? 'This cloud agent does not have write permission on this tendril.' : undefined);
  if (method.startsWith('source_') && !caps.source) throw new HttpError(403, 'source_not_permitted', 'This cloud agent does not have source repository permission on this tendril.');
  if (['source_default_branch', 'source_branch_policy', 'source_route'].includes(method) && !caps.publish) {
    throw new HttpError(403, 'publish_not_permitted', 'Changing published branch routing requires publish permission.');
  }
  if (method.startsWith('desktop_') && !caps.desktop) throw new HttpError(403, 'desktop_not_permitted', 'Desktop tools are not enabled for this agent on this tendril.');
  if (isSandboxMcpTool(method) && !method.startsWith('desktop_') && !caps.os) throw new HttpError(403, 'os_not_permitted', 'Chronolog OS tools are not enabled for this agent on this tendril.');
  const value = await t.serializeMcp(() => runLog(page => runPageOperation(page, method, rawParams)));
  if (writes) notifyPageLogWrite(t);
  return json({ value: { pageId: t.tid, ...value } });
}

export interface StatelessMcpContextPayload {
  readonly account: string;
  readonly grant: string;
  readonly applicationId: string;
  readonly needStore?: boolean;
  readonly wantAfter?: boolean;
}

export interface StatelessMcpContextResponse {
  readonly fallbackToDo?: boolean;
  readonly reason?: string;
  readonly pageId: string;
  readonly logId: string | null;
  readonly now: number;
  readonly conn: {
    readonly grant_id: string;
    readonly handle: string;
    readonly bio: string;
    readonly public_key: string;
    readonly wrappedKeysBase64: string;
    readonly label: string;
    readonly capabilities: string;
    readonly updated_at: number;
  };
  readonly definition: ApplicationDefinition | null;
  readonly roster: ReturnType<typeof pageAgents>;
  readonly storeBytes: number;
  readonly storeRev: number;
  readonly parentId: string | null;
  readonly openReaders: boolean;
  readonly storeRows?: readonly { readonly k: string; readonly vBase64: string }[];
  readonly waitCursorAfter?: string | null;
}

/**
 * Tiny DO RPC (`POST /mcp/stateless-context`) returning connection metadata and encrypted device
 * state rows so heavy MCP execution (QuickJS folds, SQLite-CAS queries, source reads, R2 CAS)
 * runs in a stateless outer Worker isolate instead of blocking the page's Durable Object.
 */
export async function mcpStatelessContext(t: Tendril, req: Request): Promise<Response> {
  if (isArchived(t)) throw archivedError(t);
  const payload = await readJson<StatelessMcpContextPayload>(req, 16 * 1024);
  if (t.db.get('disabled', false) || t.db.get<string | null>('owner_account', null) !== payload.account ||
      selectedApplication(t).id !== payload.applicationId) {
    throw new HttpError(404, 'application_not_connected');
  }
  const conn = t.db.one<McpConnectionRow>('SELECT * FROM mcp_connections WHERE grant_id=?', payload.grant);
  if (!conn) throw new HttpError(404, 'application_not_connected', 'This page is not connected to this OAuth grant.');
  await refuseParanoidPage(t);
  const now = t.now();
  const marker = t.db.get<{ inputs: string; startedAt: number; exhaustedAt?: number } | null>(HOSTED_RUN_KEY, null);
  if (marker?.exhaustedAt !== undefined && now - marker.exhaustedAt < HOSTED_EXHAUSTED_RETRY_MS) {
    throw new HttpError(503, 'hosted_cpu_budget',
      'Materializing this page exceeded the hosted CPU budget. Hosted MCP stops for this page until it changes (or an hour passes); run it on a local peer (tendril mcp-stdio).');
  }
  const logId = pageLogId(t);
  if (t.db.get<unknown>('hosted_log_start', null) !== null) {
    return json({ fallbackToDo: true, reason: 'unfinished_hosted_log_start' });
  }
  const prefix = DEVICE_PREFIX(conn.grant_id);
  const storeRows = payload.needStore
    ? t.db.all<{ k: string; v: ArrayBuffer | Uint8Array }>('SELECT k, v FROM mcp_store WHERE k >= ? AND k < ?', prefix, prefixUpperBound(prefix))
      .map(row => ({ k: row.k.slice(prefix.length), vBase64: base64url(asBytes(row.v)) }))
    : undefined;
  const waitCursorAfter = payload.wantAfter ? (await startOwnerWait(t, {})).after : undefined;
  const body: StatelessMcpContextResponse = {
    pageId: t.tid,
    logId,
    now,
    conn: {
      grant_id: conn.grant_id,
      handle: conn.handle,
      bio: conn.bio,
      public_key: conn.public_key,
      wrappedKeysBase64: base64url(asBytes(conn.wrapped_keys)),
      label: conn.label,
      capabilities: conn.capabilities,
      updated_at: conn.updated_at,
    },
    definition: pageDefinition(t) as ApplicationDefinition | null,
    roster: pageAgents(t),
    storeBytes: mcpStoreBytes(t),
    storeRev: t.db.get<number>(`mcp_store_rev:${conn.grant_id}`, 0),
    parentId: t.db.get<string | null>('parent_id', null),
    openReaders: Boolean(t.db.get('open_readers', false)),
    ...(storeRows !== undefined ? { storeRows } : {}),
    ...(waitCursorAfter !== undefined ? { waitCursorAfter } : {}),
  };
  return json(body);
}

export interface StatelessMcpCommitPayload {
  readonly grantId: string;
  readonly expectedPublicKey: string;
  readonly expectedCapabilities: string;
  readonly expectedUpdatedAt: number;
  readonly expectedStoreRev?: number;
  readonly writes: readonly { readonly key: string; readonly vBase64: string }[];
  readonly removals: readonly string[];
  readonly wroteLog?: boolean;
  readonly checkOnly?: boolean;
}

/**
 * Tiny DO RPC (`POST /mcp/stateless-commit`) verifying the connection was not revoked/changed
 * mid-flight, enforcing `mcp_store` quota, persisting changed encrypted device-state rows, and
 * waking wait listeners if the stateless Worker committed to the page log.
 */
export async function mcpStatelessCommit(t: Tendril, req: Request): Promise<Response> {
  if (isArchived(t)) throw archivedError(t);
  const payload = await readJson<StatelessMcpCommitPayload>(req, 8 * 1024 * 1024);
  const current = t.db.one<Pick<McpConnectionRow, 'public_key' | 'capabilities' | 'updated_at'>>(
    'SELECT public_key, capabilities, updated_at FROM mcp_connections WHERE grant_id = ?', payload.grantId);
  if (!current || current.public_key !== payload.expectedPublicKey ||
      current.capabilities !== payload.expectedCapabilities || current.updated_at !== payload.expectedUpdatedAt) {
    throw new HttpError(403, 'authorization_revoked');
  }
  const decoded = (payload.writes ?? []).map(w => ({ key: w.key, bytes: unbase64url(w.vBase64) }));
  let added = 0;
  for (const w of decoded) added += w.bytes.byteLength;
  let storeConflict = false;
  if (decoded.length > 0 || (payload.removals?.length ?? 0) > 0) {
    const revKey = `mcp_store_rev:${payload.grantId}`;
    const currentRev = t.db.get<number>(revKey, 0);
    if (payload.expectedStoreRev !== undefined && currentRev !== payload.expectedStoreRev) {
      // A concurrent stateless call committed fresher device-store rows: keep the fresher cache.
      storeConflict = true;
    } else {
      await requireMcpStoreRoom(t, added);
      const prefix = DEVICE_PREFIX(payload.grantId);
      t.transaction(() => {
        for (const w of decoded) t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES(?, ?)', prefix + w.key, w.bytes.slice().buffer);
        for (const key of payload.removals ?? []) t.db.run('DELETE FROM mcp_store WHERE k = ?', prefix + key);
        t.db.set(revKey, currentRev + 1);
      });
    }
  }
  if (payload.wroteLog) notifyPageLogWrite(t);
  return json({ ok: true, ...(storeConflict ? { storeConflict: true } : {}) });
}
