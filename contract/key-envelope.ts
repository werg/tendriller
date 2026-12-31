// Application-owned key handoffs use Chronolog's mandatory ML-KEM-768 HPKE suite.
// Purpose and recipient context are authenticated; no classical-only envelope is accepted.
export interface KeyEnvelope {
  readonly v: 1;
  readonly alg: 'ML-KEM-768/HKDF-SHA256/AES-256-GCM';
  readonly enc: string;
  readonly ct: string;
}

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const decode = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
export const KEY_ENVELOPE_ALGORITHM = 'ML-KEM-768/HKDF-SHA256/AES-256-GCM';
const MAX_CIPHERTEXT_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_PLAINTEXT_BYTES = Math.floor(MAX_CIPHERTEXT_TEXT_BYTES * 3 / 4) - 16;
const MAX_ENVELOPE_TEXT_BYTES = MAX_CIPHERTEXT_TEXT_BYTES + 4096;

const domainBytes = (domain: string, context: string): { info: Uint8Array; aad: Uint8Array } => {
  if (typeof domain !== 'string' || !domain || domain.length > 256 || typeof context !== 'string' || !context || context.length > 16384) {
    throw new TypeError('Bounded key envelope purpose and context are required');
  }
  const info = encode(domain);
  if (info.length > 256 || encode(context).length > 16384) {
    throw new TypeError('Bounded key envelope purpose and context are required');
  }
  return { info, aad: encode(JSON.stringify([domain, context])) };
};

const toBase64url = (bytes: Uint8Array): string => {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
};

const fromBase64url = (text: string): Uint8Array => {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(text)) throw new TypeError('Invalid key envelope ciphertext');
  const bytes = Uint8Array.from(atob(text.replace(/-/gu, '+').replace(/_/gu, '/')), c => c.charCodeAt(0));
  if (toBase64url(bytes) !== text || bytes.length < 16) throw new TypeError('Invalid key envelope ciphertext');
  return bytes;
};

export async function sealKeyBytes(
  publicKey: string,
  bytes: Uint8Array,
  domain: string,
  context: string,
): Promise<KeyEnvelope> {
  if (typeof publicKey !== 'string' || !/^[0-9a-f]{2368}$/u.test(publicKey)) throw new TypeError('Expected an ML-KEM-768 public key');
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_PLAINTEXT_BYTES) throw new TypeError('Expected bounded plaintext bytes');
  const { info, aad } = domainBytes(domain, context);
  const plaintext = bytes.slice();
  try {
    const { hpkeSealBase, hexToBytes, bytesToHex } = await import('./chronolog-keys.ts');
    const sealed = await hpkeSealBase(hexToBytes(publicKey), plaintext, info, aad);
    return { v: 1, alg: KEY_ENVELOPE_ALGORITHM, enc: bytesToHex(sealed.encapsulatedKey), ct: toBase64url(sealed.ciphertext) };
  } finally { plaintext.fill(0); }
}

/**
 * Returns owned plaintext bytes. The caller must clear them when finished.
 */
export async function openKeyBytes(
  privateKey: Uint8Array,
  publicKey: string,
  value: KeyEnvelope | string,
  domain: string,
  context: string,
): Promise<Uint8Array> {
  if (typeof value === 'string' && value.length > MAX_ENVELOPE_TEXT_BYTES) throw new TypeError('Invalid ML-KEM-768 key envelope');
  const envelope: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 64 || typeof publicKey !== 'string' || !/^[0-9a-f]{2368}$/u.test(publicKey) ||
      !envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new TypeError('Invalid ML-KEM-768 key envelope');
  }
  const env = envelope as Record<string, unknown>;
  if (Object.keys(env).sort().join() !== 'alg,ct,enc,v' || env.v !== 1 ||
      env.alg !== KEY_ENVELOPE_ALGORITHM || typeof env.enc !== 'string' || !/^[0-9a-f]{2176}$/u.test(env.enc) ||
      typeof env.ct !== 'string' || env.ct.length > MAX_CIPHERTEXT_TEXT_BYTES) {
    throw new TypeError('Invalid ML-KEM-768 key envelope');
  }
  const { info, aad } = domainBytes(domain, context);
  const ciphertext = fromBase64url(env.ct);
  const encapsulation = env.enc;
  const seed = privateKey.slice();
  try {
    const { hpkeOpenBase, hexToBytes } = await import('./chronolog-keys.ts');
    return await hpkeOpenBase(seed, hexToBytes(publicKey), hexToBytes(encapsulation), ciphertext, info, aad);
  } finally { seed.fill(0); }
}

export async function sealKeyEnvelope(
  publicKey: string,
  payload: unknown,
  domain: string,
  context: string,
): Promise<KeyEnvelope> {
  const serialized = JSON.stringify(payload);
  if (typeof serialized !== 'string') throw new TypeError('Expected a JSON payload');
  const plaintext = encode(serialized);
  try { return await sealKeyBytes(publicKey, plaintext, domain, context); }
  finally { plaintext.fill(0); }
}

export async function openKeyEnvelope(
  privateKey: Uint8Array,
  publicKey: string,
  value: KeyEnvelope | string,
  domain: string,
  context: string,
): Promise<unknown> {
  const plaintext = await openKeyBytes(privateKey, publicKey, value, domain, context);
  try { return JSON.parse(decode(plaintext)); }
  finally { plaintext.fill(0); }
}

/** Generate an ephemeral ML-KEM-768 wrap keypair (lazy-loads PQ KEM only on call). */
export async function createEphemeralWrapKeyPair(): Promise<{ readonly publicKeyHex: string; readonly secretKey: Uint8Array }> {
  const { createWrapKeyPair } = await import('./chronolog-keys.ts');
  const pair = await createWrapKeyPair();
  return { publicKeyHex: pair.publicKey, secretKey: pair.privateKey };
}
