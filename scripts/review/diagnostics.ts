import type { BrowserContext, Locator, Page } from '@playwright/test';

// Public evidence is a closed vocabulary. Never retain URLs, headers, tokens, bodies, console/error text or traces.
const steps = new Set([
  'launch-browser', 'open-login', 'fill-login', 'submit-login', 'wait-dashboard', 'open-claimed-page',
  'wait-signed-page', 'verify-publication', 'open-agent-options', 'connect-hosted-mcp', 'wait-hosted-connection', 'verify-connection-after-reload',
  'authorize-account', 'initialize-browser', 'admit-agent', 'start-participant',
]);
const names = new Set(['Error', 'TimeoutError', 'AssertionError', 'TypeError', 'RangeError', 'AbortError', 'SyntaxError']);
const errorCodes = new Set([
  'quota', 'rate_limited', 'invalid_test_access', 'wrong_owner', 'owner_verification_required', 'account_deleting',
  'claimed', 'application_not_found', 'forbidden', 'unavailable', 'read_only', 'creation_paused', 'not_found',
  'invalid_code', 'invalid_confirmation', 'grant_not_found', 'agent_handle_in_use', 'member_key_proof_required',
  'mcp_oauth_unavailable', 'membership_head_changed',
]);
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']);
const nativeCodes = new Set([
  'ERR_MODULE_NOT_FOUND', 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'ERR_REQUIRE_ESM', 'ERR_ASSERTION',
  'ERR_SQLITE_ERROR', 'SQLITE_BUSY', 'SQLITE_LOCKED', 'APPLICATION_SESSION_CLOSED', 'PEER_RECOVERING',
]);

export interface ReviewErrorSummary {
  name: string;
  httpStatus?: number;
  assertion?: boolean;
  step?: string;
}

export interface ReviewResponseEntry {
  route: string;
  method: string;
  status: number;
  errorCode?: string;
  limit?: number;
}

export interface ReviewDiagnosticsSnapshot {
  step: string | undefined;
  elapsedMs: number;
  history: Array<{ step: string; elapsedMs: number }>;
  counts: { pageErrors: number; consoleErrors: number; consoleWarnings: number; requestFailures: number };
  responses: ReviewResponseEntry[];
  requestFailureCodes?: Array<{ route: string; code: string }>;
  surface: {
    route: string;
    closed: boolean;
    loginForm: number | null;
    signedHeading: number | null;
    connectButtons: number | null;
    hostedConnections: number | null;
  } | undefined;
}

export interface ReviewDiagnostics {
  step(value: string): void;
  attach(context: BrowserContext, page: Page): void;
  response(url: string, status: number, method?: string): ReviewResponseEntry | undefined;
  capture(page: Page): Promise<void>;
  snapshot(): ReviewDiagnosticsSnapshot;
}

export function reviewNativeError(log: string, exitCode: number | null | undefined): string | undefined {
  const code = log.match(/code: ['"]([a-zA-Z0-9_]+)['"]/)?.[1];
  if (code) return nativeCodes.has(code) ? code : 'REDACTED_NATIVE_ERROR';
  return Number.isInteger(exitCode) ? 'EXIT_' + exitCode : undefined;
}

// Structured `/mcp` tool error codes (server/src/mcp-*.ts, `failure()` in mcp-gateway.ts) a qualification may record:
// these, and Chronolog's own (`FOLD_STOPPED`), which a write that was stopped keeps. Anything else is redacted.
// Keep the list in step with the codes the hosted MCP participant raises for a tool call.
const CHRONOLOG_CODE = /^[A-Z]{2,}(?:_[A-Z0-9]+){1,6}$/u;
const mcpCodes = new Set([
  'rate_limited', 'quota', 'quota_exceeded', 'mcp_unavailable', 'invalid_input', 'invalid_arguments', 'invalid_token',
  'query_not_found', 'command_not_found', 'application_not_connected', 'application_uninitialized', 'authorization_revoked', 'insufficient_scope',
  'read_not_permitted', 'write_not_permitted', 'operation_not_approved', 'operation_id_conflict', 'definition_invalid', 'execution_failed',
  'hosted_cpu_budget', 'wrap_key_required', 'mcp_key_unwrap_failed', 'mcp_signer_mismatch', 'mcp_tool_unported', 'paranoid_hosted_mcp',
  'cursor_invalid', 'unknown_agent_handle', 'sql_read_only', 'sql_topic_required', 'method_not_found', 'unknown_tool', 'read_only', 'forbidden', 'not_found',
  'needs_own_device',
]);

export const reviewMcpCode = (code: unknown): string | undefined =>
  typeof code === 'string' ? (mcpCodes.has(code) || code.length <= 64 && CHRONOLOG_CODE.test(code) ? code : 'redacted') : undefined;

const FIXTURE_STEP = /^fixture_step_(?:setup|init|build|publish)$/u;

export const reviewError = (error: unknown): ReviewErrorSummary => {
  const err = error as { name?: unknown; status?: unknown; code?: unknown } | null | undefined;
  return {
    name: typeof err?.name === 'string' && names.has(err.name) ? err.name : 'Error',
    ...(typeof err?.status === 'number' && Number.isInteger(err.status) && err.status >= 100 && err.status <= 599 ? { httpStatus: err.status } : {}),
    ...(err?.code === 'ERR_ASSERTION' ? { assertion: true } : {}),
    // Which of the fixture's own commands failed: a fixed word, unlike anything it printed
    ...(typeof err?.code === 'string' && FIXTURE_STEP.test(err.code) ? { step: err.code.slice('fixture_step_'.length) } : {}),
  };
};

export function createReviewDiagnostics({
  origin,
  pageUrl,
  apiUrl,
  now = Date.now,
}: {
  origin: string;
  pageUrl: string;
  apiUrl: string;
  now?: () => number;
}): ReviewDiagnostics {
  const startedAt = now();
  const history: Array<{ step: string; elapsedMs: number }> = [];
  const responses: ReviewResponseEntry[] = [];
  const requestFailureCodes: Array<{ route: string; code: string }> = [];
  const counts = { pageErrors: 0, consoleErrors: 0, consoleWarnings: 0, requestFailures: 0 };
  let current: string | undefined;
  let surface: ReviewDiagnosticsSnapshot['surface'];
  const pending = new Set<Promise<void>>();
  const bump = (key: keyof typeof counts): void => { counts[key] = Math.min(1000000, counts[key] + 1); };
  const route = (input: string): string => {
    try {
      const url = new URL(input);
      if (url.protocol === 'about:') return 'blank';
      if (url.origin === new URL(pageUrl).origin && url.pathname === new URL(pageUrl).pathname) return 'fixture-page';
      if (url.origin === new URL(pageUrl).origin && url.pathname.startsWith(new URL(pageUrl).pathname + '_tendril/mcp/')) return 'hosted-mcp';
      if (url.origin !== origin) return 'other-origin';
      if (url.pathname === '/auth/test') return 'test-login';
      if (url.pathname === '/dashboard') return 'dashboard';
      if (url.pathname.startsWith(new URL(apiUrl).pathname + '/')) return 'fixture-api';
      if (url.pathname.startsWith('/runtime/')) return 'runtime';
      if (url.pathname === '/auth/page') return 'page-auth-broker';
      if (url.pathname.startsWith('/auth')) return 'authentication';
      return 'other-service';
    } catch {
      return 'unknown';
    }
  };
  const response = (url: string, status: number, method = 'GET'): ReviewResponseEntry | undefined => {
    if (!Number.isInteger(status) || status < 100 || status > 599) return undefined;
    const entry: ReviewResponseEntry = { route: route(url), method: methods.has(method) ? method : 'other', status };
    responses.push(entry);
    if (responses.length > 24) responses.shift();
    return entry;
  };
  return {
    step(value) {
      if (!steps.has(value)) throw Error('UNKNOWN_REVIEW_DIAGNOSTIC_STEP');
      current = value;
      history.push({ step: value, elapsedMs: Math.max(0, now() - startedAt) });
      if (history.length > 24) history.shift();
    },
    attach(context, page) {
      context.on('response', (value) => {
        const entry = response(value.url(), value.status(), value.request().method());
        if (!entry || entry.status < 400 || !['page-auth-broker', 'test-login', 'hosted-mcp', 'fixture-page'].includes(entry.route)) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 1500); });
        const task = Promise.race([
          Promise.resolve().then(() => value.json() as Promise<{ error?: { code?: string; limit?: number } }>).catch(() => null),
          timeout,
        ]).then((body) => {
          const error = body?.error;
          if (error?.code && errorCodes.has(error.code)) entry.errorCode = error.code;
          if (entry.errorCode === 'quota' && typeof error?.limit === 'number' && Number.isSafeInteger(error.limit) && error.limit >= 0 && error.limit <= 1000000000) {
            entry.limit = error.limit;
          }
        }).finally(() => {
          clearTimeout(timer);
          pending.delete(task);
        });
        pending.add(task);
      });
      context.on('requestfailed', (req) => {
        bump('requestFailures');
        const text = req?.failure?.()?.errorText ?? '';
        const code = /^net::ERR_[A-Z0-9_]{1,64}$/.exec(text)?.[0];
        if (code && requestFailureCodes.length < 16) requestFailureCodes.push({ route: route(req.url()), code });
      });
      page.on('pageerror', () => { bump('pageErrors'); });
      page.on('console', (value) => {
        if (value.type() === 'error') bump('consoleErrors');
        if (value.type() === 'warning') bump('consoleWarnings');
      });
    },
    response,
    async capture(page) {
      await Promise.allSettled([...pending]);
      const count = async (locator: Locator): Promise<number | null> => {
        try { return await locator.count(); } catch { return null; }
      };
      surface = {
        route: route(page.url()),
        closed: page.isClosed(),
        loginForm: await count(page.locator('input[name=token]')),
        signedHeading: await count(page.getByRole('heading', { name: 'Review checklist', exact: true })),
        connectButtons: await count(page.getByRole('button', { name: 'Connect to this page', exact: true })),
        hostedConnections: await count(page.getByText('Connected as @', { exact: false })),
      };
    },
    snapshot() {
      return structuredClone({
        step: current,
        elapsedMs: Math.max(0, now() - startedAt),
        history,
        counts,
        responses,
        ...(requestFailureCodes.length ? { requestFailureCodes } : {}),
        surface,
      });
    },
  };
}
