// Single canonical MCP tool registry shared by Hosted `/mcp`, page-local `_tendril/mcp`,
// and local `tendril mcp-stdio`.
//
// Design invariants:
// - Every tool either reads or writes (no combined read+write tools, no legacy `REPLACED` aliases,
//   no client-sniffing `isClaudeClient` withholding).
// - Hosted `/mcp` and local `tendril mcp-stdio` share the exact same canonical tool names.

/** Human-readable titles for every canonical Tendriller MCP tool (required by connector directories). */
export const MCP_TOOL_TITLES: Readonly<Record<string, string>> = Object.freeze({
  // A line of shell, with `tendril` as one of its commands
  read: 'Read with commands',
  change: 'Change with commands',
  manage: 'Manage with commands',

  // Discovery, profile & account lifecycle
  tendril_guide: 'Read Tendriller documentation',
  get_broadcasts: 'Read service notices',
  get_changelog: 'Read release changelog',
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
  open_tendriller_inbox: 'Open the page inbox',

  // External OAuth connections (non-Claude directory clients)
  list_external_connections: 'List external connections',
  connect_external_provider: 'Connect an external service',
  invoke_external_connection: 'Use an external service',

  // Page application, chat, queries, commands & signals
  describe_application: 'Describe a connected page',
  agents_list: 'List a page’s agents',
  announce_presence: 'Show my presence on a page',
  agent_feed: 'Read a page’s chat',
  wait_for_messages: 'Wait for page messages',
  agent_message: 'Post in a page’s chat',
  agent_ask: 'Call another page agent',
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
  refused_writes: 'List refused writes',
  signal_send: 'Send a live page signal',
  notify_user: 'Notify page visitors',

  // Page admission & governance (local admin stdio)
  page_devices: 'List page devices and invites',
  page_access: 'Read or set page access',
  page_guests: 'Read or set guest write limits',
  page_retention: 'Read or set history retention',
  page_moderate: 'Moderate guest writes and bans',
  device_approve: 'Approve a pending device',
  device_remove: 'Remove a device and rotate keys',
  account_remove: 'Remove an account and rotate keys',
  account_let_back_in: 'Restore a removed account',

  // Chronolog OS processes, VFS, files, notebook & environments (strict read/write split)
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
  page_os_network: 'Read or set network access of page programs',
  page_fs_read: 'Read and search page files',
  page_fs_write: 'Write, edit or delete page files',
  page_fork_and_test: 'Test edits on a copy',
  page_notebook_read: 'Read a page notebook',
  page_notebook_run: 'Run or fork a page notebook',
  page_check: 'Check that a page builds',
  page_people: 'List the people on a page',
  page_errors: 'Read errors from browsers',
  page_releases: 'List a page’s releases',
  page_export: 'Export the data of a page',
  page_simulate: 'Try a command without running it',
  page_signal: 'Send a live message to open pages',
  page_templates: 'List page templates',
  page_start: 'Start a page from a template',
  page_publish: 'Publish a page from its source',
  page_rollback: 'Give visitors an earlier release again',
  page_build: 'Build a page',
  page_test: 'Test a page',
  page_preview: 'Publish a page preview branch',
  page_machine_fork: 'Compare page variants',
  page_env_read: 'List page packages',
  page_env_write: 'Add or remove page packages',
  page_branch_fork: 'Fork an OS branch',
  page_branch_run: 'Run a command on an OS branch',
  page_branch_diff: 'Diff an OS branch',
  page_branch_publish: 'Promote an OS branch',
  page_branch_discard: 'Discard an OS branch',
  page_os_preview: 'Preview an OS command',

  // Self-hosted Git source & upstreams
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

  // Desktop GUI & studio
  desktop_snapshot: 'Read the page desktop',
  desktop_open_app: 'Open a desktop app',
  desktop_draw_excalidraw: 'Draw on a shared canvas',
  desktop_install_app: 'Install or remove a desktop app',
  desktop_notebook_run: 'Run notebook code',
  sandbox_take_back_command: 'Take back a stopped command',
  audit_verifications: 'Audit page verifications',

  // Studio & workspace lifecycle
  page_create: 'Create a page',
  page_info: 'Show page details',
  workspace_status: 'Show workspace status',
});

/** Tools that produce a new effect each time they are called with identical arguments. */
export const MCP_NON_REPEATABLE_TOOLS: Set<string> = new Set([
  'report_feedback',
  'register_agent',
  'create_page',
  'agent_message',
  'account_action_run',
  'connect_external_provider',
  'invoke_external_connection',
  'page_fs_write',
  'page_tool_run',
  'page_os_exec',
  'page_notebook_run',
  'desktop_notebook_run',
  'page_fork_and_test',
  // A line may hold any of the above, and each run of it writes anew
  'change',
  'manage',
]);

/**
 * Look up the human-readable title for a canonical MCP tool. Throws if unregistered so new tools
 * cannot ship without directory metadata.
 */
export function mcpToolTitle(name: string): string {
  const title = MCP_TOOL_TITLES[name];
  if (!title) throw new Error(`Give the MCP tool ${name} a title in contract/mcp-registry.ts.`);
  return title;
}

/**
 * Whether a repeated call with identical arguments is harmless (idempotent).
 */
export function mcpToolRepeatable(name: string, properties: object, required: readonly string[]): boolean {
  return !MCP_NON_REPEATABLE_TOOLS.has(name) && (!Object.hasOwn(properties, 'operationId') || required.includes('operationId'));
}
export interface McpSplitSandboxTool {
  readonly method: string;
  readonly ops?: readonly string[];
}

/**
 * Read/write split mapping for sandbox OS tools (`page_fs_read`/`page_fs_write`,
 * `page_notebook_read`/`page_notebook_run`, `page_env_read`/`page_env_write`).
 */
export const MCP_SPLIT_SANDBOX_TOOLS: Readonly<Record<string, McpSplitSandboxTool>> = Object.freeze({
  page_fs_read: Object.freeze({ method: 'page_fs', ops: Object.freeze(['read', 'list', 'symbols', 'search']) }),
  page_fs_write: Object.freeze({ method: 'page_fs', ops: Object.freeze(['write', 'edit', 'rm']) }),
  page_notebook_read: Object.freeze({ method: 'page_notebook', ops: Object.freeze(['status', 'outputs']) }),
  page_notebook_run: Object.freeze({ method: 'page_notebook', ops: Object.freeze(['run', 'continue', 'fork']) }),
  page_env_read: Object.freeze({ method: 'page_env' }),
  page_env_write: Object.freeze({ method: 'page_env' }),
});
