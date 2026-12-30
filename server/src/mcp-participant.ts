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
import { PAGE, SIGNED_IN, applicationCommand, bindApplicationSession, bytesToHex, capable, normalizeJsonValue, type ApplicationDefinition } from '@chronolog/peer-session';
import { principalIdOf } from '../../contract/principal.ts';
import type { LogApplicationSession, LogOperation } from '@chronolog/peer-session/log-service';
import type { BytesStore } from '@chronolog/peer-session';
import { readHistoryEvents } from '../../contract/history-events.ts';
import { activeGrant } from './accounts/oauth-data';
import { assistantLogAccounts, forgetConnection, noteAssistantChoice, pageAssistants, requireAssistantPageRoom } from './assistant-access';
import { allows, type PagePrincipal } from './access';
import { addActivity } from './activity';
import { notifyRosterChanged, pageAgents, validAgentBio, validAgentHandle } from './agent-grants';
import { selectedApplication } from './application';
import { HttpError, isPlainObject, json, readJson } from './http';
import { unbase64url } from './mcp-crypto';
import type { UpstreamContext } from '../../contract/source-upstreams.ts';
import { withHostedUpstreams } from './source-upstreams';
import { startHostedPageLog } from './hosted-page-log';
import { hostedReducerSandbox, NO_LOG, publishAgentPresence, withCloudAgentLogSession, withHostedLogSession, type HeldSignals } from './mcp-log-session';
import { computerRoute, computerRoutes, hostedComputerTools, missingFileApproval, rawAccessAllowed, validComputerInput, writtenFiles } from './mcp-computer';
import { checkReducerModule, runSourceTool, sourceTool } from '../../contract/source-tools.ts';
import { allPublic, readersOf } from '../../contract/topic-readers.ts';
import { isStopError, summarizeStops, withStops } from '../../contract/page-stops.ts';
import { createSourceRepo, readSourceTreeText } from '../../contract/source.ts';
import { putContentBatch, sourceContentOptions, type ContentBatchItem } from '../../contract/content-batch.ts';
import {
  discoverLogTools,
  findOsTopic,
} from '../../contract/sandbox-tools.ts';
import {
  dispatchSandboxMcpTool,
  isSandboxMcpTool,
  sandboxMcpToolAccess,
} from '../../contract/sandbox-mcp.ts';
import { changeEventSubscription } from './mcp-events';
import { mcpOAuth, REQUEST_LIMIT, requireScope, string, UNPORTED_TOOLS, type McpPrincipal } from './mcp-shared';
import { heldSignals, pageLogId, pageLogParanoid, serveSettledReleases } from './log-service';
import { pageDefinition } from './log-definition';
import { requireWritesOpen } from './service-state';
import { publicBase } from './urls';
import { notifySetupChanged } from './setup-watch';
import type { Tendril } from './tendril';
import { canConsumeMcpCall, getAccountEntitlements, quotaError, recordAccountUsage } from './billing/entitlements';
import {
  cancelOwnerWait,
  checkOwnerWait,
  pageLabel,
  startOwnerWait,
  WAIT_CANCEL_METHOD,
  WAIT_CHECK_METHOD,
  WAIT_TOOL,
} from './mcp-wait';
import { isOwnedWait, OWNED_WAIT_SCOPE, ownedWaitRequest } from './mcp-owned-wait';
import {
  extractNewFeedMessages,
  formatReplyWithoutListen,
  shouldListenAfter,
  type IncomingFeedMessage,
} from '../../contract/agent-listen.ts';
import { notifyPageLogWrite } from './mcp-wait-hold';
import { hostedPageEnvKit } from './page-env-kit';
import { exportQueries } from '../../contract/page-export.ts';
import { parsePresenceArgs, PROGRAM_TOOLS } from '../../contract/page-mcp.ts';
import { MAX_LINE, NO_SHELL } from './mcp-commands';
import { PAGE_ERROR_SIGNAL_TOPIC } from '../../contract/page-errors.ts';
import { readBrowserErrors, readPeople, readReleases } from './mcp-page-reads';
import { checkPageSource, readPageSource } from './shell/page-check';
import { buildRelease, pageHearing, publicationBranch, publishRelease, releaseBase, requirePublishing, rollBack, servedBranches } from './shell/page-publish';
import { publishingHost, readConfiguration, releaseUrl, requirePublishingAllowed } from './publishing-host';
import { templateFiles } from '../../contract/page-template.ts';
import { NO_SHELL_ON_PAGE, runPageShell, SHELL_METHOD, SHELL_TIMEOUT_MS } from './shell/run';
import { fault, knownCode } from './mcp-errors';
import { hostedCallError, namedError, onlyHere, programToolError, readsBehind } from './mcp-programs';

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

export function mapApplicationError(error: unknown, kind: 'command' | 'query', name: string): Error {
  if (error instanceof HttpError) return error;
  if (isStopError(error)) return error; // `hosted` words it
  const code = knownCode(error);
  if (code === null) return fault(error);
  const message = (error as Error).message;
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

/** The page's bound topics, with their program identity. */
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

/** Commands of the page after `params.cursor`, for an agent to read. */
async function readEvents(app: LogApplicationSession, params: Record<string, unknown>) {
  const topics = Array.isArray(params.topics) ? params.topics.slice(0, 24).map(v => string(v, 128)) : undefined;
  const limit = params.limit === undefined ? 50 : Math.min(256, Math.max(1, Math.floor(Number(params.limit)) || 1));
  // The cursor remembers the not-yet-final commands it delivered (contract/history-events.mjs)
  const cursor = typeof params.cursor === 'string' && params.cursor ? string(params.cursor, 262_144) : undefined;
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
  return { revision: app.revision, value: { events, cursor: page.next, more: page.more } };
}

/** `query_sql` or `list_conflicts` on the topic the call names, or the page's only SQL topic. */
async function runSql(app: LogApplicationSession, method: string, params: Record<string, unknown>) {
  const input = method === 'query_sql'
    ? { query: 'sql', arguments: { sql: string(params.sql, 8192), params: Array.isArray(params.params) ? params.params : [], format: params.format === 'rows' ? 'rows' : 'objects' } }
    : { query: 'conflicts', arguments: { unresolvedOnly: params.unresolvedOnly !== false } };
  const topic = await sqlTopic(app, typeof params.topic === 'string' && params.topic.trim() ? params.topic.trim() : null);
  try {
    const value = await app.query(topic, input);
    return { topic, revision: app.revision, value };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (method === 'query_sql' && /not authorized|authorization denied|readonly/i.test(msg)) {
      throw new HttpError(403, 'sql_read_only', 'query_sql only permits read-only SQL queries.');
    }
    // The SQL engine's words arrive as the program's (`reducer:crash: …`)
    if (knownCode(err) === null) throw fault(err);
    throw new HttpError(400, method === 'query_sql' ? 'sql_query_failed' : 'conflicts_query_failed', msg);
  }
}

/** A query the page declares, by name or through one of the computer's shortcuts. */
async function runQuery(bound: Bound | null, definition: ApplicationDefinition | null, name: string, computer: (typeof hostedComputerTools)[number] | undefined, params: Record<string, unknown>) {
  if (!bound || !Object.hasOwn(definition?.queries ?? {}, name)) throw new HttpError(404, 'query_not_found', `Unknown query "${name}".`);
  try {
    const rawIn = isPlainObject(params.input) ? params.input : {};
    const input = computer
      ? (computer.topicKind === 'vfs'
          ? { ...rawIn, ...(computer.operation === 'readRange' && !rawIn.encoding ? { encoding: 'utf8' } : {}) }
          : {})
      : (params.input ?? null);
    if (computer?.topicKind === 'vfs' && !validComputerInput(computer, input)) throw new HttpError(400, 'invalid_arguments');
    const result = await bound.query(name, input as never) as { revision: unknown; value: unknown };
    return { revision: result.revision, value: result.value };
  } catch (err) { throw mapApplicationError(err, 'query', name); }
}

/** A tool for the page's files, desktop and packages. What it refuses (no such file, text to replace not found) reaches the agent in its words. */
function runSandbox(t: Tendril, app: LogApplicationSession, method: string, args: Record<string, unknown>, deviceKey: string | null) {
  return dispatchSandboxMcpTool(app, method, args, { deviceKey, envKit: async () => hostedPageEnvKit(t.env) });
}

const hostedSource = (app: LogApplicationSession) => createSourceRepo(hostedSourceSession(app) as unknown as Parameters<typeof createSourceRepo>[0]);

/** A tool of the page's own source repository; commits carry `author`. */
async function runSource(t: Tendril, app: LogApplicationSession, method: string, args: Record<string, unknown>, author: { name: string; email: string }, watchdogMs: number) {
  try {
    const runTool = (upstreams?: UpstreamContext) => runSourceTool(method, hostedSource(app), args, {
      ...(upstreams ? { upstreams } : {}),
      author: { ...author, timestampSec: Math.floor(Date.now() / 1000), tzOffset: '+0000' },
      // Loaded as the page log runs programs, in a sandbox over the Worker's static modules
      dryRunReducer: async (path: string, code: string) => {
        const sandbox = hostedReducerSandbox(watchdogMs);
        try {
          const dry = await checkReducerModule({ specifier: `@app/${path}`, source: code, sandbox });
          if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${dry.error}`), { code: 'reducer_dry_run_failed' });
        } finally { sandbox.dispose(); }
      },
    });
    return method.startsWith('source_upstream') ? await withHostedUpstreams(t.env, t.ctx, runTool) : await runTool();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code = knownCode(error);
    if (code === null) throw fault(error);
    throw new HttpError(409, /^[a-z][a-z0-9_:]{0,63}$/u.test(code) ? code : 'source_failed', (error as Error).message);
  }
}

/** The recipients of a chat message as the page's log names them: `*`, or a key, which a handle stands for. */
function recipientKeys(t: Tendril, to: unknown): string[] {
  const toHex = (raw: string): string => {
    if (/^[a-f0-9]{3904}$/iu.test(raw)) return raw.toLowerCase();
    const b64 = raw.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    if (bin.length !== 1952) throw new HttpError(400, 'invalid_agent_key', 'Agent public key is not a valid 1952-byte ML-DSA-65 key.');
    let out = '';
    for (let i = 0; i < bin.length; i++) out += bin.charCodeAt(i).toString(16).padStart(2, '0');
    return out;
  };
  return (Array.isArray(to) ? to : []).map((target: unknown) => {
    if (target === '*') return '*';
    const raw = string(target, 3904);
    if (/^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/iu.test(raw)) return raw.toLowerCase();
    if (/^[A-Za-z0-9+/_-]{2603}=?$/u.test(raw)) return toHex(raw);
    const handle = raw.replace(/^@+/, '').toLowerCase();
    const hit = pageAgents(t).agents.find(a => a.handle === handle);
    if (!hit) throw new HttpError(404, 'unknown_agent_handle', `No agent @${handle} on this page.`);
    return toHex(hit.public_key);
  });
}

/** How long a call waits for the page's keys before it says that they are missing. */
const KEYS_WAIT_MS = 4_000;
/** Why an assistant that may use the page can't read it yet, or null: nobody who governs the page has let it in, or handed it the keys. */
function notLetIn(t: Tendril, app: LogApplicationSession): string | null {
  if (!app.can('read')) {
    return `This page has not let the assistant in yet. It does as soon as the owner opens their Home (${publicBase(t.env)}/home), or this page if it is not linked to Home; then try again.`;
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
  /** Ask again what let the call in: the connection, its grant scopes, and for one that writes, that writes are open and that it may publish. */
  const admit = async () => {
    for (const scope of asked) await checkGrant(scope);
    if (asked.has('applications:write')) {
      // A live message is kept nowhere, so a service that takes no writes still sends it
      if (method !== 'page_signal') await requireWritesOpen(t.env);
      if (method === 'page_publish' || method === 'page_rollback') await requirePublishingAllowed(t.env, principal.grant);
    }
    // Last: nothing waits between this and what it lets through
    ensureCurrent();
  };
  /** Run `work` with this connection's session on the page log, bound to the page's definition. */
  const hosted = <T>(work: (ctx: { app: LogApplicationSession; bound: Bound | null; store: BytesStore }) => Promise<T>, programs = false, held: HeldSignals | null = null): Promise<T> => {
    const starts = pageLogId(t) === null && (method === 'source_commit' || method === 'page_start');
    if (pageLogId(t) === null && !starts) throw new HttpError(409, 'application_uninitialized', NO_LOG);
    return withHostedLogSession(t, conn, principal.wrapPublicKey, principal.wrapPrivateKey!, applicationId, async (app, store) => {
      let bound: Bound | null = null;
      if (definition) {
        try { bound = bindApplicationSession(app as never, definition) as unknown as Bound; }
        catch (error) {
          if (knownCode(error) === null) throw fault(error);
          throw new HttpError(409, 'definition_invalid', (error as Error).message);
        }
      }
      let outside = method === 'describe_application' ? null : notLetIn(t, app);
      // A device of the owner that has the page open hands over the keys in a moment
      for (const until = Date.now() + KEYS_WAIT_MS; outside && app.can('read') && Date.now() < until; outside = notLetIn(t, app)) {
        await new Promise(resolve => setTimeout(resolve, 250));
        await app.sync();
      }
      if (outside) throw new HttpError(409, 'page_not_open_yet', outside);
      try { return await work({ app, bound, store }); } catch (error) { throw hostedCallError(app, error); }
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
    let topics: Record<string, unknown> = {};
    let discoveredTools: Array<Record<string, unknown>> = [];
    const sqlSchemas: Record<string, unknown> = {};
    let stopped: Awaited<ReturnType<typeof summarizeStops>> = [], mayTakeBack = false, behind: string | null = null;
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
        const members = app.members(), registers = app.session.authority?.latest().registers;
        return {
          topics: bound,
          tools,
          stopped: await summarizeStops((await withStops(app).stopped.list()).filter(stop => !onlyHere(stop))),
          behind: readsBehind(app) ?? notLetIn(t, app),
          // Only some pages have a moderate right, and `can` refuses a name its page doesn't know
          mayTakeBack: registers !== undefined && capable(app.genesis, registers, app.publicKeyHex, 'moderate'),
          membership: {
            memberCount: members.length,
            role: members.find(m => m.principalHex === app.id)?.role ?? null,
            // The role a signed-in account the log names no other way gets: the `@signed-in` grant
            // on the page (none on a page that follows Home)
            selfAdmitRole: app.grants().find(g => g.subject === SIGNED_IN && g.target === PAGE)?.role ?? null,
            canRead: app.can('read'),
          },
        };
      })).catch((error: { code?: unknown }) => {
        console.error(JSON.stringify({ event: 'mcp_describe_failed', code: String(error?.code ?? 'unknown') }));
        return null;
      });
      if (inspected) { topics = inspected.topics; discoveredTools = inspected.tools; membership = inspected.membership; ({ stopped, mayTakeBack, behind } = inspected); }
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
        stopped,
        ...(behind === null ? {} : { behind }),
        ...(definition ? {} : { definitionMissing: 'The page has not stated its commands and queries yet: open it once in the owner\'s browser, or run its agent.' }),
        queries,
        commands,
        computerRoutes: computer,
        builtinTools: ['agents_list', 'agent_message', 'agent_feed', WAIT_TOOL,
          ...(rawAccessAllowed(caps, 'read') ? ['read_application_events', 'query_sql', 'list_conflicts'] : []),
          'inspect_application_operation',
          ...(rawAccessAllowed(caps, 'read') ? ['page_fs_read', 'page_notebook_read', 'desktop_snapshot', 'page_env_read', 'page_proc_debug'] : []),
          ...(rawAccessAllowed(caps, 'write') ? ['page_fs_write', 'page_notebook_run', 'page_tool_run', 'desktop_open_app', 'desktop_draw_excalidraw', 'page_env_write', 'desktop_install_app'] : []),
          ...(mayTakeBack && rawAccessAllowed(caps, 'write') ? ['sandbox_take_back_command'] : []),
          ...new Set(computer.map(({ name }) => name))],
      },
    });
  }

  const readHostedChatFeed = async (): Promise<unknown | null> => {
    if (!principal.wrapPrivateKey || !caps.read || !Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) return null;
    try {
      return await t.serializeMcp(() => hosted(async ({ bound }) => {
        if (!bound) return null;
        const res = await bound.query('agentFeed', null as never) as { value?: unknown };
        return res?.value ?? null;
      }));
    } catch {
      return null;
    }
  };

  if (method === 'announce_presence') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    if (!principal.wrapPrivateKey) {
      throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
    }
    meterCall();
    const parsed = parsePresenceArgs(params, conn.label || conn.handle || 'Agent');
    await t.serializeMcp(() => hosted(async ({ app }) => {
      await publishAgentPresence(app, parsed);
    }));
    return json({
      value: {
        announced: true,
        label: parsed.label,
        phase: parsed.phase,
        ...(parsed.path ? { path: parsed.path } : {}),
        summary: parsed.summary,
        publicKey: conn.public_key,
        _text: `Announced presence as "${parsed.label}" (${parsed.phase}: ${parsed.summary}).`,
      },
    });
  }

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
    const channel = params.channel === 'agents' ? 'agents' : 'chat';
    const expectReply = params.expectReply !== false;
    const listen = caps.read && principal.scopes.includes('applications:read') && shouldListenAfter({
      listenAfter: typeof params.listenAfter === 'boolean' ? params.listenAfter : undefined,
      channel,
      expectReply,
    });
    const operationId = typeof params.operationId === 'string' && params.operationId.trim()
      ? string(params.operationId, 512)
      : crypto.randomUUID();
    const preCursor = listen ? await startOwnerWait(t, {}) : null;
    const posted = await t.serializeMcp(() => hosted(async ({ app, bound, store }) => {
      if (!bound || !Object.hasOwn(definition?.commands ?? {}, 'agentMessage')) {
        throw new HttpError(404, 'command_not_found', 'Unknown command "agentMessage".');
      }
      const input = {
        channel,
        to: recipientKeys(t, params.to),
        text: string(params.text, 8000),
        ...(params.data !== undefined ? { data: params.data } : {}),
        ...(Array.isArray(params.attachments) ? { attachments: params.attachments } : {}),
        ...(isPlainObject(params.inReplyTo) ? { inReplyTo: params.inReplyTo } : {}),
        hopCount: typeof params.hopCount === 'number' ? params.hopCount : 0,
        expectReply,
        ...(params.replyToUser === true ? { replyToUser: true } : {}),
      };
      const fingerprint = await computeRequestFingerprint(method, 'agentMessage', input);
      const requests = await readRequests(store);
      const existing = requests[operationId];
      if (existing && existing.fingerprint !== fingerprint) {
        throw new HttpError(409, 'operation_id_conflict', 'operationId was already used for a different request.');
      }
      let op: LogOperation | null = existing ? await app.operations.get(operationId) : null;
      if (!op) {
        try { op = await bound.command('agentMessage', input as never, { operationId }); }
        catch (error) { throw mapApplicationError(error, 'command', 'agentMessage'); }
        requests[operationId] = { fingerprint, operationId };
        await store.put(REQUESTS_KEY, new TextEncoder().encode(JSON.stringify(requests)));
      }
      const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
      const inspected = await op.inspect();
      let postFeedKey: string | null = null;
      if (listen && Object.hasOwn(definition?.queries ?? {}, 'agentFeed')) {
        try {
          const feedRes = await bound.query('agentFeed', null as never) as { value?: unknown };
          postFeedKey = extractNewFeedMessages(feedRes?.value, { selfKeys: [] }).latestKey;
        } catch { /* ignore */ }
      }
      if (listen) {
        await publishAgentPresence(app, {
          label: conn.label || conn.handle || 'Agent',
          phase: 'listening',
          summary: 'Listening in Room Chat',
        }).catch(() => {});
      }
      return {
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
        postFeedKey,
      };
    }));
    notifyPageLogWrite(t);
    const label = pageLabel(String(t.db.get<string>('name', '') ?? ''), t.tid);
    const sentSummary = `Posted to ${channel} on ${label} (operationId: ${operationId}).`;
    if (preCursor === null) {
      return json({
        value: {
          ...posted.value,
          listened: false,
          _text: formatReplyWithoutListen({ sentSummary, replyTool: 'agent_message', waitTool: WAIT_TOOL, plain: true }),
        },
      });
    }
    // The Worker listens (mcp-wait-hold.ts) and words the answer: this object is done
    return json({ value: { ...posted.value, _listen: { ...preCursor, baselineKey: posted.postFeedKey, sentSummary } } });
  }

  if (method === 'page_people' || method === 'page_releases') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    requireRawAccess('read');
    meterCall();
    const branch = params.branch === undefined ? 'main' : string(params.branch, 128);
    return json({ value: await t.serializeMcp(() => hosted<unknown>(async ({ app }) => method === 'page_people' ? readPeople(app, conn.public_key, new Map(pageAgents(t).agents.map(({ id, handle }) => [id, `@${handle}`]))) : readReleases(app, branch))) });
  }
  if (method === 'page_errors') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    requireRawAccess('read');
    meterCall();
    let listening = (_reports: number): void => {};
    const reports = new Promise<number>(resolve => { listening = resolve; });
    return json({ value: await t.serializeMcp(() => hosted(({ app }) => readBrowserErrors(app, t.tid, reports), false, async signerId => {
      const held = await heldSignals(t, signerId, PAGE_ERROR_SIGNAL_TOPIC);
      listening(held.signals.length);
      return held;
    })) });
  }
  if (method === 'page_signal') {
    await checkGrant('applications:write');
    if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    requireRawAccess('write');
    meterCall();
    const topic = string(params.topic, 64), ttlMs = params.ttlMs as number | undefined;
    if (params.message === undefined) throw new HttpError(400, 'invalid_arguments', 'Give the message, as JSON.');
    await t.serializeMcp(() => hosted(({ app }) => app.signals.send(topic, params.message, ttlMs === undefined ? {} : { ttlMs })));
    return json({ value: { sent: true, topic, kept: false } });
  }
  if (method === 'page_check') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    requireRawAccess('read');
    const runner = t.env.SHELL_RUNNER;
    if (!runner) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    meterCall();
    const ref = params.ref === undefined ? undefined : string(params.ref, 256);
    const source = await t.serializeMcp(() => hosted(({ app }) => readPageSource(hostedSource(app), ref)));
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
    const author = { name: conn.handle || 'Tendriller MCP', email: `${conn.handle || 'mcp'}@tendriller.local` };
    const value = await t.serializeMcp(() => hosted(async ({ app }) => {
      const { refs } = await runSource(t, app, 'source_refs', {}, author, ent.quotas.mcpSandboxTimeoutMs) as { readonly refs: readonly unknown[] };
      if (refs.length > 0) throw new HttpError(409, 'page_has_source', 'This page has a source already, and a template would replace it. Make another page to start from the template.');
      return runSource(t, app, 'source_commit', { patch, ref: 'refs/heads/main', message: `Start from the ${name} template`, operationId: crypto.randomUUID() }, author, ent.quotas.mcpSandboxTimeoutMs);
    }));
    return json({ value: { template: name, files: Object.keys(patch), ...value as object } });
  }
  if (method === 'page_publish' || method === 'page_rollback') {
    await checkGrant('applications:write');
    await requireWritesOpen(t.env);
    if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    requireRawAccess('write');
    await requirePublishingAllowed(t.env, principal.grant);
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
    const { source, base } = await t.serializeMcp(() => hosted(async ({ app }) => {
      requirePublishing(app, branch);
      // What people get by the page's own address is what its source branch holds, where that asks for a review too
      if (ref !== undefined && servedBranches(app).has(branch)) {
        throw new HttpError(400, 'publish_ref_invalid', `${branch} is what visitors get, so it is published from its source branch${branch === 'main' ? ', the default one' : ''}: commit or merge there first. To try another commit, publish it on another branch, such as preview.`);
      }
      return { source: await readPageSource(hostedSource(app), ref ?? (branch === 'main' ? undefined : branch)), base: releaseBase(app) };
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
    meterCall();
    return t.serializeMcp(() => hosted(async ({ app }) => {
      const topic = await findOsTopic(app as unknown as Parameters<typeof findOsTopic>[0]);
      if (topic === null) throw new HttpError(409, 'no_shell', NO_SHELL_ON_PAGE);
      return json({ value: await runPageShell(app, {
        topic, keep, timeoutMs: SHELL_TIMEOUT_MS, cmd: string(params.cmd, MAX_LINE * 2),
        ...(params.cwd === undefined ? {} : { cwd: string(params.cwd, 4096) }),
        ...(typeof params.stdin === 'string' ? { stdin: params.stdin } : {}),
      }) });
    }, true));
  }
  if (PROGRAM_TOOLS.has(method)) {
    await checkGrant('applications:read');
    requireRawAccess('read');
    throw programToolError(method);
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
    return t.serializeMcp(() => hosted(async ({ app }) => json({ value: await runSource(t, app, method, args,
      { name: conn.handle || 'Tendriller MCP', email: `${handle}@tendriller.local` }, ent.quotas.mcpSandboxTimeoutMs) })));
  }

  return t.serializeMcp(async () => {
    if (method === 'read_application_events') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      requireRawAccess('read');
      meterCall();
      return hosted(async ({ app }) => json({ value: await readEvents(app, params) }));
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

    if (isSandboxMcpTool(method)) {
      const access = sandboxMcpToolAccess(method, params);
      const isRead = access === 'read';
      await checkGrant(isRead ? 'applications:read' : 'applications:write');
      if (!isRead) await requireWritesOpen(t.env);
      if (!(isRead ? caps.read : caps.write)) throw new HttpError(403, isRead ? 'read_not_permitted' : 'write_not_permitted');
      requireRawAccess(access);
      meterCall();
      if (method === 'page_tool_run') string(params.topic, 128);
      return hosted(async ({ app }) => {
        const out = await runSandbox(t, app, method, params, conn.public_key ?? null);
        const behind = readsBehind(app);
        return json({ value: { applicationId, ...out, ...(behind === null ? {} : { behind }) } });
      });
    }

    if (method === 'query_sql' || method === 'list_conflicts') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      requireRawAccess('read');
      meterCall();
      return hosted(async ({ app }) => json({ value: await runSql(app, method, params) }));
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
      return hosted(async ({ bound }) => json({ value: await runQuery(bound, definition, queryName, computer, params) }));
    }

    if (method === 'page_export') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const readable = Object.entries(definition?.queries ?? {}).filter(([name]) => !caps.queries || caps.queries.includes(name));
      return hosted(async ({ bound }) => json({ value: bound ? await exportQueries(bound as never, { queries: Object.fromEntries(readable) }) : { queries: {}, skipped: {} } }));
    }
    if (method === 'page_simulate') {
      await checkGrant('applications:read');
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      meterCall();
      const commandName = string(params.command, 128), route = Object.hasOwn(definition?.commands ?? {}, commandName) ? definition!.commands[commandName]! : null;
      if (caps.commands && !caps.commands.includes(commandName)) throw new HttpError(403, 'operation_not_approved');
      if (!route) throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
      if (params.states === true) requireRawAccess('read');
      return hosted(async ({ app }) => {
        try {
          const { outcomes, states } = await app.simulate({ updates: [applicationCommand(route, params.input ?? null)], ...(params.states === true ? { states: [route.topic] } : {}) });
          return json({ value: { command: commandName, accepted: outcomes.length > 0 && outcomes.every(item => item.outcome === 'accepted'), outcomes, ...(params.states === true ? { states } : {}) } });
        } catch (error) { throw mapApplicationError(error, 'command', commandName); }
      });
    }

    if (method === 'call_application_command' || computer?.kind === 'command') {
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
        : string(params.command, 128);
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
            const files = writtenFiles(outcomes as unknown as Parameters<typeof writtenFiles>[0]);
            const missing = files && missingFileApproval(definition, caps, route);
            return json({ value: { preview: true, route: commandName, outcomes, ...(files ? { files } : {}),
              ...(missing ? { refused: 'files_not_approved', message: missing } : {}),
              accepted: !missing && outcomes.length > 0 && outcomes.every(item => item.outcome === 'accepted') } });
          } catch (error) { throw mapApplicationError(error, 'command', commandName); }
        });
      }
      const operationId = string(params.operationId, 512);
      return hosted(async ({ app, bound, store }) => {
        if (!bound || !Object.hasOwn(definition?.commands ?? {}, commandName)) throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
        const input: unknown = params.input ?? null;
        const fingerprint = await computeRequestFingerprint(method, commandName, input);
        const requests = await readRequests(store);
        const existing = requests[operationId];
        if (existing && existing.fingerprint !== fingerprint) {
          throw new HttpError(409, 'operation_id_conflict', 'operationId was already used for a different request.');
        }
        // A retried operationId is the same write on the log (its id is derived from it)
        let op: LogOperation | null = existing ? await app.operations.get(operationId) : null;
        if (!op) {
          const route = definition!.commands[commandName]!;
          try {
            const update = applicationCommand(route, input);
            const missing = missingFileApproval(definition, caps, route);
            if (missing) {
              // It lands only where its program does what it did here
              const view = await app.readView();
              const expects = view.topics.filter(topic => topic === route.topic || topic === 'vfs').map(topic => ({ topic, entry: view.topicLastOpId(topic) ?? null }));
              view.release();
              const trial = await app.simulate({ operationId, updates: [update] });
              const files = writtenFiles((trial as { outcomes?: Parameters<typeof writtenFiles>[0] }).outcomes);
              if (files) throw new HttpError(403, 'files_not_approved', `Nothing was run: the program would change ${files.join(', ') || 'files'}. ${missing}`);
              op = await app.submit({ operationId, updates: [update], expects });
            } else op = await bound.command(commandName, input as never, { operationId });
          } catch (error) { throw mapApplicationError(error, 'command', commandName); }
          requests[operationId] = { fingerprint, operationId };
          await store.put(REQUESTS_KEY, new TextEncoder().encode(JSON.stringify(requests)));
        }
        // A timeout is a pending observation, never an accepted outcome
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        const inspected = await op.inspect();
        notifyPageLogWrite(t);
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
  const mcpCaps: McpCapabilities = { read: caps.read, write: caps.write, queries: null, commands: null };
  const method = body.method;
  const rawParams = isPlainObject(body.params) ? body.params : {};

  const definition = pageDefinition(t) as unknown as ApplicationDefinition | null;
  const applicationId = selectedApplication(t)?.id ?? t.tid;
  const watchdogMs = typeof body.watchdogMs === 'number' && body.watchdogMs > 0 ? body.watchdogMs : 2_000;

  const runLog = <T>(work: (ctx: { app: LogApplicationSession; bound: Bound | null; store: BytesStore }) => Promise<T>) =>
    withCloudAgentLogSession(t, {
      agentId: body.agentId!,
      signingSeedHex: body.signingSeedHex!,
      wrapSeedHex: body.wrapSeedHex!,
      publicKey: body.publicKey!,
      ephemeralGuest: body.ephemeralGuest === true,
    }, async (app, store) => {
      const bound = definition ? bindApplicationSession(app, definition) as unknown as Bound : null;
      try { return await work({ app, bound, store }); } catch (error) { throw hostedCallError(app, error); }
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
    let topics: Record<string, unknown> = {};
    let discoveredTools: Array<Record<string, unknown>> = [];
    const sqlSchemas: Record<string, unknown> = {};
    let membership: { memberCount: number; role: string | null; canRead: boolean } | null = null;
    if (pageLogId(t) !== null) {
      const inspected = await t.serializeMcp(() => runLog(async ({ app }) => {
        const bound = boundTopics(app);
        for (const topic of Object.keys(bound)) {
          const schema = await sqlSchema(app, topic);
          if (schema) {
            sqlSchemas[topic] = {
              schemaVersion: schema.schemaVersion ?? 0,
              allowUserDdl: schema.allowUserDdl !== false,
              tables: schema.tables ?? [],
              policies: schema.policies ?? {},
            };
          }
        }
        const tools = await discoverLogTools(app).catch(() => []);
        const members = app.members();
        return {
          topics: bound,
          tools,
          membership: {
            memberCount: members.length,
            role: members.find(m => m.principalHex === app.id)?.role ?? null,
            canRead: app.can('read'),
          },
        };
      })).catch(() => null);
      if (inspected) {
        topics = inspected.topics;
        discoveredTools = inspected.tools;
        membership = inspected.membership;
      }
    }
    const describe = (entries: Record<string, { description?: string; input?: unknown }> | undefined) =>
      Object.keys(entries ?? {}).sort().map(name => ({ name, description: entries![name]!.description ?? '', input: entries![name]!.input ?? {} }));
    return json({
      value: {
        pageId: t.tid,
        name: t.db.get<string>('name', '') || t.tid,
        applicationId,
        topics,
        tools: discoveredTools,
        sqlSchemas,
        ...(membership ? { membership } : {}),
        queries: describe(definition?.queries as never),
        commands: caps.write ? describe(definition?.commands as never) : [],
        capabilities: caps,
      },
    });
  }

  if (method === 'announce_presence') {
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    const parsed = parsePresenceArgs(rawParams, body.handle);
    await t.serializeMcp(() => runLog(async ({ app }) => {
      await publishAgentPresence(app, parsed);
    }));
    return json({ value: { announced: true, ...parsed } });
  }

  if (method === 'agent_message') {
    await requireWritesOpen(t.env);
    if (!caps.write) throw new HttpError(403, 'write_not_permitted', 'This cloud agent does not have write permission on this tendril.');
    const channel = rawParams.channel === 'agents' ? 'agents' : 'chat';
    const operationId = typeof rawParams.operationId === 'string' && rawParams.operationId.trim()
      ? string(rawParams.operationId, 512)
      : crypto.randomUUID();
    const posted = await t.serializeMcp(() => runLog(async ({ app, bound }) => {
      if (!bound || !Object.hasOwn(definition?.commands ?? {}, 'agentMessage')) {
        throw new HttpError(404, 'command_not_found', 'This page does not define an agentMessage chat command.');
      }
      const input = {
        channel,
        to: recipientKeys(t, rawParams.to),
        text: string(rawParams.text, 8000),
        ...(rawParams.data !== undefined ? { data: rawParams.data } : {}),
        ...(isPlainObject(rawParams.inReplyTo) ? { inReplyTo: rawParams.inReplyTo } : {}),
        hopCount: typeof rawParams.hopCount === 'number' ? rawParams.hopCount : 0,
        expectReply: rawParams.expectReply === true,
        ...(rawParams.replyToUser === true ? { replyToUser: true } : {}),
      };
      let op: LogOperation;
      try { op = await bound.command('agentMessage', input as never, { operationId }); }
      catch (err) { throw mapApplicationError(err, 'command', 'agentMessage'); }
      const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
      const inspected = await op.inspect();
      return { operationId, opId: op.id, handle: body.handle, stored: inspected.stored, materialized };
    }));
    notifyPageLogWrite(t);
    return json({ value: posted });
  }

  if (PROGRAM_TOOLS.has(method)) throw programToolError(method);
  const source = sourceTool(method);
  if (source) {
    if (!caps.source) throw new HttpError(403, 'source_not_permitted', 'This cloud agent does not have source repository permission on this tendril.');
    const write = source.scope === 'write';
    if (write) {
      await requireWritesOpen(t.env);
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    } else if (!caps.read) {
      throw new HttpError(403, 'read_not_permitted');
    }
    if ((method === 'source_default_branch' || method === 'source_branch_policy' || method === 'source_route') && !caps.publish) {
      throw new HttpError(403, 'publish_not_permitted', 'Changing published branch routing requires publish permission.');
    }
    return t.serializeMcp(() => runLog(async ({ app }) => json({ value: await runSource(t, app, method, rawParams,
      { name: body.handle!, email: `${body.handle}@tendriller.cloud` }, watchdogMs) })));
  }

  return t.serializeMcp(async () => {
    if (isSandboxMcpTool(method)) {
      const isDesktop = method.startsWith('desktop_');
      if (isDesktop && !caps.desktop) throw new HttpError(403, 'desktop_not_permitted', 'Desktop tools are not enabled for this agent on this tendril.');
      if (!isDesktop && !caps.os) throw new HttpError(403, 'os_not_permitted', 'Chronolog OS tools are not enabled for this agent on this tendril.');
      const access = sandboxMcpToolAccess(method, rawParams);
      const isRead = access === 'read';
      if (!isRead) {
        await requireWritesOpen(t.env);
        if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      } else if (!caps.read) {
        throw new HttpError(403, 'read_not_permitted');
      }
      return runLog(async ({ app }) => {
        const out = await runSandbox(t, app, method, rawParams, body.publicKey!);
        if (!isRead) notifyPageLogWrite(t);
        return json({ value: { pageId: t.tid, ...out } });
      });
    }

    if (method === 'query_sql' || method === 'list_conflicts') {
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      return runLog(async ({ app }) => json({ value: await runSql(app, method, rawParams) }));
    }

    if (method === 'read_application_events') {
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      return runLog(async ({ app }) => json({ value: await readEvents(app, rawParams) }));
    }

    if (method === 'inspect_application_operation') {
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      const operationId = string(rawParams.operationId, 512);
      return runLog(async ({ app }) => {
        const op = await app.operations.get(operationId);
        return json({ value: { operationId, operation: op ? await op.inspect() : null } });
      });
    }

    const computer = hostedComputerTools.find(tool => tool.name === method);
    if (method === 'query_application' || method === 'agent_feed' || computer?.kind === 'query') {
      if (!caps.read) throw new HttpError(403, 'read_not_permitted');
      const queryName = computer ? computerRoute(computer, definition, mcpCaps, rawParams)
        : method === 'agent_feed' ? 'agentFeed' : string(rawParams.query, 128);
      if (!queryName) throw new HttpError(404, 'query_not_found');
      return runLog(async ({ bound }) => json({ value: await runQuery(bound, definition, queryName, computer, rawParams) }));
    }

    if (method === 'call_application_command' || computer?.kind === 'command') {
      await requireWritesOpen(t.env);
      if (!caps.write) throw new HttpError(403, 'write_not_permitted');
      const commandName = computer ? computerRoute(computer, definition, mcpCaps, rawParams) : string(rawParams.command, 128);
      if (!commandName) throw new HttpError(404, 'command_not_found');
      const operationId = typeof rawParams.operationId === 'string' && rawParams.operationId.trim()
        ? string(rawParams.operationId, 512)
        : crypto.randomUUID();
      return runLog(async ({ bound }) => {
        if (!bound || !Object.hasOwn(definition?.commands ?? {}, commandName)) {
          throw new HttpError(404, 'command_not_found', `Unknown command "${commandName}".`);
        }
        let op: LogOperation;
        try { op = await bound.command(commandName, (rawParams.input ?? null) as never, { operationId }); }
        catch (err) { throw mapApplicationError(err, 'command', commandName); }
        const materialized = await settleWithin(op, MATERIALIZE_WAIT_MS);
        const inspected = await op.inspect();
        notifyPageLogWrite(t);
        return json({
          value: {
            operationId,
            opId: op.id,
            handle: body.handle,
            stored: inspected.stored,
            materialized,
            pending: inspected.pending,
            finalized: inspected.finalized,
          },
        });
      });
    }

    throw new HttpError(404, 'method_not_found', `Unknown cloud agent tool "${method}".`);
  });
}
