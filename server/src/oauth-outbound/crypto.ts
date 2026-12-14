/**
 * Zero-plaintext-at-rest cryptography for Issue #136 outbound OAuth connections:
 * - Tier A (agent-held): mandatory ML-KEM-768 HPKE sealing to the agent's wrapKey.
 * - Tier B (host-brokered): AES-256-GCM wrapping under a client-held 256-bit connection secret `K_conn`
 *   (personal custody or Chronolog page custody); host never stores `K_conn` or plaintext tokens.
 * - Inbound webhooks: constant-time HMAC-SHA256 verification without decrypting OAuth tokens.
 */
import { base64url } from '../accounts/oauth-support';
import { bytesToHex, hexToBytes, unbase64url } from '../mcp-crypto';
import { sealKeyEnvelope, openKeyEnvelope } from '../../../contract/key-envelope.mjs';
import { HttpError } from '../http';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface OutboundTokenSet {
  access_token: string;
  refresh_token?: string | null;
  token_type?: string;
  scope?: string;
  expires_at?: number | null;
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/** Generate a fresh 32-byte connection wrap key (`K_conn`) encoded as base64url. */
export function generateConnectionKey(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function importAesKey(kConnBase64url: string, usage: ('encrypt' | 'decrypt')[]): Promise<CryptoKey> {
  let raw: Uint8Array;
  try { raw = unbase64url(kConnBase64url); }
  catch { throw new HttpError(400, 'invalid_connection_key', 'Connection wrap key must be 32 random bytes (base64url)'); }
  if (raw.byteLength !== 32) {
    throw new HttpError(400, 'invalid_connection_key', 'Connection wrap key must be 32 bytes');
  }
  return crypto.subtle.importKey('raw', asBuffer(raw), { name: 'AES-GCM', length: 256 }, false, usage);
}

/**
 * Tier B: Wrap OAuth tokens under client-held `K_conn` with bound AAD context.
 * Output is JSON string stored in `outbound_connections.wrapped_tokens`.
 */
export async function wrapConnectionTokens(
  kConnBase64url: string,
  tokens: OutboundTokenSet,
  aadContext: string,
): Promise<string> {
  const key = await importAesKey(kConnBase64url, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`tendriller-outbound-oauth-v1:${aadContext}`);
  const plaintext = encoder.encode(JSON.stringify(tokens));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(aad) },
    key,
    asBuffer(plaintext),
  ));
  return JSON.stringify({
    v: 1,
    alg: 'A256GCM',
    iv: base64url(iv),
    ct: base64url(ct),
  });
}

/** Tier B: Unwrap OAuth tokens strictly in RAM using caller-supplied `K_conn`. */
export async function unwrapConnectionTokens(
  kConnBase64url: string,
  wrappedJson: string,
  aadContext: string,
): Promise<OutboundTokenSet> {
  let env: { v?: unknown; alg?: unknown; iv?: unknown; ct?: unknown };
  try { env = JSON.parse(wrappedJson); }
  catch { throw new HttpError(500, 'wrapped_tokens_corrupt', 'Stored wrapped token envelope is invalid'); }
  if (env?.v !== 1 || env.alg !== 'A256GCM' || typeof env.iv !== 'string' || typeof env.ct !== 'string') {
    throw new HttpError(500, 'wrapped_tokens_corrupt', 'Unsupported wrapped token envelope');
  }
  const key = await importAesKey(kConnBase64url, ['decrypt']);
  const aad = encoder.encode(`tendriller-outbound-oauth-v1:${aadContext}`);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(unbase64url(env.iv)), additionalData: asBuffer(aad) },
      key,
      asBuffer(unbase64url(env.ct)),
    );
  } catch {
    throw new HttpError(403, 'connection_key_invalid', 'The supplied connection wrap key could not decrypt this connection.');
  }
  const parsed = JSON.parse(decoder.decode(plain)) as OutboundTokenSet;
  if (!parsed || typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new HttpError(500, 'wrapped_tokens_corrupt', 'Unwrapped token payload missing access_token');
  }
  return parsed;
}

/** Purpose-bound ML-KEM-768 HPKE handoff for outbound connection secrets. */
export async function sealMlKemPayload(recipientPublicKeyHex: string, payload: unknown, aadContext: string): Promise<string> {
  return JSON.stringify(await sealKeyEnvelope(recipientPublicKeyHex, payload, 'tendriller-agent-oauth/v1', aadContext));
}
export async function unsealMlKemPayload<T = unknown>(recipientPrivateKey: Uint8Array, recipientPublicKeyHex: string, sealedJson: string, aadContext: string): Promise<T> {
  try { return await openKeyEnvelope(recipientPrivateKey, recipientPublicKeyHex, sealedJson, 'tendriller-agent-oauth/v1', aadContext) as T; }
  catch { throw new HttpError(403, 'connection_key_invalid', 'This MCP grant cannot unseal the connection wrap key.'); }
}
export async function sealAgentTokens(agentWrapPublicKeyHex: string, tokens: OutboundTokenSet, aadContext: string): Promise<string> {
  return sealMlKemPayload(agentWrapPublicKeyHex, tokens, aadContext);
}

/** Constant-time byte comparison. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Verify an HMAC-SHA256 hex signature (supporting optional `sha256=` prefix). */
export async function verifyHmacSha256(secret: string, body: ArrayBuffer, signatureHeader: string): Promise<boolean> {
  const rawHex = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(rawHex)) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    asBuffer(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
  const provided = hexToBytes(rawHex);
  return constantTimeEqual(expected, provided);
}

export const HOST_SECRET_PREFIX = 'enc:v1:';
/** The Worker secrets a host config secret is sealed with: `OAUTH_CONFIG_KEY`, else `HOST_ATTESTATION_KEY`. */
export type HostSecretKeys = { OAUTH_CONFIG_KEY?: string; HOST_ATTESTATION_KEY?: string };

function hostKeyMaterial(env: HostSecretKeys): string {
  const material = env.OAUTH_CONFIG_KEY || env.HOST_ATTESTATION_KEY;
  if (!material) throw new HttpError(503, 'config_key_missing', 'OAUTH_CONFIG_KEY or HOST_ATTESTATION_KEY is required to store or read an OAuth config secret');
  return material;
}

async function deriveHostConfigKey(
  keyMaterial: string,
  context: string,
  usage: ('encrypt' | 'decrypt')[],
): Promise<CryptoKey> {
  const ikm = await crypto.subtle.importKey('raw', asBuffer(encoder.encode(keyMaterial)), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: asBuffer(encoder.encode('tendriller-oauth-config-salt-v1')),
      info: asBuffer(encoder.encode(`tendriller-oauth-config-v1:${context}`)),
    },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    usage,
  );
}

/**
 * Envelope-encrypt host-side OAuth config secrets (BYO provider `client_secret`, inbound HMAC webhook secret)
 * at rest in D1 using HKDF-SHA256 + AES-256-GCM derived from `OAUTH_CONFIG_KEY` (or `HOST_ATTESTATION_KEY`).
 * Without either key there is nothing to seal with, and the secret is refused rather than stored as given.
 */
export async function sealHostConfigSecret(
  env: HostSecretKeys,
  plaintext: string,
  context: string,
): Promise<string> {
  const key = await deriveHostConfigKey(hostKeyMaterial(env), context, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = encoder.encode(`tendriller-oauth-config-v1:${context}`);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(aad) },
    key,
    asBuffer(encoder.encode(plaintext)),
  ));
  return `${HOST_SECRET_PREFIX}${base64url(iv)}:${base64url(ct)}`;
}

/** Decrypt a host-side OAuth config secret stored via `sealHostConfigSecret`. A value that is not sealed is refused. */
export async function unsealHostConfigSecret(
  env: HostSecretKeys,
  stored: string,
  context: string,
): Promise<string> {
  if (!stored.startsWith(HOST_SECRET_PREFIX)) throw new HttpError(500, 'config_secret_unsealed', 'A stored OAuth config secret is not sealed; run scripts/reseal-oauth-secrets.mjs');
  const material = hostKeyMaterial(env);
  const parts = stored.slice(HOST_SECRET_PREFIX.length).split(':');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new HttpError(500, 'config_secret_corrupt', 'Stored encrypted config secret is malformed');
  }
  const key = await deriveHostConfigKey(material, context, ['decrypt']);
  const aad = encoder.encode(`tendriller-oauth-config-v1:${context}`);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(unbase64url(parts[0])), additionalData: asBuffer(aad) },
      key,
      asBuffer(unbase64url(parts[1])),
    );
    return decoder.decode(plain);
  } catch {
    throw new HttpError(500, 'config_secret_decrypt_failed', 'Could not decrypt stored OAuth config secret');
  }
}
