/**
 * System-wide ML-DSA-65-signed broadcasts: signing, verifying and the verified feed, over the codec
 * (broadcast-codec.ts). Signatures are Chronolog's ML-DSA-65 with its fixed context (signatures.ts).
 */
import { SIGNING_ALGORITHM, SIGNATURE_BYTES, bytesToHex, hexToBytes, signingPublicKey, signBytes, verifyBytes } from './signatures.ts';
import {
  B64URL_RE,
  BROADCAST_ID_RE,
  BROADCAST_KEY_ID_RE,
  BROADCAST_SCHEMA_VERSION,
  PRIVATE_SEED_RE,
  broadcastSigningBytes,
  fetchBroadcastKeys,
  fromBase64Url,
  isPlainObject,
  toBase64Url,
  validateBroadcastKey,
} from './broadcast-codec.ts';
import type {
  BroadcastAudience,
  BroadcastFeedResult,
  BroadcastPayload,
  BroadcastPrivateKey,
  BroadcastPublicKey,
  BroadcastVerificationResult,
  SignedBroadcast,
} from './broadcasts-types.d.mts';

export type {
  BroadcastKind,
  BroadcastSeverity,
  BroadcastAudience,
  BroadcastActionKind,
  BroadcastPublicKey,
  BroadcastPrivateKey,
  BroadcastAction,
  BroadcastMatch,
  BroadcastPayload,
  BroadcastSignature,
  SignedBroadcast,
  BroadcastInput,
  ClientVersions,
  BroadcastMatchContext,
  BroadcastMatchResult,
  BroadcastVerificationResult,
  BroadcastFeedResult,
  ChangelogEntry,
  ChangelogResponse,
} from './broadcasts-types.d.mts';

export {
  BROADCAST_ACTION_KINDS,
  BROADCAST_AUDIENCES,
  BROADCAST_ID_RE,
  BROADCAST_KEY_ID_RE,
  BROADCAST_KINDS,
  BROADCAST_LIMITS,
  BROADCAST_SCHEMA_VERSION,
  BROADCAST_SEVERITIES,
  BROADCAST_SIGNING_DOMAIN,
  RUNTIME_ID_RE,
  broadcastSigningBytes,
  canonicalizeBroadcastPayload,
  compareSemver,
  evaluateBroadcastMatch,
  fetchBroadcastKeys,
  fetchChangelog,
  matchesBroadcast,
  satisfiesVersionConstraint,
  validateBroadcastInput,
  validateBroadcastKey,
  validateClientVersions,
} from './broadcast-codec.ts';

export function publicBroadcastKeyFromPrivate(privateKey: BroadcastPrivateKey): BroadcastPublicKey {
  if (!validateBroadcastKey(privateKey) || typeof privateKey.seed !== 'string' || !PRIVATE_SEED_RE.test(privateKey.seed)) {
    throw new TypeError('Invalid ML-DSA-65 private key for broadcast signing');
  }
  const seed = hexToBytes(privateKey.seed);
  try {
    if (bytesToHex(signingPublicKey(seed)) !== privateKey.publicKey) {
      throw new TypeError('Broadcast public key does not match the private seed');
    }
  } finally {
    seed.fill(0);
  }
  return { kid: privateKey.kid, alg: SIGNING_ALGORITHM, publicKey: privateKey.publicKey };
}

export async function generateBroadcastKeyPair(
  { kid }: { kid?: string } = {},
): Promise<{ kid: string; publicKey: BroadcastPublicKey; privateKey: BroadcastPrivateKey }> {
  if (kid !== undefined && (typeof kid !== 'string' || !BROADCAST_KEY_ID_RE.test(kid))) {
    throw new TypeError('Invalid broadcast key id');
  }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  try {
    const pub = signingPublicKey(seed);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', pub as Uint8Array<ArrayBuffer>));
    const resolvedKid = kid ?? ('bk_' + toBase64Url(digest.subarray(0, 12)));
    const publicKey: BroadcastPublicKey = { kid: resolvedKid, alg: SIGNING_ALGORITHM, publicKey: bytesToHex(pub) };
    return { kid: resolvedKid, publicKey, privateKey: { ...publicKey, seed: bytesToHex(seed) } };
  } finally { seed.fill(0); }
}

export async function signBroadcastPayload(
  payload: BroadcastPayload,
  privateKey: BroadcastPrivateKey,
): Promise<SignedBroadcast> {
  const pub = publicBroadcastKeyFromPrivate(privateKey);
  const seed = hexToBytes(privateKey.seed);
  try {
    const capturedPayload = structuredClone(payload);
    const sig = signBytes(seed, broadcastSigningBytes(capturedPayload));
    return { payload: capturedPayload, signature: { alg: SIGNING_ALGORITHM, kid: pub.kid, sig: toBase64Url(sig) } };
  } finally { seed.fill(0); }
}

export async function verifyBroadcastSignature(
  signed: unknown,
  publicKeys: readonly BroadcastPublicKey[],
  { issuer }: { issuer?: string } = {},
): Promise<BroadcastVerificationResult> {
  if (!isPlainObject(signed) || !isPlainObject(signed.payload) || !isPlainObject(signed.signature)) {
    return { valid: false, reason: 'invalid_envelope' };
  }
  const { payload, signature } = signed;
  if (payload.schema_version !== BROADCAST_SCHEMA_VERSION) {
    return { valid: false, reason: 'unsupported_schema_version' };
  }
  if (typeof payload.id !== 'string' || !BROADCAST_ID_RE.test(payload.id)) {
    return { valid: false, reason: 'invalid_broadcast_id' };
  }
  if (typeof payload.seq !== 'number' || !Number.isSafeInteger(payload.seq) || payload.seq < 1) {
    return { valid: false, reason: 'invalid_seq' };
  }
  if (issuer !== undefined && payload.issuer !== issuer) {
    return { valid: false, reason: 'issuer_mismatch' };
  }
  if (signature.alg !== SIGNING_ALGORITHM || typeof signature.kid !== 'string' || !BROADCAST_KEY_ID_RE.test(signature.kid)) {
    return { valid: false, reason: 'unsupported_signature_alg' };
  }
  if (typeof signature.sig !== 'string' || !B64URL_RE.test(signature.sig)) {
    return { valid: false, reason: 'invalid_signature_encoding' };
  }
  if (signature.sig.length !== Math.ceil(SIGNATURE_BYTES * 4 / 3)) {
    return { valid: false, reason: 'invalid_signature_length', kid: signature.kid };
  }
  const keys = Array.isArray(publicKeys) ? publicKeys : [];
  const matchingKey = keys.find(key => validateBroadcastKey(key) && key.kid === signature.kid);
  if (!matchingKey) {
    return { valid: false, reason: 'unknown_key_id', kid: signature.kid };
  }
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromBase64Url(signature.sig);
    if (sigBytes.byteLength !== SIGNATURE_BYTES) return { valid: false, reason: 'invalid_signature_length', kid: signature.kid };
  } catch {
    return { valid: false, reason: 'invalid_signature_encoding', kid: signature.kid };
  }
  try {
    const bytes = broadcastSigningBytes(payload as unknown as BroadcastPayload);
    if (toBase64Url(sigBytes) !== signature.sig) return { valid: false, reason: 'invalid_signature_encoding', kid: signature.kid };
    const ok = await verifyBytes(hexToBytes(matchingKey.publicKey), bytes, sigBytes);
    return ok ? { valid: true, kid: signature.kid } : { valid: false, reason: 'signature_mismatch', kid: signature.kid };
  } catch {
    return { valid: false, reason: 'verification_error', kid: signature.kid };
  }
}

export interface FetchBroadcastsOptions {
  audience?: BroadcastAudience;
  since?: number;
  verifyKeys?: readonly BroadcastPublicKey[] | 'discover';
  etag?: string | null;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export async function fetchBroadcasts(
  serviceOrigin: string,
  { audience, since, verifyKeys, etag, fetch: fetcher = globalThis.fetch, signal }: FetchBroadcastsOptions = {},
): Promise<BroadcastFeedResult> {
  const origin = new URL(serviceOrigin).origin;
  const url = new URL('/api/broadcasts', origin);
  if (audience) url.searchParams.set('audience', audience);
  if (since !== undefined && since !== null) url.searchParams.set('since', String(since));
  const headers: Record<string, string> = {};
  if (etag) headers['If-None-Match'] = etag;
  const response = await fetcher(url.href, { signal, redirect: 'error', cache: 'no-cache', headers });
  if (response.status === 304) {
    return { notModified: true, etag: response.headers.get('ETag') ?? etag ?? null, issuer: origin, keys: [], latest_seq: since ?? 0, broadcasts: [], verified: [], rejected: [] };
  }
  if (!response.ok) {
    throw Object.assign(new Error(`Could not fetch broadcasts (${response.status})`), {
      status: response.status, code: 'broadcasts_unavailable',
    });
  }
  const data: unknown = await response.json();
  if (!isPlainObject(data) || data.issuer !== origin || !Array.isArray(data.broadcasts)) {
    throw Object.assign(new Error('Invalid broadcasts response'), {
      status: response.status, code: 'broadcasts_invalid',
    });
  }
  const trustedKeys = Array.isArray(verifyKeys)
    ? verifyKeys.filter(validateBroadcastKey)
    : verifyKeys === 'discover'
      ? (await fetchBroadcastKeys(origin, { fetch: fetcher, signal })).keys
      : (Array.isArray(data.keys) ? data.keys.filter(validateBroadcastKey) : []);
  const verified: SignedBroadcast[] = [];
  const rejected: BroadcastFeedResult['rejected'] = [];
  for (const item of data.broadcasts) {
    const check = await verifyBroadcastSignature(item, trustedKeys, { issuer: origin });
    if (check.valid) verified.push(item as SignedBroadcast);
    else rejected.push({ item, reason: check.reason });
  }
  return {
    notModified: false,
    etag: response.headers.get('ETag') ?? null,
    issuer: data.issuer as string,
    keys: trustedKeys,
    latest_seq: typeof data.latest_seq === 'number' && Number.isSafeInteger(data.latest_seq) ? data.latest_seq : 0,
    broadcasts: data.broadcasts as SignedBroadcast[],
    verified,
    rejected,
  };
}
