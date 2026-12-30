/**
 * What `/mcp` lists, beyond each tool's own definition in `mcp-gateway.ts`: its title, whether a
 * repeated call is harmless, and which names an assistant is offered.
 *
 * Canonical titles and idempotency live in `contract/mcp-registry.mjs` (shared across Hosted `/mcp`
 * and local `tendril mcp-stdio`). Every tool either reads or writes (no combined legacy aliases).
 * `server/test/mcp-directory.public.test.ts` enforces Anthropic connector directory rules.
 */
import { TENDRIL_COMMANDS } from '../../contract/tendril-commands.ts';
import { mcpToolRepeatable, mcpToolTitle } from '../../contract/mcp-registry.ts';
import { isClaudeClient } from './accounts/oauth-known-clients';

export const toolTitle = (name: string): string => mcpToolTitle(name);

export const repeatable = (name: string, properties: object, required: readonly string[]): boolean =>
  mcpToolRepeatable(name, properties, required);

/** The tools `/mcp` has. Every other operation is a command that `read`, `change` and `manage` take. */
const LISTED: ReadonlySet<string> = new Set(['read', 'change', 'manage', 'wait_for_messages', 'open_tendriller_inbox', 'tendril_guide']);

/** Tools that call other companies' services. A directory connector calls only its maker's own. */
const EXTERNAL: ReadonlySet<string> = new Set([
  'list_external_connections',
  'connect_external_provider',
  'invoke_external_connection',
]);

/** Whether `client` (null before sign-in) has a tool of that name. ChatGPT reads the linked account's name from `get_profile`. */
export const toolListed = (name: string, client: string | null): boolean =>
  LISTED.has(name) || (name === 'get_profile' && client !== null && !isClaudeClient(client));

/** Why a command of `client` cannot use an operation, or null. */
export function toolWithheld(name: string, client: string): string | null {
  return isClaudeClient(client) && EXTERNAL.has(name) ? `${name} is not offered to Claude.` : null;
}

/** What to send in place of a call of `name`, which is no tool. */
export function notATool(name: string): string {
  const command = TENDRIL_COMMANDS.find(({ tool }) => tool === name);
  return command ? `${name} is a command: send \`tendril ${command.name}\` with the ${command.does} tool. \`tendril help ${command.name}\` shows its arguments.`
    : `There is no tool named ${name.slice(0, 64)}. tools/list has the current ones.`;
}
