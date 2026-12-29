// Letting the account's connected assistants (hosted MCP connections, `mcp:<grant>` on a page's log)
// in on a page with nobody opening it. The host says which may use a page
// (server/src/assistant-access.ts); giving them a role on the page's log takes a device that governs
// it. A page does that itself whenever its owner opens it (session/log-page.ts `syncAgentRoles`).
// For the pages nobody opens, Home does it as their keyring (session/log-home.ts
// `homeAssistants.letIn`), once after an assistant was connected or given more.
import { givesPublishing, publishingRights, PUBLISHING_ROLE } from '../contract/assistant-publishing.ts';
import { PAGE, accountSubject, grantsTo, registersOf } from './log-grants.ts';
import type { AuthorityAssertion } from '@chronolog/peer-session/log-service';
import type { LogApplicationSession } from './log-primitives.ts';

/** The page's agents and connected assistants, as a key group declared for `agents` names them. */
export const AGENTS_GROUP = 'grp:agents';
const HOSTED_ACCOUNT = /^mcp:/u;

/** `publishes`: it may publish the page too (contract/assistant-publishing.ts). */
export interface WaitingAssistant { readonly accountId: string; readonly role: 'writer' | 'reader'; readonly publishes?: boolean }
/** `grants`: the assistants Home has yet to look at, as things were at `at`; `next`: where the pages go on, if they do. */
export interface AssistantsAnswer {
  readonly at?: number;
  readonly grants?: readonly string[];
  readonly pages?: readonly { readonly id: string; readonly accounts: readonly WaitingAssistant[] }[];
  readonly next?: string | null;
}
export type AssistantsRoute = (input: { readonly after: string } | { readonly grants: readonly string[]; readonly at: number }) => Promise<AssistantsAnswer>;

/** What gives those of `assistants` that publish the right to on this page, where they lack it. */
export function publishingGrants(app: LogApplicationSession, assistants: readonly WaitingAssistant[]): AuthorityAssertion[] {
  const regs = registersOf(app);
  if (regs === null || !givesPublishing(regs)) return [];
  return assistants.filter(({ accountId, role, publishes }) => publishes === true && role === 'writer' && HOSTED_ACCOUNT.test(accountId)).flatMap(({ accountId }) =>
    publishingRights(regs, accountSubject(accountId)).lacking.map(target => ({ relation: 'grant' as const, subject: accountSubject(accountId), role: PUBLISHING_ROLE, target })));
}

/** Give each of `assistants` its role on this page, taking nobody else's away. Answers how many it let in. */
export async function letAssistantsIn(app: LogApplicationSession, assistants: readonly WaitingAssistant[]): Promise<number> {
  const regs = registersOf(app);
  const grouped = new Set([...(regs?.groupMembers.values() ?? [])].filter(m => m.group === AGENTS_GROUP).map(m => m.member));
  const assertions: AuthorityAssertion[] = [];
  let letIn = 0;
  for (const { accountId, role } of assistants) {
    if (!HOSTED_ACCOUNT.test(accountId) || (role !== 'writer' && role !== 'reader')) continue;
    const subject = accountSubject(accountId);
    if (grantsTo(regs, subject).length > 0) continue;
    assertions.push({ relation: 'grant', subject, role, target: PAGE });
    if (!grouped.has(subject)) assertions.push({ relation: 'group_member', group: AGENTS_GROUP, member: subject });
    letIn += 1;
  }
  assertions.push(...publishingGrants(app, assistants));
  if (assertions.length === 0) return 0;
  const res = await app.session.submitAuthority(assertions);
  if (res.ok !== true) throw Object.assign(Error(`Letting an assistant in was refused: ${res.code}`), { code: res.code, assertions });
  return letIn;
}

/** The account's assistants and the pages where they wait (`_tendril/account/assistants` of its Home). */
export function assistantsRoute(base: string | URL, fetcher: typeof globalThis.fetch = globalThis.fetch): AssistantsRoute {
  return async input => {
    const url = new URL('_tendril/account/assistants', base);
    if ('after' in input) url.searchParams.set('after', input.after);
    const response = await fetcher(url, 'after' in input
      ? { credentials: 'same-origin', cache: 'no-store' }
      : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    const data = await response.json().catch(() => ({})) as AssistantsAnswer & { error?: { message?: string; code?: string } };
    if (!response.ok) throw Object.assign(Error(data.error?.message || `Asking which assistants wait failed (${response.status})`), { code: data.error?.code ?? 'assistants' });
    return data;
  };
}
