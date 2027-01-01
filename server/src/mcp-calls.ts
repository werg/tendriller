/**
 * The calls of a hosted MCP connection on a page's log, said once for the two places that run them:
 * the outer Worker, which reads the log from R2 (mcp-stateless.ts), and the page's object, for a
 * page or a connection that is being set up (mcp-participant.ts). Each gives its own `HostedCall`.
 */
import { capable, type ApplicationDefinition } from '@chronolog/peer-session';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { MAX_LINE, NO_SHELL, type ShellInput } from '../../contract/command-line.ts';
import { putContentBatch, sourceContentOptions, type ContentBatchItem } from '../../contract/content-batch.ts';
import { computerRoutes, rawAccessAllowed } from '../../contract/page-computer.ts';
import { accessOf, declared, isRaw, runPageOperation, type PageHost } from '../../contract/page-operations.ts';
import { findOsTopic } from '../../contract/sandbox-tools.ts';
import { createSourceRepo, readSourceTreeText } from '../../contract/source.ts';
import { checkReducerModule } from '../../contract/source-tools.ts';
import { TENDRIL_COMMANDS } from '../../contract/tendril-commands.ts';
import { allPublic, readersOf } from '../../contract/topic-readers.ts';
import { activeGrant } from './accounts/oauth-data';
import type { pageAgents } from './agent-grants';
import { canConsumeMcpCall, quotaError, type AccountEntitlements } from './billing/entitlements';
import type { Env } from './env';
import { HttpError, isPlainObject } from './http';
import { hostedReducerSandbox } from './mcp-log-session';
import type { McpCapabilities, McpConnectionRow } from './mcp-participant';
import { onlyHere, readsBehind } from './mcp-programs';
import { requireScope, string, type mcpOAuth, type McpPrincipal } from './mcp-shared';
import { hostedPageEnvKit } from './page-env-kit';
import { requireWritesOpen } from './service-state';
import { checkPageSource, readPageSource } from './shell/page-check';
import { NO_SHELL_ON_PAGE, runPageShell, SHELL_METHOD, SHELL_TIMEOUT_MS } from './shell/run';
import { withHostedUpstreams } from './source-upstreams';
import { publicBase } from './urls';

// ── What lets a call in ──

/** Checks the scopes a call needs against its grant as it stands now; `asked` keeps them, to be checked again before it writes. */
export function grantCheck(env: Env, principal: McpPrincipal, oauth: Awaited<ReturnType<typeof mcpOAuth>>) {
  const asked = new Set<string>();
  const checkGrant = async (scope: string): Promise<void> => {
    requireScope(principal, scope);
    const grant = oauth && await activeGrant(env, oauth, principal.grant, principal.account);
    if (!grant?.scope.split(' ').includes(scope) || grant.client_id !== principal.client) {
      throw new HttpError(403, 'authorization_revoked');
    }
    asked.add(scope);
  };
  return { checkGrant, asked: asked as ReadonlySet<string> };
}

export function requireWrapKey(principal: Pick<McpPrincipal, 'wrapPrivateKey'>): void {
  if (!principal.wrapPrivateKey) {
    throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
  }
}

/** Refuse an operation that names its own topic, command or SQL past an owner's approved queries or commands. */
export function requireRawAccess(caps: McpCapabilities, method: string, kind: 'read' | 'write'): void {
  if (!rawAccessAllowed(caps, kind)) {
    throw new HttpError(403, 'operation_not_approved', `This connection may use only its approved ${caps.queries !== null ? 'queries' : 'commands'}; ${method} reaches past them.`);
  }
}

/** Refuse a call past the month's allowance. */
export function requireCallAllowance(env: Env, ent: AccountEntitlements): void {
  if (canConsumeMcpCall(ent).allowed) return;
  const cap = ent.quotas.mcpCallsPerMonth ?? 0;
  throw quotaError({
    env,
    status: 429,
    quota: 'mcp_calls',
    plan: ent.plan,
    used: ent.usage.mcpCalls,
    limit: cap,
    resetsAt: ent.usage.resetsAt,
    message: ent.paygEnabled && !ent.overage.withinSpendCap
      ? `Monthly pay-as-you-go spend cap reached on ${ent.plan}. Raise or disable your spend cap in billing settings, or use a local agent.`
      : `Monthly hosted MCP call allowance reached (${ent.usage.mcpCalls}/${cap} on ${ent.plan}).`,
    localAlternative: 'Run `tendril agent run` locally for unlimited zero-host-quota access, or self-host on your own machine or Cloudflare account.',
  });
}

/** Refuse `adding` bytes of sealed device state (or, without it, any more of it) on a page that holds `used`. */
export function requireRoom(env: Env, ent: AccountEntitlements, used: number, adding = 1): void {
  const limit = ent.quotas.mcpStoreBytes;
  if (limit === null || used + adding <= limit) return;
  throw quotaError({
    env,
    status: 413,
    quota: 'mcp_store',
    plan: ent.plan,
    used,
    limit,
    resetsAt: null,
    message: `Hosted MCP encrypted storage limit reached for this page (${Math.round(limit / (1024 * 1024))} MB on ${ent.plan}).`,
    localAlternative: 'Your local browser and native Chronolog storage are unaffected; run `tendril agent run` locally or upgrade for larger hosted MCP retention.',
  });
}

// ── The page as a hosted session holds it ──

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

/** Who a connection is on the page. */
export const connectionSelf = (conn: HostedCall['conn']): PageHost['self'] => ({ key: conn.public_key, label: conn.handle || conn.label || 'Tendriller MCP' });
export const connectionEmail = (conn: HostedCall['conn']): string => `${conn.handle || 'mcp'}@tendriller.local`;
/** Who may not read learns nothing of what the page holds, and who may not write is offered no command. */
export const limitsOf = (caps: McpCapabilities): NonNullable<PageHost['limits']> => ({ queries: caps.read ? caps.queries : [], commands: caps.write ? caps.commands : [] });

/** The page as the server holds it for `self`, whose commits carry `email`. */
export function pageHost({ env, ctx, app, self, email, watchdogMs, pageId, nowMs, definition, roster }: {
  readonly env: Env;
  readonly ctx: Pick<ExecutionContext, 'waitUntil'>;
  readonly app: LogApplicationSession;
  readonly self: PageHost['self'];
  readonly email: string;
  readonly watchdogMs: number;
  readonly pageId: string;
  readonly nowMs: number;
  readonly definition: ApplicationDefinition | null;
  readonly roster: () => ReturnType<typeof pageAgents>;
}): PageHost {
  return {
    app, self, definition, pageId,
    agents: () => roster().agents.map(({ id, handle, public_key: publicKey }) => ({ id, handle, publicKey })),
    source: hostedSourceSession(app) as unknown as PageHost['source'],
    envKit: async () => hostedPageEnvKit(env),
    withUpstreams: work => withHostedUpstreams(env, ctx, work),
    commits: {
      author: { name: self.label, email, timestampSec: Math.floor(nowMs / 1000), tzOffset: '+0000' },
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
const KEYS_WAIT_MS = 4_000;
/** Why an assistant that may use the page can't read it yet, or null: nobody who governs the page has let it in, or handed it the keys. */
function notLetIn(env: Env, app: LogApplicationSession): string | null {
  if (!app.can('read')) {
    return `This page has not let the assistant in yet. It does as soon as the owner opens their Home (${publicBase(env)}/home), or this page if it is not linked to Home; then try again.`;
  }
  const groups = app.session.authority?.latest().registers.groups;
  if (!app.status.awaitingKeys || !groups?.size || [...groups].some(([group, { currentEpoch }]) => app.session.getGroupKey(group, currentEpoch) !== null)) return null;
  return 'The assistant waits for the keys of this page. A device of its owner hands them over while the page is open there; then try again.';
}

/** Give a device of the owner that has the page open a moment to hand over the keys, and refuse without them. */
export async function waitForKeys(env: Env, app: LogApplicationSession): Promise<void> {
  let outside = notLetIn(env, app);
  for (const until = Date.now() + KEYS_WAIT_MS; outside && app.can('read') && Date.now() < until; outside = notLetIn(env, app)) {
    await new Promise(resolve => setTimeout(resolve, 250));
    await app.sync();
  }
  if (outside) throw new HttpError(409, 'page_not_open_yet', outside);
}

// ── The calls ──

/** One call of a connection, where it runs. */
export interface HostedCall {
  readonly env: Env;
  readonly principal: McpPrincipal;
  readonly applicationId: string;
  readonly pageId: string;
  readonly conn: Pick<McpConnectionRow, 'grant_id' | 'handle' | 'bio' | 'public_key' | 'label'>;
  readonly caps: McpCapabilities;
  readonly definition: ApplicationDefinition | null;
  readonly hasLog: boolean;
  roster(): ReturnType<typeof pageAgents>;
  checkGrant(scope: string): Promise<void>;
  /** Refuse a write that the connection's own storage has no room to remember. */
  requireStoreRoom(): void;
  /** Count the call towards the month. Once it is let in, and before its work: one that fails has run too. */
  meterCall(): void;
  /** Where a wait for the page's people goes on from now. */
  waitCursor(): Promise<string | null>;
  /** Run `work` with the connection's session on the page log. */
  session<T>(work: (page: PageHost) => Promise<T>, options?: {
    /** Whether it runs programs of the page, which the shell runner does. */
    readonly programs?: boolean;
    readonly writes?: boolean;
  }): Promise<T>;
}

/** The page's object has to take the call: here the connection is no member of the page yet. */
export class NeedsPageObject extends Error {}

const commandsFor = (tools: readonly string[]): string[] => TENDRIL_COMMANDS.filter(({ tool }) => tools.includes(tool)).map(({ name }) => name);

async function describeApplication(call: HostedCall): Promise<object> {
  const { env, principal, conn, caps, definition } = call;
  type Described = { readonly stopped: readonly { readonly details: string | null }[] };
  const seen = principal.wrapPrivateKey && call.hasLog ? await call.session(async page => {
    const registers = page.app.session.authority?.latest().registers;
    return {
      // Only some pages have a moderate right, and `can` refuses a name its page doesn't know
      mayTakeBack: registers !== undefined && capable(page.app.genesis, registers, page.app.publicKeyHex, 'moderate'),
      behind: readsBehind(page.app) ?? notLetIn(env, page.app),
      described: await runPageOperation(page, 'describe_application', {}) as Described,
    };
  }).catch((error: { code?: unknown }) => {
    if (error instanceof NeedsPageObject) throw error;
    console.error(JSON.stringify({ event: 'mcp_describe_failed', code: String(error?.code ?? 'unknown') }));
    return null;
  }) : null;
  const mayTakeBack = seen?.mayTakeBack === true, behind = seen?.behind ?? null, described = seen?.described, stated = declared(definition, caps);
  const computer = computerRoutes(definition, caps), roster = call.roster(), self = `mcp:${conn.grant_id}`;
  const rawReads = rawAccessAllowed(caps, 'read'), rawWrites = rawAccessAllowed(caps, 'write');
  return {
    applicationId: call.applicationId,
    pageId: call.pageId,
    label: conn.label,
    hostedParticipant: {
      agentId: self,
      accountId: self,
      handle: conn.handle,
      bio: conn.bio,
      publicKey: conn.public_key,
      isPrimary: roster.primary_agent_id === self,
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
    tendrilCommands: [...commandsFor(['agents_list', 'agent_message', 'agent_feed', 'inspect_application_operation',
      ...(rawReads ? ['read_application_events', 'query_sql', 'list_conflicts', 'page_fs_read', 'page_notebook_read', 'desktop_snapshot', 'page_env_read', 'page_proc_debug'] : []),
      ...(rawWrites ? ['page_fs_write', 'page_notebook_run', 'page_tool_run', 'desktop_open_app', 'desktop_draw_excalidraw', 'page_env_write', 'desktop_install_app'] : []),
      ...(mayTakeBack && rawWrites ? ['sandbox_take_back_command'] : []),
    ]), ...computer.map(({ command }) => command.slice('tendril '.length))],
  };
}

/** Run `method` for a connection, and answer what its client is told. */
export async function runHostedCall(call: HostedCall, method: string, params: Record<string, unknown>): Promise<unknown> {
  const { env, principal, caps, conn } = call;
  /** Let a reading or writing call in: by its grant, the service and what the owner lets the connection do. */
  const letIn = async (access: 'read' | 'write', raw: boolean): Promise<void> => {
    await call.checkGrant(`applications:${access}`);
    if (access === 'write') await requireWritesOpen(env);
    if (!caps[access]) throw new HttpError(403, `${access}_not_permitted`);
    if (raw) requireRawAccess(caps, method, access);
  };

  if (method === 'agents_list') {
    await call.checkGrant('applications:read');
    call.meterCall();
    return { applicationId: call.applicationId, pageId: call.pageId, self: `mcp:${conn.grant_id}`, selfHandle: conn.handle, ...call.roster() };
  }
  if (method === 'describe_application') {
    await call.checkGrant('applications:read');
    call.meterCall();
    return describeApplication(call);
  }
  requireWrapKey(principal);

  if (method === 'agent_message') {
    await letIn('write', false);
    call.requireStoreRoom();
    call.meterCall();
    const operationId = typeof params.operationId === 'string' && params.operationId.trim() ? string(params.operationId, 512) : crypto.randomUUID();
    const after = caps.read && principal.scopes.includes('applications:read') ? await call.waitCursor() : null;
    const posted = await call.session(page => runPageOperation(page, method, { ...params, operationId, expectReply: params.expectReply !== false }), { writes: true });
    return after === null ? posted : { ...posted, after };
  }

  if (method === 'page_check') {
    await letIn('read', true);
    const runner = env.SHELL_RUNNER;
    if (!runner) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    call.meterCall();
    const ref = params.ref === undefined ? undefined : string(params.ref, 256);
    return checkPageSource(runner, await call.session(({ source }) => readPageSource(createSourceRepo(source), ref)));
  }

  if (method === SHELL_METHOD) {
    const keep = params.keep === true;
    await letIn(keep ? 'write' : 'read', true);
    if (!env.SHELL_RUNNER) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    // A line is one call, however often it is run again with an answer
    if (params.answer === undefined) call.meterCall();
    return call.session(async ({ app }) => {
      const topic = await findOsTopic(app as unknown as Parameters<typeof findOsTopic>[0]);
      if (topic === null) throw new HttpError(409, 'no_shell', NO_SHELL_ON_PAGE);
      return runPageShell(app, {
        topic, keep, timeoutMs: SHELL_TIMEOUT_MS, cmd: string(params.cmd, MAX_LINE),
        ...(params.cwd === undefined ? {} : { cwd: string(params.cwd, 4096) }),
        ...(typeof params.stdin === 'string' ? { stdin: params.stdin } : {}),
        // The gateway's own, as this session gave them to it (runPageShell)
        ...(Array.isArray(params.answers) ? { answers: params.answers } : {}),
        ...(isPlainObject(params.answer) ? { answer: params.answer as unknown as ShellInput['answer'] } : {}),
      });
    }, { programs: true, writes: keep });
  }

  const { applicationId: _applicationId, ...args } = params, access = accessOf(method, args);
  if (access === null) throw new HttpError(404, 'method_not_found');
  const writes = access === 'write', raw = isRaw(method, args);
  await letIn(access, raw);
  if (writes && !raw) call.requireStoreRoom();
  call.meterCall();
  if (method === 'announce_presence' && args.label === undefined) args.label = conn.label || conn.handle || 'Agent';
  const { value, behind } = await call.session(
    async page => ({ value: await runPageOperation(page, method, args), behind: readsBehind(page.app) }), { writes });
  return { ...value, ...(behind === null ? {} : { behind }) };
}
