/**
 * What `/mcp` lists, beyond each tool's own definition in `mcp-gateway.ts`: its title, whether a
 * repeated call is harmless, and which names an assistant is offered.
 *
 * Canonical titles and idempotency live in `contract/mcp-registry.mjs` (shared across Hosted `/mcp`
 * and local `tendril mcp-stdio`). Every tool either reads or writes (no combined legacy aliases).
 * `server/test/mcp-directory.public.test.ts` enforces Anthropic connector directory rules.
 */
import { mcpToolRepeatable, mcpToolTitle } from '../../contract/mcp-registry.mjs';
import { isClaudeClient } from './accounts/oauth-known-clients';

export const toolTitle = (name: string): string => mcpToolTitle(name);

export const repeatable = (name: string, properties: object, required: readonly string[]): boolean =>
  mcpToolRepeatable(name, properties, required);

/** Tools that call other companies' services. A directory connector calls only its maker's own. */
const EXTERNAL: ReadonlySet<string> = new Set([
  'list_external_connections',
  'connect_external_provider',
  'invoke_external_connection',
]);

/** Whether `/mcp` lists a tool for `client` (null before sign-in). */
export const toolListed = (name: string, client: string | null): boolean =>
  !EXTERNAL.has(name) || (client !== null && !isClaudeClient(client));

/** Why `client` cannot call a tool, or null. */
export function toolWithheld(name: string, client: string): string | null {
  return isClaudeClient(client) && EXTERNAL.has(name) ? `${name} is not offered to Claude.` : null;
}
