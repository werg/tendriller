/**
 * What `/mcp` lists, beyond each tool's own definition in `mcp-gateway.ts`: its title, whether a
 * repeated call is harmless, and which names an assistant is offered.
 *
 * The rules come from Anthropic's connector directory
 * (https://claude.com/docs/connectors/building/review-criteria): every tool has a title, a tool either
 * reads or writes, and its description says what it does without steering the assistant.
 * `server/test/mcp-directory.public.test.ts` holds the list to them.
 */
import { isClaudeClient } from './accounts/oauth-known-clients';

const TITLES: Readonly<Record<string, string>> = {
  tendril_guide: 'Read Tendriller documentation',
  get_broadcasts: 'Read service notices',
  get_profile: 'Show linked account',
  report_feedback: 'Send feedback to Tendriller',
  register_agent: 'Register a workspace agent',
  list_tendrils: 'List connected pages',
  list_pages: 'List all my pages',
  create_page: 'Create a new page',
  archive_page: 'Archive a page',
  restore_page: 'Restore an archived page',
  pin_page: 'Pin or unpin a page',
  account_actions_read: 'List account actions and requests',
  account_action_run: 'Run or request an account action',
  account_action: 'Run or request an account action',
  open_tendriller_inbox: 'Open the page inbox',
  list_external_connections: 'List external connections',
  connect_external_provider: 'Connect an external service',
  invoke_external_connection: 'Use an external service',
  describe_application: 'Describe a connected page',
  agents_list: 'List a page’s agents',
  announce_presence: 'Show my presence on a page',
  agent_feed: 'Read a page’s chat',
  wait_for_messages: 'Wait for page messages',
  agent_message: 'Post in a page’s chat',
  query_application: 'Run a page query',
  query_sql: 'Query a page’s database',
  query_as_of: 'Query a page’s past state',
  list_conflicts: 'List data conflicts',
  propose_sql_branch: 'Propose a data change',
  query_multiple_applications: 'Query several pages',
  call_application_command: 'Run a page command',
  call_application_commands_batch: 'Run several page commands',
  inspect_application_operation: 'Check a page operation',
  read_application_events: 'Read recent page events',
  page_proc_list: 'List page processes',
  page_proc_spawn: 'Start a page process',
  page_proc_deliver: 'Send input to a page process',
  page_proc_signal: 'Signal a page process',
  page_proc_fork: 'Fork a page process',
  page_proc_debug: 'Inspect a page process',
  page_vfs_read: 'Read a file from the page drive',
  page_vfs_tree: 'List page drive files',
  page_vfs_write: 'Write a file to the page drive',
  page_tool_run: 'Run a page tool',
  page_os_exec: 'Run a shell command on a page',
  page_fs_read: 'Read and search page files',
  page_fs_write: 'Write, edit or delete page files',
  page_fs: 'Work with page files',
  page_fork_and_test: 'Test edits on a copy',
  page_notebook_read: 'Read a page notebook',
  page_notebook: 'Use a page notebook',
  page_build: 'Build a page',
  page_test: 'Test a page',
  page_machine_fork: 'Compare page variants',
  page_env_read: 'List page packages',
  page_env_write: 'Add or remove page packages',
  page_env: 'Manage page packages',
  source_refs: 'List source branches and tags',
  source_tree: 'List source files',
  source_read: 'Read a source file',
  source_log: 'Read source history',
  source_diff: 'Compare source versions',
  source_publication: 'Show the published release',
  source_branches: 'List published branches',
  source_delete_ref: 'Delete a source branch or tag',
  source_default_branch: 'Set the default branch',
  source_branch_policy: 'Set who can use a branch',
  source_route: 'Choose a member’s branch',
  source_commit: 'Commit source changes',
  source_check: 'Check page source',
  source_upstreams: 'List upstream pages',
  source_upstream_files: 'Read upstream files',
  source_upstream_add: 'Build on another page',
  source_upstream_update: 'Update from upstream pages',
  source_upstream_remove: 'Stop building on a page',
  desktop_snapshot: 'Read the page desktop',
  desktop_open_app: 'Open a desktop app',
  desktop_draw_excalidraw: 'Draw on a shared canvas',
  desktop_install_app: 'Install or remove a desktop app',
  desktop_notebook_run: 'Run notebook code',
  sandbox_take_back_command: 'Take back a stopped command',
  audit_verifications: 'Audit page verifications',
};

/** A tool without a title is a mistake of ours: no directory lists a connector that has one. */
export function toolTitle(name: string): string {
  const title = TITLES[name];
  if (!title) throw new Error(`Give the hosted MCP tool ${name} a title in mcp-tool-list.ts.`);
  return title;
}

/** Tools that do something more each time they are called with the same arguments. */
const REPEATS: ReadonlySet<string> = new Set(['report_feedback', 'register_agent', 'create_page', 'agent_message', 'account_action', 'account_action_run',
  'connect_external_provider', 'invoke_external_connection', 'page_fs', 'page_fs_write', 'page_tool_run', 'page_os_exec', 'page_notebook', 'desktop_notebook_run', 'page_fork_and_test']);
/**
 * Whether a repeated call is harmless. One that may leave out its operationId gets a new one each
 * time, so a retry is a second write and can undo what someone wrote in between.
 */
export const repeatable = (name: string, properties: object, required: readonly string[]): boolean =>
  !REPEATS.has(name) && (!Object.hasOwn(properties, 'operationId') || required.includes('operationId'));

/**
 * Tools that both read and write, and the ones listed in their place. A client that saved the old
 * list can go on calling the old name; no client is offered it.
 */
const REPLACED: Readonly<Record<string, readonly string[]>> = {
  page_fs: ['page_fs_read', 'page_fs_write'],
  page_notebook: ['page_notebook_read'],
  page_env: ['page_env_read', 'page_env_write'],
  account_action: ['account_actions_read', 'account_action_run'],
};

/** Tools that call other companies' services. A directory connector calls only its maker's own. */
const EXTERNAL: ReadonlySet<string> = new Set(['list_external_connections', 'connect_external_provider', 'invoke_external_connection']);

/** Whether `/mcp` lists a tool for `client` (null before sign-in). */
export const toolListed = (name: string, client: string | null): boolean =>
  !Object.hasOwn(REPLACED, name) && (!EXTERNAL.has(name) || client !== null && !isClaudeClient(client));

/** Why `client` cannot call a tool, or null. Claude never had the old names or the external tools, so it can call what it is shown and nothing else. */
export function toolWithheld(name: string, client: string): string | null {
  if (!isClaudeClient(client)) return null;
  if (Object.hasOwn(REPLACED, name)) return `${name} is not a tool here. Use ${REPLACED[name]!.join(' or ')}.`;
  return EXTERNAL.has(name) ? `${name} is not offered to Claude.` : null;
}

/** The tools that do one half of an older one: the method the page knows, and which of its operations. */
export const HALVES: Readonly<Record<string, { readonly method: string; readonly ops?: readonly string[] }>> = {
  page_fs_read: { method: 'page_fs', ops: ['read', 'list', 'symbols', 'search'] },
  page_fs_write: { method: 'page_fs', ops: ['write', 'edit', 'rm'] },
  page_notebook_read: { method: 'page_notebook', ops: ['status', 'outputs'] },
  page_env_read: { method: 'page_env' },
  page_env_write: { method: 'page_env' },
};
