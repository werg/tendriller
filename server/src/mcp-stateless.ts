/**
 * Stateless outer-Worker hosted MCP execution (`server/src/mcp-stateless.ts`).
 *
 * Moves heavy hosted MCP work — QuickJS folds, SQLite-CAS queries, source/git reads,
 * `describe_application`, `query_application`, `query_sql`, `read_application_events`,
 * `agent_feed`, `page_check`, `SHELL_METHOD`, and existing-log writes — out of the per-page
 * `TENDRIL` Durable Object into a stateless Worker isolate reading directly from R2 (`env.FILES`)
 * via `openStatelessLogHost`.
 *
 * The `TENDRIL` Durable Object handles only two tiny `<2ms` SQLite RPCs per request:
 *   1. `POST /mcp/stateless-context`: verify page/grant/paranoid status and read encrypted `mcp_store` rows.
 *   2. `POST /mcp/stateless-commit`: optimistically verify grant was not revoked mid-flight,
 *      enforce `mcp_store` quota, write changed encrypted `mcp_store` rows, and wake wait listeners.
 *
 * Operations that require DO-local state (first-time log genesis creation, first-time member
 * join with central-access key sealing, `wait_for_messages`, `events/subscribe`, `page_publish`,
 * `page_errors`) transparently return `{ handled: false }` so `pageMcpRequest` falls back to
 * `POST /mcp` on the DO with zero behavior drift.
 */
import {
  LogApplicationSession,
  MemoryBytesStore,
  capable,
  createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { accessOf, declared, isRaw, runPageOperation, type PageHost } from '../../contract/page-operations.ts';
import { computerRoutes, rawAccessAllowed } from '../../contract/page-computer.ts';
import { MAX_LINE, NO_SHELL, type ShellInput } from '../../contract/command-line.ts';
import { findOsTopic } from '../../contract/sandbox-tools.ts';
import { createSourceRepo } from '../../contract/source.ts';
import { checkReducerModule } from '../../contract/source-tools.ts';
import { withStops } from '../../contract/page-stops.ts';
import { activeGrant } from './accounts/oauth-data';
import { base64url } from './accounts/oauth-support';
import { canConsumeMcpCall, getAccountEntitlements, quotaError, recordAccountUsage } from './billing/entitlements';
import { PLANS } from './billing/plans';
import type { CacheContext } from './immutable-cache';
import type { Env } from './env';
import { HttpError, isPlainObject } from './http';
import { anchorDutyAfterWrite } from './log-anchors';
import { cachedGenesis } from './log-authority';
import { invalidateLogBoot } from './log-edge';
import { notaryLogBytes } from './log-r2-store';
import { logWire } from './log-service';
import { mirrorObjectAuthority, openStatelessLogHost, resolvePublicParents, serviceIdentityForPage } from './notary-log';
import { logServiceOriginRule } from './urls';
import {
  hexToBytes as parseHex,
  normalizeSigningSeedHex,
  sealHostedRequests,
  unbase64url,
  unsealHostedKeys,
  unsealHostedRequests,
} from './mcp-crypto';
import {
  MCP_PRESENCE_TTL_MS,
  NO_LOG,
  SIGNED_RESULTS,
  digestHex,
  hostedReducerHost,
  hostedReducerSandbox,
  isolateBuiltins,
  presenceAwareHost,
} from './mcp-log-session';
import {
  KEYS_WAIT_MS,
  commandsFor,
  hostedSourceSession,
  notLetIn,
  readStoredCapabilities,
  type StatelessMcpCommitPayload,
  type StatelessMcpContextResponse,
} from './mcp-participant';
import { hostedCallError, namedError, onlyHere, readsBehind } from './mcp-programs';
import { mcpOAuth, requireScope, string, type McpPrincipal } from './mcp-shared';
import { WAIT_CANCEL_METHOD, WAIT_CHECK_METHOD, WAIT_TOOL } from './mcp-wait';
import { hostedPageEnvKit } from './page-env-kit';
import { requireWritesOpen } from './service-state';
import { shellRunLane } from './shell/lane';
import { checkPageSource, readPageSource } from './shell/page-check';
import { NO_SHELL_ON_PAGE, runPageShell, SHELL_METHOD, SHELL_TIMEOUT_MS } from './shell/run';
import { withHostedUpstreams } from './source-upstreams';

/** Methods that stay on the Durable Object (live waits, subscriptions, publishing, DO-local buffers). */
const DO_ONLY_METHODS = new Set<string>([
  WAIT_TOOL,
  WAIT_CHECK_METHOD,
  WAIT_CANCEL_METHOD,
  'events/subscribe',
  'events/unsubscribe',
  'page_start',
  'page_publish',
  'page_rollback',
  'page_errors',
]);

export function isStatelessMcpMethod(method: string): boolean {
  return !DO_ONLY_METHODS.has(method);
}

function pageStub(env: Env, pageId: string): DurableObjectStub {
  return env.TENDRIL.get(env.TENDRIL.idFromName(pageId));
}

async function doJsonRpc<T>(stub: DurableObjectStub, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await stub.fetch(new Request(`https://tendril.internal${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json' },
  }));
  const parsed = await res.json<{ error?: { code?: string; message?: string; [k: string]: unknown } } & T>();
  if (!res.ok || parsed?.error) {
    const err = parsed?.error;
    const { code: _c, message: _m, ...extra } = err ?? {};
    throw new HttpError(res.status, err?.code ?? 'mcp_unavailable', err?.message, extra);
  }
  return parsed;
}

/**
 * Attempt to execute a hosted MCP method in the stateless outer Worker isolate directly over R2.
 * Returns `{ handled: true, value }` when completed statelessly, or `{ handled: false }` when
 * the request requires DO-local handling (e.g. first-time log creation or first-time member join).
 */
export async function executeStatelessMcpRequest(
  env: Env,
  ctx: CacheContext | undefined,
  pageId: string,
  req: Request,
  principal: McpPrincipal,
  applicationId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<{ readonly handled: true; readonly value: unknown } | { readonly handled: false }> {
  if (!isStatelessMcpMethod(method)) return { handled: false };
  if (principal.expires <= Date.now()) throw new HttpError(404, 'application_not_connected');

  const needStore = method !== 'agents_list' && Boolean(principal.wrapPrivateKey);
  const wantAfter = method === 'agent_message' && principal.scopes.includes('applications:read');
  const stub = pageStub(env, pageId);
  const pageCtx = await doJsonRpc<StatelessMcpContextResponse>(stub, '/mcp/stateless-context', {
    account: principal.account,
    grant: principal.grant,
    applicationId,
    needStore,
    wantAfter,
  }, req.signal);
  if (pageCtx.fallbackToDo) return { handled: false };

  const { conn, definition, roster, logId } = pageCtx;
  const caps = readStoredCapabilities(conn);
  const clockNow = (): number => (env as Env & { mcpClock?: () => number }).mcpClock?.() ?? Date.now();
  const authorizedAt = (env as Env & { mcpClock?: () => number }).mcpClock ? clockNow() : pageCtx.now;
  const oauth = await mcpOAuth(env);
  const asked = new Set<string>();
  const checkGrant = async (scope: string) => {
    requireScope(principal, scope);
    const grant = oauth && await activeGrant(env, oauth, principal.grant, principal.account);
    if (!grant?.scope.split(' ').includes(scope) || grant.client_id !== principal.client) {
      throw new HttpError(403, 'authorization_revoked');
    }
    asked.add(scope);
  };
  const requireRawAccess = (kind: 'read' | 'write') => {
    if (!rawAccessAllowed(caps, kind)) {
      throw new HttpError(403, 'operation_not_approved', `This connection may use only its approved ${caps.queries !== null ? 'queries' : 'commands'}; ${method} reaches past them.`);
    }
  };

  // Entitlement & quota check (identical to mcp-participant.ts)
  const ent = await getAccountEntitlements(env, principal.account, authorizedAt);
  const mcpComplimentary = Boolean(ent.premiumGrant);
  if (!canConsumeMcpCall(ent).allowed) {
    const cap = ent.quotas.mcpCallsPerMonth ?? 0;
    const isPaygCapped = ent.paygEnabled && !ent.overage.withinSpendCap;
    throw quotaError({
      env,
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
  const waitUntil = (promise: Promise<unknown>) => {
    if (ctx) ctx.waitUntil(promise.catch(() => {}));
    else void promise.catch(() => {});
  };
  const meterCall = () => {
    waitUntil(recordAccountUsage(env, principal.account, { mcpCalls: 1 }, clockNow(), { mcpComplimentary }));
  };
  const requireStoreRoom = () => {
    if (ent.quotas.mcpStoreBytes === null || pageCtx.storeBytes < ent.quotas.mcpStoreBytes) return;
    throw quotaError({
      env,
      status: 413,
      quota: 'mcp_store',
      plan: ent.plan,
      used: pageCtx.storeBytes,
      limit: ent.quotas.mcpStoreBytes,
      resetsAt: null,
      message: `Hosted MCP encrypted storage limit reached for this page (${Math.round(ent.quotas.mcpStoreBytes / (1024 * 1024))} MB on ${ent.plan}).`,
      localAlternative: 'Your local browser and native Chronolog storage are unaffected; run `tendril agent run` locally or upgrade for larger hosted MCP retention.',
    });
  };

  // Fast path: `agents_list` needs no log session at all
  if (method === 'agents_list') {
    await checkGrant('applications:read');
    meterCall();
    return { handled: true, value: { applicationId, pageId, self: `mcp:${conn.grant_id}`, selfHandle: conn.handle, ...roster } };
  }

  // First-time source_commit on a brand-new page without a log creates genesis on the DO
  if (logId === null && method === 'source_commit') return { handled: false };

  const admit = async () => {
    for (const scope of asked) await checkGrant(scope);
    if (asked.has('applications:write') && method !== 'page_signal') {
      await requireWritesOpen(env);
    }
    await doJsonRpc(stub, '/mcp/stateless-commit', {
      grantId: conn.grant_id,
      expectedPublicKey: conn.public_key,
      expectedCapabilities: conn.capabilities,
      expectedUpdatedAt: conn.updated_at,
      writes: [],
      removals: [],
      wroteLog: false,
      checkOnly: true,
    } satisfies StatelessMcpCommitPayload);
  };

  const commitState = async (writes: StatelessMcpCommitPayload['writes'], removals: string[], wroteLog: boolean) => {
    if (writes.length === 0 && removals.length === 0 && !wroteLog) return;
    await doJsonRpc(stub, '/mcp/stateless-commit', {
      grantId: conn.grant_id,
      expectedPublicKey: conn.public_key,
      expectedCapabilities: conn.capabilities,
      expectedUpdatedAt: conn.updated_at,
      expectedStoreRev: pageCtx.storeRev,
      writes,
      removals,
      wroteLog,
    } satisfies StatelessMcpCommitPayload);
  };

  /** Open a stateless `LogApplicationSession` directly against R2 (`openStatelessLogHost`). */
  const runStateless = async <T>(
    work: (page: PageHost) => Promise<T>,
    { programs = false, wroteLog = false }: { programs?: boolean; wroteLog?: boolean } = {},
  ): Promise<{ readonly fallback: true } | { readonly fallback: false; readonly result: T }> => {
    if (logId === null) throw new HttpError(409, 'application_uninitialized', NO_LOG);
    if (!principal.wrapPrivateKey) {
      throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
    }
    const aad = `${pageId}:${applicationId}:${conn.grant_id}`;
    const material = await unsealHostedKeys(principal.wrapPrivateKey, principal.wrapPublicKey, unbase64url(conn.wrappedKeysBase64), aad);
    if (material.signingPublicKey !== conn.public_key) {
      throw new HttpError(403, 'mcp_signer_mismatch', 'Unwrapped signing key does not match this hosted MCP connection.');
    }
    const signingSeed = parseHex(normalizeSigningSeedHex(material.signingSeedHex));
    const identity = createLogIdentity({ signingSeed, wrapSeed: principal.wrapPrivateKey.slice() });
    signingSeed.fill(0);

    const context = (key: string) => `${pageId}:${logId}:${conn.grant_id}:${conn.public_key}:device:${key}`;
    const store = new MemoryBytesStore();
    const saved = new Map<string, string>();
    const unsealed = await Promise.all((pageCtx.storeRows ?? []).map(async row => {
      const plain = await unsealHostedRequests(material.signingSeedHex, context(row.k), unbase64url(row.vBase64));
      if (plain === null) return null;
      return { key: row.k, plain, digest: await digestHex(plain) };
    }));
    for (const item of unsealed) {
      if (item === null) continue;
      await store.put(item.key, item.plain);
      saved.set(item.key, item.digest);
    }

    const publicParents = pageCtx.parentId ? await resolvePublicParents(env, pageId, pageCtx.parentId).catch(() => []) : [];
    const maxLogBytes = wroteLog
      ? (ent.unlimitedHost ? null : (ent.quotas.pageStorageBytes ?? PLANS.free.quotas.pageStorageBytes))
      : undefined;
    const serviceKey = serviceIdentityForPage(env, pageId).publicKeyHex;
    const host = openStatelessLogHost(env, pageId, {
      origins: logServiceOriginRule(env, ['https://tendril.internal']),
      now: () => Date.now(),
      pageRpc: true,
      ...(maxLogBytes !== undefined ? { maxLogBytes } : {}),
      ...(publicParents.length > 0 ? { publicParents } : {}),
      onAnchorDue: genesis => anchorDutyAfterWrite(env, pageId, genesis, serviceKey, waitUntil),
      onAuthority: async (changedLogId, change) => {
        if (changedLogId !== logId || !env.ACCOUNTS) return;
        try { await mirrorObjectAuthority(env, pageId, await cachedGenesis(host.service, changedLogId), change); }
        catch (err) { console.error('stateless mcp authority mirror failed', pageId, err); }
        const bindingsChanged = logWire.encode(change.before.bindings) !== logWire.encode(change.after.bindings);
        waitUntil(stub.fetch(new Request('https://tendril.internal/log/sync-authority', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            previousRequests: [...change.before.recoveryRequests.keys()],
            ...(bindingsChanged ? { bindingsChanged: true } : {}),
          }),
        })));
      },
    });
    // Forward live signals (e.g. `page_signal`, `announce_presence`) to the DO's connected browser tabs
    const pendingSignals: Promise<unknown>[] = [];
    host.service.signalListener = (sigLogId, signal) => {
      pendingSignals.push(stub.fetch(new Request('https://tendril.internal/log/push-signal', {
        method: 'POST',
        body: logWire.encode({ logId: sigLogId, signal }),
      })).catch(() => {}));
    };

    let closing = false;
    let refused: unknown;
    const admitted = async (): Promise<void> => {
      try { await admit(); }
      catch (error) { refused = error; throw error; }
    };
    const watchdogMs = ent.quotas.mcpSandboxTimeoutMs;
    const lane = programs && env.SHELL_RUNNER ? shellRunLane(env.SHELL_RUNNER) : null;
    const app = await LogApplicationSession.open({
      genesis: await cachedGenesis(host.service, logId),
      identity,
      host: presenceAwareHost(host.service, () => closing, null, admitted),
      store,
      builtins: isolateBuiltins(),
      ...hostedReducerHost(watchdogMs),
      derive: { policy: SIGNED_RESULTS, ...(lane ? { runLane: lane } : {}) },
      presence: { ttlMs: MCP_PRESENCE_TTL_MS },
      prefetch: false,
      syncIntervalMs: 0,
      now: () => Date.now(),
      writeTarget: 'family',
    }).catch(error => { lane?.close(); throw error; });

    try {
      await app.sync();
      // First-time join (including central-access key sealing and D1 grant access_at) runs once on the DO
      if (!app.isMember()) return { fallback: true };
      await app.caughtUp();
      await admitted();

      let outside = method === 'describe_application' ? null : notLetIn(env, app);
      for (const until = Date.now() + KEYS_WAIT_MS; outside && app.can('read') && Date.now() < until; outside = notLetIn(env, app)) {
        await new Promise(resolve => setTimeout(resolve, 250));
        await app.sync();
      }
      if (outside) throw new HttpError(409, 'page_not_open_yet', outside);

      const label = conn.handle || conn.label || 'Tendriller MCP';
      const self = { key: conn.public_key, label };
      const email = `${conn.handle || 'mcp'}@tendriller.local`;
      const page: PageHost = {
        app: withStops(app),
        self,
        definition,
        pageId,
        agents: () => roster.agents.map(({ id, handle, public_key: publicKey }) => ({ id, handle, publicKey })),
        source: hostedSourceSession(app) as unknown as PageHost['source'],
        envKit: async () => hostedPageEnvKit(env),
        withUpstreams: fn => withHostedUpstreams(env, ctx ?? { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext, fn),
        commits: {
          author: { name: label, email, timestampSec: Math.floor(Date.now() / 1000), tzOffset: '+0000' },
          dryRunReducer: async (path, code) => {
            const sandbox = hostedReducerSandbox(watchdogMs);
            try {
              const dry = await checkReducerModule({ specifier: `@app/${path}`, source: code, sandbox });
              if (!dry.ok) throw Object.assign(new Error(`Reducer dry-run failed for ${path}: ${dry.error}`), { code: 'reducer_dry_run_failed' });
            } finally { sandbox.dispose(); }
          },
        },
        limits: { queries: caps.read ? caps.queries : [], commands: caps.write ? caps.commands : [] },
        requests: store,
      };

      let result: T;
      try { result = await work(page); }
      catch (error) { throw hostedCallError(app, error); }
      if (refused !== undefined) throw refused;
      await app.sync();
      if (refused !== undefined) throw refused;
      if (pendingSignals.length > 0) await Promise.all(pendingSignals);

      // Compute diff of encrypted device store entries in the stateless Worker, then commit via tiny DO RPC
      const seen = new Set<string>();
      const mutated: { key: string; value: Uint8Array }[] = [];
      const removals: string[] = [];
      for await (const entry of store.iteratePrefix('')) {
        seen.add(entry.key);
        mutated.push(entry);
      }
      for (const key of saved.keys()) if (!seen.has(key)) removals.push(key);
      const sealedEntries = await Promise.all(mutated.map(async ({ key, value }) => {
        const digest = await digestHex(value);
        if (saved.get(key) === digest) return null;
        const sealed = await sealHostedRequests(material.signingSeedHex, context(key), value);
        return { key, vBase64: base64url(sealed) };
      }));
      const writes = sealedEntries.filter((e): e is { key: string; vBase64: string } => e !== null);
      await commitState(writes, removals, wroteLog);
      if (wroteLog) {
        if (pageCtx.openReaders) waitUntil(invalidateLogBoot(env.PUBLIC_BASE, pageId, logId));
        if (env.ACCOUNTS) {
          waitUntil((async () => {
            const actual = await notaryLogBytes(env, pageId);
            const bucket = Math.floor(actual / (1024 * 1024)) * (1024 * 1024);
            await env.ACCOUNTS.prepare('UPDATE tendrils SET log_bytes = ? WHERE id = ? AND log_bytes != ?')
              .bind(bucket, pageId, bucket).run();
          })());
        }
      }
      return { fallback: false, result };
    } catch (error) {
      throw namedError(refused ?? error);
    } finally {
      closing = true;
      await app.close().catch(() => {});
      lane?.close();
      identity.signingSeed.fill(0);
      identity.wrapSecretKey.fill(0);
    }
  };

  // --- Method dispatch (100% parity with mcp-participant.ts) ---

  if (method === 'describe_application') {
    await checkGrant('applications:read');
    type Described = { readonly stopped: readonly { readonly details: string | null }[] };
    let seen: { mayTakeBack: boolean; behind: string | null; described: Described } | null = null;
    if (principal.wrapPrivateKey && logId !== null) {
      const ran = await runStateless(async page => {
        const registers = page.app.session.authority?.latest().registers;
        return {
          mayTakeBack: registers !== undefined && capable(page.app.genesis, registers, page.app.publicKeyHex, 'moderate'),
          behind: readsBehind(page.app) ?? notLetIn(env, page.app),
          described: await runPageOperation(page, method, {}) as Described,
        };
      }).catch((error: { code?: unknown }) => {
        console.error(JSON.stringify({ event: 'mcp_stateless_describe_failed', code: String(error?.code ?? 'unknown') }));
        return { fallback: false as const, result: null };
      });
      if (ran.fallback) return { handled: false };
      seen = ran.result;
    }
    meterCall();
    const mayTakeBack = seen?.mayTakeBack === true, behind = seen?.behind ?? null, described = seen?.described, stated = declared(definition, caps);
    const computer = computerRoutes(definition, caps);
    return {
      handled: true,
      value: {
        applicationId,
        pageId,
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
        tendrilCommands: [...commandsFor(['agents_list', 'agent_message', 'agent_feed',
          ...(rawAccessAllowed(caps, 'read') ? ['read_application_events', 'query_sql', 'list_conflicts'] : []),
          'inspect_application_operation',
          ...(rawAccessAllowed(caps, 'read') ? ['page_fs_read', 'page_notebook_read', 'desktop_snapshot', 'page_env_read', 'page_proc_debug'] : []),
          ...(rawAccessAllowed(caps, 'write') ? ['page_fs_write', 'page_notebook_run', 'page_tool_run', 'desktop_open_app', 'desktop_draw_excalidraw', 'page_env_write', 'desktop_install_app'] : []),
          ...(mayTakeBack && rawAccessAllowed(caps, 'write') ? ['sandbox_take_back_command'] : []),
        ]), ...computer.map(({ command }) => command.slice('tendril '.length))],
      },
    };
  }

  if (!principal.wrapPrivateKey) {
    throw new HttpError(401, 'wrap_key_required', 'Re-authorize this OAuth client so its Bearer token carries the key-unwrapping secret.');
  }

  if (method === 'agent_message') {
    await checkGrant('applications:write');
    await requireWritesOpen(env);
    if (!caps.write) throw new HttpError(403, 'write_not_permitted');
    requireStoreRoom();
    const expectReply = params.expectReply !== false;
    const operationId = typeof params.operationId === 'string' && params.operationId.trim() ? string(params.operationId, 512) : crypto.randomUUID();
    const ran = await runStateless(
      page => runPageOperation(page, method, { ...params, operationId, expectReply }),
      { wroteLog: true },
    );
    if (ran.fallback) return { handled: false };
    meterCall();
    const after = caps.read && principal.scopes.includes('applications:read') ? (pageCtx.waitCursorAfter ?? null) : null;
    return { handled: true, value: after === null ? ran.result : { ...(ran.result as Record<string, unknown>), after } };
  }

  if (method === 'page_check') {
    await checkGrant('applications:read');
    if (!caps.read) throw new HttpError(403, 'read_not_permitted');
    requireRawAccess('read');
    const runner = env.SHELL_RUNNER;
    if (!runner) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    const ref = params.ref === undefined ? undefined : string(params.ref, 256);
    const ran = await runStateless(({ source }) => readPageSource(createSourceRepo(source), ref));
    if (ran.fallback) return { handled: false };
    meterCall();
    return { handled: true, value: await checkPageSource(runner, ran.result) };
  }

  if (method === SHELL_METHOD) {
    const keep = params.keep === true;
    await checkGrant(keep ? 'applications:write' : 'applications:read');
    if (keep) await requireWritesOpen(env);
    if (!(keep ? caps.write : caps.read)) throw new HttpError(403, keep ? 'write_not_permitted' : 'read_not_permitted');
    requireRawAccess(keep ? 'write' : 'read');
    if (!env.SHELL_RUNNER) throw new HttpError(409, 'needs_own_device', NO_SHELL);
    const ran = await runStateless(async ({ app }) => {
      const topic = await findOsTopic(app as unknown as Parameters<typeof findOsTopic>[0]);
      if (topic === null) throw new HttpError(409, 'no_shell', NO_SHELL_ON_PAGE);
      return runPageShell(app, {
        topic, keep, timeoutMs: SHELL_TIMEOUT_MS, cmd: string(params.cmd, MAX_LINE),
        ...(params.cwd === undefined ? {} : { cwd: string(params.cwd, 4096) }),
        ...(typeof params.stdin === 'string' ? { stdin: params.stdin } : {}),
        ...(Array.isArray(params.answers) ? { answers: params.answers } : {}),
        ...(isPlainObject(params.answer) ? { answer: params.answer as unknown as ShellInput['answer'] } : {}),
      });
    }, { programs: true, wroteLog: keep });
    if (ran.fallback) return { handled: false };
    if (params.answer === undefined) meterCall();
    return { handled: true, value: ran.result };
  }

  const { applicationId: _applicationId, ...args } = params;
  const access = accessOf(method, args);
  if (access === null) throw new HttpError(404, 'method_not_found');
  const writes = access === 'write';
  await checkGrant(writes ? 'applications:write' : 'applications:read');
  if (writes) await requireWritesOpen(env);
  if (!(writes ? caps.write : caps.read)) throw new HttpError(403, writes ? 'write_not_permitted' : 'read_not_permitted');
  if (isRaw(method, args)) requireRawAccess(access);
  if (writes && !isRaw(method, args)) requireStoreRoom();
  if (method === 'announce_presence' && args.label === undefined) args.label = conn.label || conn.handle || 'Agent';

  const ran = await runStateless(
    async page => ({ value: await runPageOperation(page, method, args), behind: readsBehind(page.app) }),
    { wroteLog: writes },
  );
  if (ran.fallback) return { handled: false };
  meterCall();
  const { value, behind } = ran.result;
  return { handled: true, value: { ...(value as Record<string, unknown>), ...(behind === null ? {} : { behind }) } };
}
