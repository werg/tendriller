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
 * `POST /mcp` on the DO. What a call does is said once for both, in mcp-calls.ts.
 */
import { LogApplicationSession, createLogIdentity } from '@chronolog/peer-session/log-service';
import type { PageHost } from '../../contract/page-operations.ts';
import { withStops } from '../../contract/page-stops.ts';
import { base64url } from './accounts/oauth-support';
import { getAccountEntitlements, recordAccountUsage } from './billing/entitlements';
import type { CacheContext } from './immutable-cache';
import type { Env } from './env';
import { HttpError } from './http';
import { anchorDutyAfterWrite } from './log-anchors';
import { cachedGenesis } from './log-authority';
import { invalidateLogBoot } from './log-edge';
import { logWire } from './log-service';
import {
  NeedsPageObject,
  connectionEmail,
  connectionSelf,
  grantCheck,
  limitsOf,
  pageHost,
  requireCallAllowance,
  requireRoom,
  runHostedCall,
  waitForKeys,
} from './mcp-calls';
import { hexToBytes as parseHex, normalizeSigningSeedHex, unbase64url, unsealHostedKeys } from './mcp-crypto';
import {
  MCP_PRESENCE_TTL_MS,
  NO_LOG,
  SIGNED_RESULTS,
  hostedReducerHost,
  isolateBuiltins,
  openDevice,
  presenceAwareHost,
} from './mcp-log-session';
import { readStoredCapabilities, type StatelessMcpCommitPayload, type StatelessMcpContextResponse } from './mcp-participant';
import { hostedCallError, namedError } from './mcp-programs';
import { mcpOAuth, type McpPrincipal } from './mcp-shared';
import { WAIT_CANCEL_METHOD, WAIT_CHECK_METHOD, WAIT_TOOL } from './mcp-wait';
import { mirrorObjectAuthority, openStatelessLogHost, pageLogByteCap, resolvePublicParents, serviceIdentityForPage, syncLogBytes } from './notary-log';
import { requireWritesOpen } from './service-state';
import { shellRunLane } from './shell/lane';
import { logServiceOriginRule } from './urls';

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
  const { checkGrant, asked } = grantCheck(env, principal, oauth);

  const ent = await getAccountEntitlements(env, principal.account, authorizedAt);
  const mcpComplimentary = Boolean(ent.premiumGrant);
  requireCallAllowance(env, ent);
  const waitUntil = (promise: Promise<unknown>) => {
    if (ctx) ctx.waitUntil(promise.catch(() => {}));
    else void promise.catch(() => {});
  };
  // First-time source_commit on a brand-new page without a log creates genesis on the DO
  if (logId === null && method === 'source_commit') return { handled: false };

  const commit = async (body: Omit<StatelessMcpCommitPayload, 'connection'>) => {
    await doJsonRpc(stub, '/mcp/stateless-commit', {
      connection: { grantId: conn.grant_id, publicKey: conn.public_key, capabilities: conn.capabilities, updatedAt: conn.updated_at },
      ...body,
    } satisfies StatelessMcpCommitPayload);
  };
  /** Ask again what let the call in: its grant scopes, for one that writes that writes are open, and the connection. */
  const admit = async () => {
    for (const scope of asked) await checkGrant(scope);
    // A live message is kept nowhere, so a service that takes no writes still sends it
    if (asked.has('applications:write') && method !== 'page_signal') await requireWritesOpen(env);
    await commit({});
  };

  /** Open a stateless `LogApplicationSession` directly against R2 (`openStatelessLogHost`). */
  const runStateless = async <T>(
    work: (page: PageHost) => Promise<T>,
    { programs = false, writes = false }: { programs?: boolean; writes?: boolean } = {},
  ): Promise<T> => {
    if (logId === null) throw new HttpError(409, 'application_uninitialized', NO_LOG);
    const aad = `${pageId}:${applicationId}:${conn.grant_id}`;
    const material = await unsealHostedKeys(principal.wrapPrivateKey!, principal.wrapPublicKey, unbase64url(conn.wrappedKeysBase64), aad);
    if (material.signingPublicKey !== conn.public_key) {
      throw new HttpError(403, 'mcp_signer_mismatch', 'Unwrapped signing key does not match this hosted MCP connection.');
    }
    const signingSeed = parseHex(normalizeSigningSeedHex(material.signingSeedHex));
    const identity = createLogIdentity({ signingSeed, wrapSeed: principal.wrapPrivateKey!.slice() });
    signingSeed.fill(0);

    const context = (key: string) => `${pageId}:${logId}:${conn.grant_id}:${conn.public_key}:device:${key}`;
    const device = await openDevice(pageCtx.storeRows.map(({ key, sealedBase64 }) => ({ key, sealed: unbase64url(sealedBase64) })), material.signingSeedHex, context);
    const { store } = device;

    const publicParents = pageCtx.parentId ? await resolvePublicParents(env, pageId, pageCtx.parentId).catch(() => []) : [];
    const maxLogBytes = writes ? await pageLogByteCap(env, pageId, ent) : undefined;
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
      if (!app.isMember()) throw new NeedsPageObject();
      await app.caughtUp();
      await admitted();

      if (method !== 'describe_application') await waitForKeys(env, app);

      const page: PageHost = {
        ...pageHost({
          env, ctx: { waitUntil }, app: withStops(app), self: connectionSelf(conn), email: connectionEmail(conn),
          watchdogMs, pageId, nowMs: Date.now(), definition, roster: () => roster,
        }),
        limits: limitsOf(caps),
        requests: store,
      };

      let result: T;
      try { result = await work(page); }
      catch (error) { throw hostedCallError(app, error); }
      if (refused !== undefined) throw refused;
      await app.sync();
      if (refused !== undefined) throw refused;
      if (pendingSignals.length > 0) await Promise.all(pendingSignals);

      if (writes) {
        if (pageCtx.openReaders) waitUntil(invalidateLogBoot(env.PUBLIC_BASE, pageId, logId));
        if (env.ACCOUNTS) waitUntil(syncLogBytes(env, pageId));
      }
      // The device's state is sealed here, and the page's object keeps it
      const changes = await device.changes();
      if (changes.writes.length > 0 || changes.removals.length > 0 || writes) {
        await commit({
          save: { rev: pageCtx.storeRev, writes: changes.writes.map(({ key, sealed }) => ({ key, sealedBase64: base64url(sealed) })), removals: changes.removals },
          wroteLog: writes,
        });
      }
      return result;
    } catch (error) {
      throw refused ?? error;
    } finally {
      closing = true;
      await app.close().catch(() => {});
      lane?.close();
      identity.signingSeed.fill(0);
      identity.wrapSecretKey.fill(0);
    }
  };

  let metered = false, elsewhere = false;
  try {
    const value = await runHostedCall({
      env, principal, applicationId, pageId, conn, caps, definition, hasLog: logId !== null,
      roster: () => roster,
      checkGrant,
      requireStoreRoom: () => requireRoom(env, ent, pageCtx.storeBytes),
      // Counted when it is over, as the page's object counts the call itself where it has to take it
      meterCall: () => { metered = true; },
      waitCursor: async () => pageCtx.waitCursorAfter ?? null,
      session: (work, options) => runStateless(work, options).catch(error => { throw error instanceof NeedsPageObject ? error : namedError(error); }),
    }, method, params);
    return { handled: true, value };
  } catch (error) {
    if (!(error instanceof NeedsPageObject)) throw error;
    elsewhere = true;
    return { handled: false };
  } finally {
    if (metered && !elsewhere) waitUntil(recordAccountUsage(env, principal.account, { mcpCalls: 1 }, clockNow(), { mcpComplimentary }));
  }
}
