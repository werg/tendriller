// Page admission, moderation, and reducer inspection handlers for `tendril mcp-stdio`.

/** @typedef {import('./agent.mjs').AttachedSession} AttachedSession */
/** @typedef {import('./mcp-stdio.mjs').ToolArguments} ToolArguments */

const MCP_ADMIN_TOOL_NAMES = new Set([
  'page_devices', 'page_access', 'page_guests', 'page_retention', 'page_moderate',
  'device_approve', 'device_remove', 'account_remove', 'account_let_back_in',
  'reducers_inspect',
]);

/** @param {string} name */
export const isMcpAdminTool = (name) => MCP_ADMIN_TOOL_NAMES.has(name);

/** @param {{ name: string, args: ToolArguments, session: AttachedSession, signal?: AbortSignal }} call */
export async function handleMcpAdminTool({ name, args, session }) {
  if (name === 'page_devices') {
    const state = /** @type {import('@tendriller/core/log-admission').AdmissionState} */ (await session.extensions.call('admission.state', []));
    return {
      page: args.page,
      phase: state.phase,
      paranoid: state.paranoid,
      access: state.access,
      administrator: state.administrator,
      members: state.members,
      removed: state.removed,
      pending: state.pending,
      invites: state.invites,
    };
  }
  if (name === 'page_access') {
    const { access, openRole, signedInRole, guests } = /** @type {Record<'access' | 'openRole' | 'signedInRole' | 'guests', unknown>} */ (await session.extensions.call('admission.access', [args.access ?? null]));
    return { page: args.page, access, openRole, signedInRole, ...(guests !== undefined ? { guests } : {}) };
  }
  if (name === 'page_guests') {
    const input = args.topics !== undefined || args.limits !== undefined
      ? { ...(args.topics !== undefined ? { topics: args.topics } : {}), ...(args.limits !== undefined ? { limits: args.limits } : {}) }
      : null;
    const { guests } = /** @type {{ guests: unknown }} */ (await session.extensions.call('admission.guests', [input]));
    return { page: args.page, guests };
  }
  if (name === 'page_retention') {
    const input = args.keep === undefined
      ? null
      : { keep: args.keep, ...(args.minAgeDays !== undefined ? { minAgeDays: args.minAgeDays } : {}), ...(args.minEntries !== undefined ? { minEntries: args.minEntries } : {}) };
    const { history } = /** @type {{ history: unknown }} */ (await session.extensions.call('admission.history', [input]));
    return { page: args.page, history };
  }
  if (name === 'page_moderate') {
    /** @type {Record<string, unknown>} */
    const out = { page: args.page };
    if (args.ban !== undefined) Object.assign(out, await session.extensions.call('admission.ban', [{ subject: args.ban, banned: args.lift !== true }]));
    if (args.withdraw !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [args.withdraw]));
    if (args.withdrawBy !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [{ by: args.withdrawBy }]));
    if (args.ban === undefined && args.withdraw === undefined && args.withdrawBy === undefined) Object.assign(out, await session.extensions.call('admission.ban', [null]));
    delete out.state;
    return out;
  }
  if (name === 'device_approve') {
    const role = args.role === 'admin' ? { writer: true, administrator: true } : args.role === 'writer' ? { writer: true } : args.role === 'reader' ? { writer: false } : {};
    const target = args.principalId ?? args.publicKey;
    return session.extensions.call('admission.approve', [target, role]);
  }
  if (name === 'device_remove') return session.extensions.call('admission.remove', [args.principalId ?? args.publicKey]);
  if (name === 'account_remove') return session.extensions.call('admission.removeAccount', [args.accountId]);
  if (name === 'account_let_back_in') return session.extensions.call('admission.letBackIn', [args.accountId, args.role ?? 'writer']);
  if (name === 'reducers_inspect') {
    const { logBindings } = await import('./reducer-publish.mjs');
    const { sealed, topics } = await logBindings(session);
    return { page: args.page, sealed, programs: Object.fromEntries(Object.entries(/** @type {Record<string, { programHash?: unknown }>} */ (topics)).map(([topic, b]) => [topic, b.programHash])) };
  }
  throw Object.assign(new Error(`Unknown admin MCP tool: ${name}`), { code: 'unknown_tool' });
}
