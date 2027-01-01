/**
 * The gateway of Tendriller's page logs (docs/RELAY.md): opens what a relay passed on, and asks the log's ordinary routes. The request it
 * asks with is made from the sealed message alone. It has no address, no cookie and no account, and nothing here logs one.
 */
import { mldsa65PublicKeyFromSeedSync, signMLDSA65Sync } from '@chronolog/peer-session/signing';
import { digest } from '../../../contract/relay/bytes.ts';
import { createGateway } from '../../../contract/relay/gateway.ts';
import { GatewayKeys, type KeyStore } from '../../../contract/relay/keys.ts';
import type { ReplayGuard } from '../../../contract/relay/limits.ts';
import type { Handler } from '../../../contract/relay/wire.ts';
import { RELAY_GATEWAY_PATH } from '../../../contract/relay-deployments.ts';
import type { Env } from '../env';
import { errorResponse } from '../http';
import { publicBase } from '../urls';

export { RELAY_GATEWAY_PATH };
const SEED = /^[0-9a-f]{64}$/u;
/** The log's calls of any page, keyed addresses too. Sign-in, accounts, management and page content are not reached this way. */
const LOG_CALL = /^(?:\/s\/[A-Za-z0-9_-]{1,64})?\/_tendril\/log\/[A-Za-z][A-Za-z0-9_-]{0,63}$/u;

const bytesOf = (hex: string): Uint8Array<ArrayBuffer> => Uint8Array.from(hex.match(/../gu) ?? [], pair => parseInt(pair, 16));

/** What the accounts database keeps of a day's key opens only with the Worker secret, so neither alone opens a request. */
function keyStore(db: D1Database, signer: string, seed: Uint8Array<ArrayBuffer>): KeyStore {
  const sealing = async (epoch: number): Promise<CryptoKey> => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode(`tendriller/relay-gateway-key/v1 ${epoch}`) },
    await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveKey']), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const get = async (epoch: number): Promise<Uint8Array | null> => {
    const row = await db.prepare('SELECT sealed FROM relay_gateway_keys WHERE signer = ? AND epoch = ?').bind(signer, epoch).first<{ sealed: ArrayBuffer | number[] }>();
    if (!row) return null;
    const kept = new Uint8Array(row.sealed);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: kept.slice(0, 12) }, await sealing(epoch), kept.slice(12)));
  };
  return {
    get,
    async putIfAbsent(epoch, value) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await sealing(epoch), Uint8Array.from(value)));
      const sealed = new Uint8Array(iv.length + body.length);
      sealed.set(iv); sealed.set(body, iv.length);
      await db.prepare('INSERT INTO relay_gateway_keys (signer, epoch, sealed) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').bind(signer, epoch, sealed).run();
      const stands = await get(epoch);
      if (!stands) throw new Error('relay_gateway_key_not_kept');
      return stands;
    },
    // Those of an earlier signing key too
    async deleteBefore(epoch) { await db.prepare('DELETE FROM relay_gateway_keys WHERE epoch < ?').bind(epoch).run(); },
  };
}

const replayGuard = (db: D1Database): ReplayGuard => ({
  claim: async (id, until) => (await db.prepare('INSERT INTO relay_gateway_seen (id, until) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(id, until).run()).meta.changes === 1,
});

let held: { readonly secret: string; readonly base: string; readonly keys: GatewayKeys } | undefined;
/** One for the isolate. Null where the secret is not set. */
async function gatewayKeys(env: Env): Promise<GatewayKeys | null> {
  const secret = env.RELAY_GATEWAY_KEY?.trim() ?? '', base = publicBase(env);
  if (!SEED.test(secret)) return null;
  if (held?.secret === secret && held.base === base) return held.keys;
  const seed = bytesOf(secret), publicKey = mldsa65PublicKeyFromSeedSync(seed), signer = await digest(publicKey);
  const keys = new GatewayKeys({
    gateway: base + RELAY_GATEWAY_PATH, signer: { publicKey, sign: message => signMLDSA65Sync(seed, message, publicKey) }, store: keyStore(env.ACCOUNTS, signer, seed),
  });
  held = { secret, base, keys };
  return keys;
}

/** An answer from this isolate's own cache can still be compressed (log-edge.ts `readLogAnswer`), and the client would not know. */
async function plain(response: Response): Promise<Response> {
  if (response.headers.get('Content-Encoding') !== 'gzip') return response;
  const bytes = new Uint8Array(await response.arrayBuffer()), headers = new Headers(response.headers);
  headers.delete('Content-Encoding'); headers.delete('Content-Length');
  const isPacked = bytes[0] === 0x1f && bytes[1] === 0x8b;
  return new Response(isPacked ? new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')) : bytes, { status: response.status, headers });
}

/** `route`: the service's own router. */
export async function relayGateway(request: Request, env: Env, route: Handler): Promise<Response> {
  const keys = await gatewayKeys(env);
  if (!keys) return errorResponse(404, 'not_found', 'This service has no relay gateway');
  const { protocol } = new URL(publicBase(env));
  return createGateway({
    keys, replay: replayGuard(env.ACCOUNTS),
    serves: url => url.protocol === protocol && LOG_CALL.test(url.pathname),
    target: async inner => plain(await route(inner)),
  })(request);
}

/** Makes tomorrow's key, and deletes what is over. From the cron, as a gateway that nobody asks would keep it. */
export async function tendRelayGateway(env: Env, now = Date.now()): Promise<void> {
  await env.ACCOUNTS.prepare('DELETE FROM relay_gateway_seen WHERE until <= ?').bind(now).run();
  await (await gatewayKeys(env))?.tend();
}
