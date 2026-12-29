import type { OAuthClient } from './oauth-support';

/**
 * Claude's own OAuth clients, registered on every host that offers `/mcp`, so that adding
 * `<PUBLIC_BASE>/mcp` as a connector in Claude needs nothing from the operator. The IDs and callbacks
 * are Anthropic's (https://claude.com/docs/connectors/building/authentication#callback-urls) and are
 * pinned here, so a sign-in never depends on fetching a document from claude.ai.
 */
const CLAUDE_CLIENTS = [
  { id: 'https://claude.ai/oauth/mcp-oauth-client-metadata', name: 'Claude', redirectUris: ['https://claude.ai/api/mcp/auth_callback'] },
  { id: 'https://claude.ai/oauth/claude-code-client-metadata', name: 'Claude Code', redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'] },
] as const;

/**
 * The operator's clients, then each of Claude's that the operator did not register. Claude asks for
 * every scope the host publishes, so it is permitted those the operator's clients have between them,
 * and what the host publishes stays the same.
 */
export function withClaudeClients(clients: OAuthClient[]): OAuthClient[] {
  const scopes = [...new Set(clients.flatMap(client => client.scopes))];
  return [...clients, ...CLAUDE_CLIENTS.filter(known => !clients.some(client => client.id === known.id)).map(known => ({
    id: known.id, name: known.name, redirectUris: [...known.redirectUris], scopes: [...scopes],
    tokenEndpointAuthMethod: 'none' as const, allowRefresh: true, metadataDocument: true, pinned: true,
  }))];
}

/** The callbacks pinned for one of Claude's clients. An operator's entry for it may name them, a loopback address included. */
export const pinnedCallbacks = (id: string): readonly string[] => CLAUDE_CLIENTS.find(client => client.id === id)?.redirectUris ?? [];

export const loopback = (url: URL) => url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

/** Whether `uri` is registered: exactly, or with any port where the registration is a loopback address (RFC 8252, section 7.3). */
export function redirectRegistered(client: OAuthClient, uri: string): boolean {
  if (client.redirectUris.includes(uri)) return true;
  let asked: URL;
  try { asked = new URL(uri); } catch { return false; }
  if (!loopback(asked) || asked.href !== uri) return false;
  asked.port = '';
  return client.redirectUris.includes(asked.href);
}

/** The loopback host and port a callback goes to, or null when it leaves the person's computer. */
export function loopbackHost(uri: string): string | null {
  const url = new URL(uri);
  return loopback(url) ? url.host : null;
}

/** Whether an OAuth client is Claude (its apps or Claude Code). */
export const isClaudeClient = (id: string): boolean => CLAUDE_CLIENTS.some(client => client.id === id);
