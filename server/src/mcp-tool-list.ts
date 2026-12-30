// What `/mcp` lists. Every operation of a page or the account is a command that `read`, `change` and `manage` take
// (contract/tendril-commands.ts). server/test/mcp-directory.public.test.ts holds the list to the connector directory's rules.
import { isClaudeClient } from './accounts/oauth-known-clients';

/** The tools, by the title a person reads. */
const TITLES: Readonly<Record<string, string>> = {
  read: 'Read with commands',
  change: 'Change with commands',
  manage: 'Manage with commands',
  wait_for_messages: 'Wait for page messages',
  open_tendriller_inbox: 'Open the page inbox',
  tendril_guide: 'Read Tendriller documentation',
  // ChatGPT reads the linked account's name from it
  get_profile: 'Show linked account',
};

export function toolTitle(name: string): string {
  const title = TITLES[name];
  if (!title) throw new Error(`Give the MCP tool ${name} a title in mcp-tool-list.ts.`);
  return title;
}

/** Operations that call other companies' services. A directory connector calls only its maker's own. */
const EXTERNAL: ReadonlySet<string> = new Set([
  'list_external_connections',
  'connect_external_provider',
  'invoke_external_connection',
]);

/** Whether `client` (null before sign-in) has a tool of that name. */
export const toolListed = (name: string, client: string | null): boolean =>
  Object.hasOwn(TITLES, name) && (name !== 'get_profile' || client !== null && !isClaudeClient(client));

/** Why a command of `client` cannot use an operation, or null. */
export function toolWithheld(name: string, client: string): string | null {
  return isClaudeClient(client) && EXTERNAL.has(name) ? `${name} is not offered to Claude.` : null;
}
