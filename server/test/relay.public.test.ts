// The relay and the gateway (docs/RELAY.md) with the service's real router, accounts database and page logs. The envelope and the path are
// tested where they come from, in Chronolog's packages/relay.
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { mldsa65PublicKeyFromSeedSync, verifyMLDSA65 } from '@chronolog/peer-session/signing';
import '../src/quickjs';
import { digest } from '../../contract/relay/bytes.ts';
import { createRelayClient, type RelayClient } from '../../contract/relay/client.ts';
import { epochAt } from '../../contract/relay/epoch.ts';
import { defaultPath } from '../../contract/relay/path.ts';
import type { Transport } from '../../contract/relay/wire.ts';
import type { Env } from '../src/env';
import { RELAY_GATEWAY_PATH, relayGateway, tendRelayGateway } from '../src/relay/gateway';
import { relayOf, type RelayEnv } from '../src/relay/worker';
import { route } from '../src/router';
import { create, req } from './helpers';

const SERVICE = 'https://tendriller.dev', RELAY = 'https://relay.tendriller.dev/', PERSON = '203.0.113.77';
const hexOf = (bytes: Uint8Array) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
/** workerd refuses what only a browser knows. */
const plainInit = (init: RequestInit): RequestInit => {
  const { credentials: _credentials, referrerPolicy: _referrer, cache: _cache, ...rest } = init as RequestInit & { credentials?: string; referrerPolicy?: string };
  return rest;
};

async function deployment() {
  const seed = crypto.getRandomValues(new Uint8Array(32)), service: Env = { ...env, RELAY_GATEWAY_KEY: hexOf(seed) };
  const signer = await digest(mldsa65PublicKeyFromSeedSync(seed)), atGateway: Request[] = [], atLog: Request[] = [], counted: string[] = [];
  const serve = (request: Request) => relayGateway(request, service, inner => { atLog.push(inner.clone()); return route(inner, service); });
  const relay = relayOf({
    SERVICE: { fetch: async (url: string, init: RequestInit) => { const request = new Request(url, init); atGateway.push(request.clone()); return serve(request); } } as unknown as Fetcher,
    RELAY_RATE: { limit: async ({ key }: { key: string }) => { counted.push(key); return { success: true }; } } as RateLimit,
    RELAY_TAG_SECRET: hexOf(crypto.getRandomValues(new Uint8Array(32))), SERVICE_GATEWAY: SERVICE + RELAY_GATEWAY_PATH,
  });
  const transport: Transport = (url, init) => {
    const headers = new Headers(init.headers);
    headers.set('CF-Connecting-IP', PERSON);
    return relay(new Request(url, { ...plainInit(init), headers }));
  };
  const relays = [{ id: 'tendriller', operator: 'Tendriller', url: RELAY }];
  const client: RelayClient = createRelayClient({
    service: { operator: 'Tendriller', url: SERVICE + RELAY_GATEWAY_PATH, signer }, relays, path: defaultPath(relays), verify: verifyMLDSA65, fetch: transport,
  });
  return { service, signer, serve, client, atGateway, atLog, counted };
}

it("reads a page's log over the relay, and neither the gateway nor the log gets the address", async () => {
  const h = await create(), { client, atGateway, atLog, counted } = await deployment();
  const direct = connectLogService(`${SERVICE}/api/agent/pages/${h.id}/log`, { signals: false, fetch: (url, init) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${h.token}`);
    return req(url, { ...plainInit(init), headers, anonymous: true });
  } });
  const { logId } = await createLog(direct, { creator: createLogIdentity(), creatorAccountId: `agent:${h.agent.id}` });

  const relayed = connectLogService(new URL('_tendril/log', h.page_url).href, { signals: false, fetch: (url, init) => client.fetch(url, plainInit(init)) });
  expect((await relayed.genesisOf(logId))?.logId).toBe(logId);
  expect(atLog.length).toBeGreaterThan(0);
  for (const request of [...atGateway, ...atLog]) {
    const said = JSON.stringify([...request.headers]);
    expect(said).not.toContain(PERSON);
    expect(said).not.toMatch(/cookie|authorization|cf-connecting-ip/iu);
  }
  // The page is named in the sealed part alone, and the limit counts a name of the address
  for (const request of atGateway) expect(request.url + await request.text()).not.toContain(h.id);
  expect(new Set(counted).size).toBe(1);
  expect(counted[0]).not.toContain(PERSON);
});

it("answers for page logs alone: no sign-in, no account and no page content", async () => {
  const h = await create(), { client, atLog } = await deployment();
  for (const url of [`${SERVICE}/api/readiness`, `${SERVICE}/admin`, h.page_url, new URL('_tendril/auth/session?code=x', h.page_url).href, SERVICE + RELAY_GATEWAY_PATH]) {
    await expect(client.fetch(url)).rejects.toMatchObject({ code: 'RELAY_TARGET_REFUSED', sent: 'no' });
  }
  await expect(client.fetch(new URL('_tendril/log/capabilities', h.page_url), { headers: { authorization: 'Bearer x' } })).rejects.toMatchObject({ code: 'RELAY_HEADER_REFUSED' });
  expect(atLog).toEqual([]);
});

it('opens a request once, also where another instance gets the second copy', async () => {
  const h = await create(), { client, atGateway, atLog, serve } = await deployment();
  const before = await env.ACCOUNTS.prepare('SELECT count(*) AS n FROM relay_gateway_seen').first<{ n: number }>();
  expect((await client.fetch(new URL('_tendril/log/capabilities', h.page_url))).status).toBe(200);
  const sent = atGateway.find(request => request.method === 'POST')!;
  expect((await serve(sent.clone())).status).toBe(200); // the refusal is sealed
  expect(atLog).toHaveLength(1);
  expect((await env.ACCOUNTS.prepare('SELECT count(*) AS n FROM relay_gateway_seen').first<{ n: number }>())!.n).toBe(before!.n + 1);
});

it("keeps the day's keys sealed, makes tomorrow's ahead, and deletes what is over", async () => {
  const { service, signer } = await deployment(), today = epochAt(Date.now());
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO relay_gateway_keys (signer, epoch, sealed) VALUES (?, ?, ?)').bind('an earlier one', today - 2, new Uint8Array(3)),
    env.ACCOUNTS.prepare('INSERT INTO relay_gateway_seen (id, until) VALUES (?, ?)').bind('old', 1),
  ]);
  await tendRelayGateway(service);
  const rows = (await env.ACCOUNTS.prepare('SELECT signer, epoch, length(sealed) AS size FROM relay_gateway_keys WHERE signer = ? OR epoch < ?').bind(signer, today - 1).all<{ signer: string; epoch: number; size: number }>()).results;
  // ML-KEM seed, signing key, signature and public key, with AES-GCM's nonce and tag
  expect(rows).toEqual([{ signer, epoch: today + 1, size: 64 + 1952 + 3309 + 1184 + 28 }]);
  expect(await env.ACCOUNTS.prepare("SELECT id FROM relay_gateway_seen WHERE id = 'old'").first()).toBeNull();
});

it('is not there without its secrets', async () => {
  expect((await route(new Request(`${SERVICE}${RELAY_GATEWAY_PATH}?keys=${epochAt(Date.now())}`), env as Env)).status).toBe(404);
  expect((await relayOf({} as RelayEnv)(new Request(RELAY))).status).toBe(503);
});
