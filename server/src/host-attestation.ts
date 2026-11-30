import { importSigningIdentity, signRecord, verifyRecord, type Signed, type SigningIdentity } from '@chronolog/authority';

/** Host-signed companion records (org group attestations, departures) use the portable record codec. */
export { signRecord, verifyRecord, type Signed };
import type { Env } from './env';
import { HttpError } from './http';
import type { Tendril } from './tendril';

/**
 * The host's Ed25519 attestation key (Worker secret `HOST_ATTESTATION_KEY`,
 * `{"publicKey":"<64 hex>","privateKey":"<pkcs8 hex>"}`). It signs only
 * host attestations — evidence that an authenticated account proved a key —
 * and never chain genesis, permissions, or epoch keys.
 */
interface Parsed { publicKey: string; privateKey: string }
const KEY_RE = /^[0-9a-f]{64}$/, PRIVATE_RE = /^(?:[0-9a-f]{2}){16,256}$/;
const imported = new Map<string, Promise<SigningIdentity | null>>();

function parse(secret: string | undefined): Parsed | null {
  if (!secret) return null;
  try {
    const value = JSON.parse(secret) as Partial<Parsed>;
    if (!value || typeof value !== 'object' || Object.keys(value).sort().join() !== 'privateKey,publicKey' ||
      typeof value.publicKey !== 'string' || !KEY_RE.test(value.publicKey) || typeof value.privateKey !== 'string' || !PRIVATE_RE.test(value.privateKey)) return null;
    return { publicKey: value.publicKey, privateKey: value.privateKey };
  } catch { return null; }
}

/** The published attestation public key (hex), or null when this deployment has none configured. */
export function hostAttestationKey(env: Env): string | null {
  return parse(env.HOST_ATTESTATION_KEY)?.publicKey ?? null;
}

/** Imported once per isolate; a private key that does not match its public key is unconfigured. */
export function loadHostAttestationIdentity(env: Env): Promise<SigningIdentity | null> {
  const secret = env.HOST_ATTESTATION_KEY ?? '';
  let pending = imported.get(secret);
  if (!pending) {
    pending = (async () => {
      const value = parse(secret);
      if (!value) return null;
      try {
        const identity = await importSigningIdentity(value);
        // Verify signing key matches the declared public key.
        const domain = 'tendriller/host-key-check/v1';
        const check = await signRecord(domain, { publicKey: identity.publicKey }, identity);
        await verifyRecord(domain, check);
        return identity;
      } catch { return null; }
    })();
    imported.clear(); imported.set(secret, pending);
  }
  return pending;
}

export async function requireHostAttestationIdentity(env: Env): Promise<SigningIdentity> {
  const identity = await loadHostAttestationIdentity(env);
  if (!identity) throw new HttpError(503, 'attestation_unconfigured', 'This host has no valid HOST_ATTESTATION_KEY. See docs/OPERATIONS.md.');
  return identity;
}

/** Clock skew the host tolerates between a pass's `expiresAtMs` and the time an op carrying it arrives. */
export const PASS_ARRIVAL_SKEW_MS = 5 * 60 * 1000;

/**
 * Whether the host still relays an op that a host pass authorizes, judged at arrival. The kernel
 * judges a pass only against the author-chosen `authorTimestampMs` (`canAct`), so an author could
 * backdate ops forever with an old pass: the host refuses ops arriving after
 * `expiresAtMs + PASS_ARRIVAL_SKEW_MS`, ops whose author holds no pass this host issued
 * (`host_passes`), and ops whose pass was issued to an account that is now suspended or being
 * deleted (its passes stop at once rather than at expiry). `accounts` memoizes lookups for one request.
 */
export function passArrivalAllowed(
  t: Tendril, author: string, payload: { readonly expiresAtMs?: unknown }, accounts: Map<string, Promise<boolean>>,
): Promise<boolean> {
  const now = t.now();
  if (typeof payload.expiresAtMs !== 'number' || now > payload.expiresAtMs + PASS_ARRIVAL_SKEW_MS) return Promise.resolve(false);
  const issued = t.db.one<{ account_id: string }>('SELECT account_id FROM host_passes WHERE public_key = ?', author);
  if (!issued) return Promise.resolve(false);
  let active = accounts.get(issued.account_id);
  if (!active) {
    active = t.env.ACCOUNTS.prepare('SELECT 1 FROM accounts WHERE id = ? AND suspended_at IS NULL AND deleting_at IS NULL')
      .bind(issued.account_id).first().then(row => !!row, () => false);
    accounts.set(issued.account_id, active);
  }
  return active;
}
