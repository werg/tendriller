import { parseJsonObject } from '../../../contract/json.ts';
import type { Env } from '../env';

export const releaseOwner = { provider: 'github', subject: '603348', label: 'GitHub @werg' } as const;

export function requiredIdentity(action: string) {
  return action === 'team.releases' ? releaseOwner : null;
}

export async function identityForReview(env: Env, account: string, destination: string) {
  const match = /^\/review-agent\/([a-f0-9-]{36})$/.exec(destination);
  if (!match) return null;
  const row = await env.ACCOUNTS.prepare(
    "SELECT intent FROM agent_actions WHERE id=? AND account_id=? AND state='pending' AND expires>?",
  ).bind(match[1], account, Date.now()).first<{intent: string}>();
  if (!row) return 'unavailable';
  const intent = parseJsonObject(row.intent, 'action intent');
  return requiredIdentity(typeof intent.action === 'string' ? intent.action : '') ?? 'unavailable';
}

export async function missingIdentity(env: Env, account: string, action: string) {
  const identity = requiredIdentity(action);
  if (!identity) return null;
  const linked = await env.ACCOUNTS.prepare('SELECT 1 FROM identities WHERE account_id=? AND provider=? AND subject=?')
    .bind(account, identity.provider, identity.subject).first();
  return linked ? null : identity;
}
