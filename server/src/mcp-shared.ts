import type { Env } from './env';
import { oauthConfig } from './accounts/oauth-support';
import { HttpError, isPlainObject } from './http';

export const APP_ID = /^[a-f0-9]{64}$/u;
/**
 * One MCP JSON-RPC request body: large enough for `source_commit` of a sizeable change set and
 * for large operations, small enough to parse comfortably inside a Worker isolate.
 */
export const REQUEST_LIMIT = 8 * 1024 * 1024;
/** Read deadline for an MCP request body (a large body over a slow link). */
export const REQUEST_READ_MS = 30_000;
export const CONNECTED_PAGE_LIMIT = 100;

export type Rpc = { id: string | number | null; method: string; params: Record<string, unknown> };
export type McpPrincipal = {
  account: string;
  grant: string;
  client: string;
  scopes: string[];
  expires: number;
  wrapPublicKey: string;
  wrapPrivateKey: Uint8Array | null;
};

export type ConnectedApp = {
  applicationId: string;
  pageId: string;
  grantId: string;
  label: string;
  /** Its handle and key there; absent until its first call connects it. */
  handle?: string;
  publicKey?: string;
  /** Why it may use the page: the owner connected it there, an assistant of theirs made the page, or it may use all their pages. */
  access: 'picked' | 'made_by_assistant' | 'all_pages';
};

export async function mcpOAuth(env: Env) {
  const oauth = await oauthConfig(env);
  return oauth?.resource === oauth?.issuer + '/mcp' ? oauth : null;
}

export function fields(value: unknown, allowed: string[], required = allowed): Record<string, unknown> {
  if (!isPlainObject(value) || Object.keys(value).some(key => !allowed.includes(key)) ||
      required.some(key => !Object.hasOwn(value, key))) throw new HttpError(400, 'invalid_arguments');
  return value;
}

export function string(value: unknown, maximum: number, pattern?: RegExp): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || (pattern && !pattern.test(value)))
    throw new HttpError(400, 'invalid_arguments');
  return value;
}

export function requireScope(principal: McpPrincipal, scope: string) {
  if (!principal.scopes.includes(scope)) throw new HttpError(403, 'insufficient_scope');
}

/** Built-in tools that need a primitive the page log does not offer yet (see docs/CLOUDFLARE_ASSISTANT.md). */
export const UNPORTED_TOOLS: Readonly<Record<string, string>> = {
  query_as_of: 'Time-travel queries',
  propose_sql_branch: 'SQL branch proposals',
  audit_verifications: 'Verification audits',
};
