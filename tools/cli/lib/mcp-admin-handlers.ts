// Page admission, moderation, and reducer inspection handlers for `tendril mcp-stdio`.
import type { PageExtensionMethods } from '../../../session/page-extensions-types.d.mts';
import type { AttachedSession } from './agent.ts';
import type { ToolArguments } from './mcp-stdio.ts';

type ExtensionArgs<K extends keyof PageExtensionMethods> = PageExtensionMethods[K]['args'];

const MCP_ADMIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'page_devices', 'page_access', 'page_guests', 'page_retention', 'page_moderate',
  'device_approve', 'device_remove', 'account_remove', 'account_let_back_in',
  'reducers_inspect',
]);

export interface McpAdminCall {
  name: string;
  args: ToolArguments;
  session: AttachedSession;
  signal?: AbortSignal;
}

export const isMcpAdminTool = (name: string): boolean => MCP_ADMIN_TOOL_NAMES.has(name);

export async function handleMcpAdminTool({ name, args, session }: McpAdminCall): Promise<unknown> {
  if (name === 'page_devices') {
    const state = await session.extensions.call('admission.state', []);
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
    const result = await session.extensions.call('admission.access', [(args.access ?? null) as ExtensionArgs<'admission.access'>[0]]);
    const guests = 'guests' in result ? result.guests : undefined;
    return { page: args.page, access: result.access, openRole: result.openRole, signedInRole: result.signedInRole, ...(guests !== undefined ? { guests } : {}) };
  }
  if (name === 'page_guests') {
    const input = args.topics !== undefined || args.limits !== undefined
      ? ({ ...(args.topics !== undefined ? { topics: args.topics } : {}), ...(args.limits !== undefined ? { limits: args.limits } : {}) } as ExtensionArgs<'admission.guests'>[0])
      : null;
    const { guests } = await session.extensions.call('admission.guests', [input]);
    return { page: args.page, guests };
  }
  if (name === 'page_retention') {
    const input = args.keep === undefined
      ? null
      : ({ keep: args.keep, ...(args.minAgeDays !== undefined ? { minAgeDays: args.minAgeDays } : {}), ...(args.minEntries !== undefined ? { minEntries: args.minEntries } : {}) } as ExtensionArgs<'admission.history'>[0]);
    const { history } = await session.extensions.call('admission.history', [input]);
    return { page: args.page, history };
  }
  if (name === 'page_moderate') {
    const out: Record<string, unknown> = { page: args.page };
    if (args.ban !== undefined) Object.assign(out, await session.extensions.call('admission.ban', [{ subject: args.ban as string, banned: args.lift !== true }]));
    if (args.withdraw !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [args.withdraw as ExtensionArgs<'admission.withdraw'>[0]]));
    if (args.withdrawBy !== undefined) Object.assign(out, await session.extensions.call('admission.withdraw', [{ by: args.withdrawBy as string }]));
    if (args.ban === undefined && args.withdraw === undefined && args.withdrawBy === undefined) Object.assign(out, await session.extensions.call('admission.ban', [null]));
    delete out.state;
    return out;
  }
  if (name === 'device_approve') {
    const role = args.role === 'admin' ? { writer: true, administrator: true } : args.role === 'writer' ? { writer: true } : args.role === 'reader' ? { writer: false } : {};
    const target = (args.principalId ?? args.publicKey) as string;
    return session.extensions.call('admission.approve', [target, role]);
  }
  if (name === 'device_remove') return session.extensions.call('admission.remove', [(args.principalId ?? args.publicKey) as string]);
  if (name === 'account_remove') return session.extensions.call('admission.removeAccount', [args.accountId as string]);
  if (name === 'account_let_back_in') return session.extensions.call('admission.letBackIn', [args.accountId as string, (args.role ?? 'writer') as ExtensionArgs<'admission.letBackIn'>[1]]);
  if (name === 'reducers_inspect') {
    const { logBindings } = await import('./reducer-publish.ts');
    const { sealed, topics } = await logBindings(session);
    return {
      page: args.page,
      sealed,
      programs: Object.fromEntries(
        Object.entries(topics as Record<string, { programHash?: unknown }>).map(([topic, b]) => [topic, b.programHash]),
      ),
    };
  }
  throw Object.assign(new Error(`Unknown admin MCP tool: ${name}`), { code: 'unknown_tool' });
}
