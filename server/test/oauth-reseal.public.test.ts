import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import type { Env } from '../src/env';
import { resolveProvider } from '../src/oauth-outbound/providers';
import { sealHostConfigSecret, unsealHostConfigSecret } from '../src/oauth-outbound/crypto';
import { checkSealingKey, countPlaintextSecrets, resealPlaintextSecrets, restorePlaintextSecrets } from '../src/oauth-outbound/reseal';
import { route } from '../src/router';
import { BASE } from './helpers';

const e = env as Env;

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))), b => b.toString(16).padStart(2, '0')).join('');
}

/** An account with a custom provider and a webhook-enabled connection, both secrets stored as an older Worker without a key stored them. */
async function plaintextRows() {
  const account = crypto.randomUUID(), now = Date.now();
  const slug = `legacy${crypto.randomUUID().slice(0, 8)}`;
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  const connection = `oc_${Array.from(crypto.getRandomValues(new Uint8Array(26)), b => alphabet[b % 32]).join('')}`;
  await e.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(account, now, `${account}@example.test`).run();
  await e.ACCOUNTS.prepare(`INSERT INTO oauth_custom_providers (id, account_id, slug, name, authorize_url, token_url, client_id, client_secret, allowed_hosts, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(`cp_${slug}`, account, slug, slug, 'https://auth.example.org/authorize', 'https://auth.example.org/token',
    'client', 'legacy-client-secret', '["api.example.org"]', now).run();
  await e.ACCOUNTS.prepare(`INSERT INTO outbound_connections (id, account_id, provider, tier, webhook_secret_hash, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(connection, account, `custom:${slug}`, 'host-brokered', 'hmac:legacy-webhook-secret-0123', now, now).run();
  return { account, slug, connection };
}

async function webhook(connection: string, secret: string) {
  const body = JSON.stringify({ event: 'issue.created' });
  return route(new Request(`${BASE}/api/webhooks/connections/${connection}`, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': `sha256=${await hmacHex(secret, body)}` },
  }), e);
}

it('re-seals plaintext OAuth config secrets with the Worker key, which the Worker then reads; a second run writes nothing', async () => {
  const { account, slug, connection } = await plaintextRows();
  expect((await countPlaintextSecrets(e.ACCOUNTS)).customProviderClientSecrets).toBeGreaterThanOrEqual(1);
  const journal: { table: string; id: string }[] = [];
  const report = await resealPlaintextSecrets(e.ACCOUNTS, e, { onSealed: entry => { journal.push(entry); } });
  expect(report.after).toEqual({ customProviderClientSecrets: 0, webhookHmacSecrets: 0 });
  expect(journal).toEqual(expect.arrayContaining([{ table: 'oauth_custom_providers', id: `cp_${slug}` }, { table: 'outbound_connections', id: connection }]));
  const stored = await e.ACCOUNTS.prepare('SELECT client_secret FROM oauth_custom_providers WHERE id = ?').bind(`cp_${slug}`).first<{ client_secret: string }>();
  expect(stored?.client_secret).toMatch(/^enc:v1:/);
  // Read back through the Worker's own paths
  expect((await resolveProvider(e, account, `custom:${slug}`)).clientSecret).toBe('legacy-client-secret');
  expect((await webhook(connection, 'legacy-webhook-secret-0123')).status).toBe(202);
  expect(await checkSealingKey(e.ACCOUNTS, e)).toBe('matches');
  const again = await resealPlaintextSecrets(e.ACCOUNTS, e);
  expect(again.sealed).toEqual({ customProviderClientSecrets: 0, webhookHmacSecrets: 0 });
  // A rollback puts exactly the journal's rows back as they were
  expect(await restorePlaintextSecrets(e.ACCOUNTS, e, journal.filter(entry => entry.id === `cp_${slug}` || entry.id === connection))).toBe(2);
  const restored = await e.ACCOUNTS.prepare('SELECT webhook_secret_hash FROM outbound_connections WHERE id = ?').bind(connection).first<{ webhook_secret_hash: string }>();
  expect(restored?.webhook_secret_hash).toBe('hmac:legacy-webhook-secret-0123');
  await resealPlaintextSecrets(e.ACCOUNTS, e);
});

it('refuses a plaintext OAuth config secret instead of using it, and a key that is not the Worker key', async () => {
  const { account, slug, connection } = await plaintextRows();
  await expect(resolveProvider(e, account, `custom:${slug}`)).rejects.toMatchObject({ code: 'config_secret_unsealed' });
  expect((await webhook(connection, 'legacy-webhook-secret-0123')).status).toBe(500);
  await expect(unsealHostConfigSecret(e, 'legacy-client-secret', `custom-provider:${account}:${slug}`)).rejects.toMatchObject({ code: 'config_secret_unsealed' });
  // Without a key there is nothing to seal with: the secret is refused, never stored as given
  await expect(sealHostConfigSecret({}, 'secret', 'context')).rejects.toMatchObject({ code: 'config_key_missing' });
  await resealPlaintextSecrets(e.ACCOUNTS, e);
  await expect(checkSealingKey(e.ACCOUNTS, { OAUTH_CONFIG_KEY: 'not-the-worker-key' })).rejects.toMatchObject({ code: 'SEALING_KEY_MISMATCH' });
});
