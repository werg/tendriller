/**
 * `wait_for_messages({ page })`: wait for a person on any page the linked account owns, with no
 * per-page connection. An agent that made a page with its own workspace needs a wake, not a second
 * participant: the hosted connection says that somebody wrote, and the workspace that holds the
 * page's keys reads and answers it.
 *
 * What the grant learns is what `list_pages` already dates: that a person was active, now on time.
 * No content, author or topic crosses, no key is wrapped to the grant, and it never becomes a page
 * agent. A page in paranoid mode refuses it like every other hosted call. The wait is authorised by
 * ownership at every poll, so a page that changes hands or a revoked grant ends it.
 */
import { HttpError } from './http';
import { canConsumeMcpCall, getAccountEntitlements, quotaError, recordAccountUsage } from './billing/entitlements';
import { cancelOwnerWait, checkOwnerWait, startOwnerWait, waitForMessagesLongPoll, WAIT_CANCEL_METHOD, WAIT_CHECK_METHOD, WAIT_TOOL } from './mcp-wait';
import { formatOwnedWaitText } from '../../contract/agent-listen.mjs';
import type { Env } from './env';
import type { Tendril } from './tendril';

/** Seeing which pages exist and following one are the same permission; reading one is not needed. */
export const OWNED_WAIT_SCOPE = 'tendrils:list';
const METHODS: ReadonlySet<string> = new Set([WAIT_TOOL, WAIT_CHECK_METHOD, WAIT_CANCEL_METHOD]);

export interface OwnedPage { id: string; state: string; applicationId: string | null }

/** The account's own page, and the application it is connected as when this grant also takes part in it. */
export async function ownedPage(env: Env, account: string, grant: string, page: string): Promise<OwnedPage | null> {
  const row = await env.ACCOUNTS.prepare(`SELECT t.id, t.state, c.application_id FROM tendrils t
    LEFT JOIN mcp_connections c ON c.page_id=t.id AND c.grant_id=?3 AND c.account_id=?2 WHERE t.id=?1 AND t.owner_account=?2`)
    .bind(page, account, grant).first<{ id: string; state: string; application_id: string | null }>();
  return row && { id: row.id, state: row.state, applicationId: row.application_id };
}

/** Whether a page request is this content-free wait (the gateway marks it; no other method can be). */
export const isOwnedWait = (method: string, params: Record<string, unknown>): boolean => params.owned === true && METHODS.has(method);

/** The page's side. The caller has checked the page's owner, its paranoid mode and the live grant. */
export async function ownedWaitRequest(t: Tendril, account: string, method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  if (method === WAIT_CHECK_METHOD) return checkOwnerWait(t, params);
  if (method === WAIT_CANCEL_METHOD) return cancelOwnerWait(t, params);
  const at = t.now(), ent = await getAccountEntitlements(t.env, account, at);
  if (!canConsumeMcpCall(ent).allowed) {
    throw quotaError({
      env: t.env, status: 429, quota: 'mcp_calls', plan: ent.plan, used: ent.usage.mcpCalls, limit: ent.quotas.mcpCallsPerMonth ?? 0,
      resetsAt: ent.usage.resetsAt, message: `Monthly hosted MCP call allowance reached (${ent.usage.mcpCalls} on ${ent.plan}).`,
      localAlternative: 'Listen from the workspace instead: `tendril listen <slug>` uses no hosted MCP calls.',
    });
  }
  t.ctx.waitUntil(recordAccountUsage(t.env, account, { mcpCalls: 1 }, at, { mcpComplimentary: Boolean(ent.premiumGrant) }));
  return params.longPoll === true ? waitForMessagesLongPoll(t, params, signal) : startOwnerWait(t, params);
}

export function requireOwnedPage(page: OwnedPage | null): asserts page is OwnedPage {
  if (!page) throw new HttpError(404, 'page_not_owned', 'The linked account owns no such page. A page made by an unclaimed agent joins the account when its owner first signs in on it; list_pages shows the pages to choose from.');
  if (page.state !== 'active') throw new HttpError(409, 'page_archived', `That page is archived. Restore it and call ${WAIT_TOOL} again.`);
}

/** A tool result: that somebody wrote (or not yet), the cursor to go on from, and who can read it. */
export function ownedWaitResult(status: 'activity' | 'timeout', page: { pageId: string; name?: string }, after: string, elapsedSeconds = 0) {
  return {
    content: [{ type: 'text', text: formatOwnedWaitText({ status, pageId: page.pageId, name: page.name ?? '', after, elapsedSeconds }) }],
    structuredContent: { status, pageId: page.pageId, ownerWrote: status === 'activity', access: 'activity-only', after,
      ...(status === 'timeout' ? { timedOut: true, elapsedSeconds } : {}) },
    isError: false,
  };
}
