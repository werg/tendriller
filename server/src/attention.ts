// Attention: someone in a page's conversation needs a person (an ask for people, a mention, a
// reply). The sender's device or agent names the kind and the addressed accounts; the host never
// sees the message. It sends a content-free Web Push to those accounts' subscriptions on this page
// and keeps a per-account "Needs you" row for Home, cleared when the person opens the conversation.
import type { Env } from './env';
import type { Tendril } from './tendril';
import { pageOriginForLabel } from './urls';
import { HttpError } from './http';
import { sendPushNotification, vapidConfig } from './push';

export type AttentionKind = 'ask' | 'mention' | 'reply';
const KINDS: readonly AttentionKind[] = ['ask', 'mention', 'reply'];
const BODY: Record<AttentionKind, string> = {
  ask: 'Someone is asking for your decision.',
  mention: 'You were mentioned.',
  reply: 'You have a reply.',
};
const MAX_RECIPIENTS = 50;

/** The page's people by account: its owner and approved guests. */
export function pagePeople(t: Tendril): string[] {
  const owner = t.db.get<string | null>('owner_account', null);
  const guests = t.db.all<{ account_id: string }>('SELECT DISTINCT account_id FROM guest_accounts WHERE approved = 1');
  return [...new Set([owner, ...guests.map(g => g.account_id)].filter((v): v is string => Boolean(v)))];
}

/**
 * Tell the addressed people that something needs them. `to` names accounts (a mention or a reply);
 * without it an ask reaches every person on the page. The sender is never told about itself.
 */
export async function sendAttention(t: Tendril, sender: string | null, raw: unknown): Promise<{ notified: number; pushed: number }> {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const kind = body?.kind as AttentionKind;
  if (!KINDS.includes(kind)) throw new HttpError(400, 'bad_request', 'kind must be ask, mention or reply');
  const people = pagePeople(t);
  let to: string[];
  if (body?.to === undefined) {
    if (kind !== 'ask') throw new HttpError(400, 'bad_request', 'A mention or reply names its accounts in `to`.');
    to = people;
  } else {
    if (!Array.isArray(body.to) || body.to.length > MAX_RECIPIENTS || body.to.some(id => typeof id !== 'string')) {
      throw new HttpError(400, 'bad_request', `to must list up to ${MAX_RECIPIENTS} accounts`);
    }
    to = (body.to as string[]).filter(id => people.includes(id));
  }
  to = [...new Set(to)].filter(id => id !== sender);
  if (!to.length) return { notified: 0, pushed: 0 };
  const now = t.now();
  await t.env.ACCOUNTS.batch(to.map(accountId => t.env.ACCOUNTS.prepare(
    `INSERT INTO account_attention(account_id, page_id, kind, count, updated_at) VALUES(?, ?, ?, 1, ?)
     ON CONFLICT(account_id, page_id) DO UPDATE SET kind = CASE WHEN account_attention.kind = 'ask' THEN 'ask' ELSE excluded.kind END,
       count = account_attention.count + 1, updated_at = excluded.updated_at`,
  ).bind(accountId, t.tid, kind, now))).catch(() => {});
  let pushed = 0;
  if (vapidConfig(t.env)) {
    try {
      const result = await sendPushNotification(t, { title: t.db.get('name', 'Tendril'), body: BODY[kind], tag: `attention-${kind}` }, fetch, { accounts: to });
      pushed = result.sent;
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 429) throw error;
    }
  }
  return { notified: to.length, pushed };
}

/** The person opened this page's conversation: what waited for them here is seen. */
export async function clearAttention(t: Tendril, accountId: string): Promise<void> {
  await t.env.ACCOUNTS.prepare('DELETE FROM account_attention WHERE account_id = ? AND page_id = ?').bind(accountId, t.tid).run();
}

export interface AttentionEntry { page_id: string; name: string | null; url: string; kind: AttentionKind; count: number; updated_at: number }

/** "Needs you" on Home: the pages where something waits for this account, newest first. */
export async function listAttention(env: Env, accountId: string): Promise<AttentionEntry[]> {
  const rows = await env.ACCOUNTS.prepare(
    `SELECT a.page_id, t.name, s.subdomain, a.kind, a.count, a.updated_at FROM account_attention a
     JOIN tendrils t ON t.id = a.page_id LEFT JOIN page_subdomains s ON s.tendril_id = a.page_id
     WHERE a.account_id = ? ORDER BY a.updated_at DESC LIMIT 50`,
  ).bind(accountId).all<{ page_id: string; name: string | null; subdomain: string | null; kind: AttentionKind; count: number; updated_at: number }>();
  return (rows.results ?? []).map(({ subdomain, ...row }) => ({ ...row, url: `${pageOriginForLabel(env, subdomain || row.page_id)}/` }));
}
