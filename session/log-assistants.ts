// Letting the account's connected assistants (hosted MCP connections, `mcp:<grant>` on a page's log)
// in on a page with nobody opening it. The host says which may use a page
// (server/src/assistant-access.ts); giving them a role on the page's log takes a device that governs
// it. A page does that itself whenever its owner opens it (session/log-page.ts `syncAgentRoles`).
// For the pages nobody opens, Home does it as their keyring (session/log-home.ts
// `homeAssistants.letIn`), once after an assistant was connected or given more.
import { givesPublishing, publishingRights, publishingRole } from '../contract/assistant-publishing.ts';
import { bindReleasesForPublishers } from '../contract/private-publication.ts';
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

const refused = (what: string, res: { readonly code?: string }, assertions: readonly AuthorityAssertion[]): Error => Object.assign(Error(`${what} was refused: ${res.code}`), { code: res.code, assertions });

/**
 * What gives those of `assistants` that publish the right to on this page, where they lack it. A page's
 * first such assistant has its log declare that right, and its releases take it, before anybody holds it.
 */
export async function publishingGrants(app: LogApplicationSession, assistants: readonly WaitingAssistant[]): Promise<AuthorityAssertion[]> {
  const regs = registersOf(app);
  if (regs === null || !givesPublishing(regs)) return [];
  const grants = assistants.filter(({ accountId, role, publishes }) => publishes === true && role === 'writer' && HOSTED_ACCOUNT.test(accountId)).flatMap(({ accountId }) =>
    publishingRights(regs, accountSubject(accountId)).lacking.map(right => ({ relation: 'grant' as const, subject: accountSubject(accountId), ...right })));
  if (grants.length === 0) return [];
  const first = publishingRole(regs);
  if (first.length > 0) {
    const res = await app.session.submitAuthority(first);
    if (res.ok !== true) throw refused('Letting assistants publish', res, first);
  }
  await bindReleasesForPublishers(app);
  return grants;
}

/**
 * Say of the devices of assistants that publish that they are theirs: until a device that lets people in
 * does, one that came with the host's word alone reads and writes, and publishes nothing.
 */
export async function confirmPublishers(app: LogApplicationSession): Promise<void> {
  const regs = registersOf(app);
  if (regs === null || !givesPublishing(regs) || !app.can('admit')) return;
  for (const { accountId, principalHex } of app.members()) {
    if (!accountId || !HOSTED_ACCOUNT.test(accountId) || regs.settledJoins.get(principalHex) !== false) continue;
    if (publishingRights(regs, accountSubject(accountId)).held.length === 0) continue;
    // One that called before its account was let in asked to come in, and is in by now: that request goes first
    if (regs.joinRequests.has(principalHex)) await app.declineJoin(principalHex);
    await app.confirmDevice(principalHex);
  }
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
  assertions.push(...await publishingGrants(app, assistants));
  if (assertions.length > 0) {
    const res = await app.session.submitAuthority(assertions);
    if (res.ok !== true) throw refused('Letting an assistant in', res, assertions);
  }
  await confirmPublishers(app);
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
