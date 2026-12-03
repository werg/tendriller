// Passkey self-admission: the page keyring.
//
// A keyring is an ordinary reader-only `$admission` member (`subject: 'keyring'`) whose Ed25519
// signing key, X25519 wrap key and X-Wing wrap key all derive from one 32-byte secret that only
// a passkey's WebAuthn PRF output can reproduce. Administrators admit it once and from then on seal
// every epoch to its public keys like to any member, so rotation needs no passkey prompt.
//
// A new device of the owner's account that can evaluate the passkey rebuilds the keyring keys,
// opens the keyring's lockboxes and signs ONE public operation as the keyring: `$admission
// setMember` (its own key, host attestation, exactly the on-log owner grant) plus `$keys
// grantGroupBoxes` sealing those epoch keys to its own wrap keys. The `chronolog/admission` reducer
// already lets any reader admit a host-attested owner device with the owner grant, and lets a
// member's `admittedBy` write its boxes; nothing here needs an online member.
//
// Two ways to obtain the secret (`scope`):
// - `account` (default): one passkey on the service origin; its broker (`/passkey/broker`, an
//   iframe) derives a separate secret per page with HKDF over the PRF output, the page origin and
//   the log id, so a page only ever receives its own secret;
// - `page`: a passkey whose RP ID is the page origin; the secret is its PRF output.
import {
  bytesToHex, deriveEpochMailboxKeyPair, encodeSignedOperation, hexToBytes, hpkeOpenEpochKey, hpkeSealEpochKey, importSigningIdentity,
  createPqWrapKeyPair, KEY_BOX_SUITE_X25519, KEY_BOX_SUITE_XWING, keyedMapGet, normalizeJsonValue, readLockboxFromSet,
  resolveGrantedBox, signOperationCore,
} from '@chronolog/peer-session';

export const KEYRING_SUBJECT = 'keyring';
/** How a keyring's secret is obtained: the account-wide service broker, a page-origin passkey, or a Home Tendril pre-cleared unlock. */
export const KEYRING_SCOPES = Object.freeze(['account', 'page', 'home']);
export const KEYRING_LABEL = 'Passkey unlock';
export const HOME_KEYRING_LABEL = 'Home unlock';
const SCOPE_PREFIX = 'keyring:';
const DEFAULT_GROUP = 'default';
const HEX32 = /^[0-9a-f]{64}$/u;
const failure = (code, message = code) => Object.assign(new Error(message), { code });
const utf8 = value => new TextEncoder().encode(value);
const b64urlToHex = value => {
  const binary = atob(value.replace(/-/gu, '+').replace(/_/gu, '/'));
  return bytesToHex(Uint8Array.from(binary, char => char.charCodeAt(0)));
};

async function hkdf(ikm, salt, info, length = 32) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) }, key, length * 8));
}

/** The PKCS#8 wrapping of a raw 32-byte Ed25519 or X25519 private key (RFC 8410). */
const pkcs8 = (oid, seed) => {
  const prefix = hexToBytes(`302e020100300506032b65${oid}04220420`);
  const out = new Uint8Array(prefix.length + 32);
  out.set(prefix); out.set(seed, prefix.length);
  return out;
};

/** A raw private key's public half, from an extractable import. */
async function publicHex(algorithm, usage, der) {
  const key = await crypto.subtle.importKey('pkcs8', der, { name: algorithm }, true, usage);
  const jwk = await crypto.subtle.exportKey('jwk', key);
  return b64urlToHex(jwk.x);
}

/**
 * The PRF input a page-scope passkey is evaluated with: SHA-256("tendriller/keyring/v1" ‖ logId).
 * It is a function of the log id only, so nothing about the passkey is stored anywhere.
 */
export async function keyringPrfSalt(logId) {
  if (!HEX32.test(logId ?? '')) throw failure('KEYRING_LOG_ID_INVALID');
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(`tendriller/keyring/v1${logId}`)));
}

/**
 * Derive a keyring's keys from its 32-byte secret and the page's log id. The same secret on
 * another log yields unrelated keys. Callers zero `secret` afterwards; the returned private keys
 * are non-extractable CryptoKeys except the X-Wing seed, which `wipe()` zeroes.
 */
export async function deriveKeyringKeys(secret, logId) {
  if (!(secret instanceof Uint8Array) || secret.byteLength < 32) throw failure('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
  if (!HEX32.test(logId ?? '')) throw failure('KEYRING_LOG_ID_INVALID');
  const seed = await hkdf(secret, hexToBytes(logId), 'tendriller/keyring/v1');
  const edSeed = await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ed25519');
  const xSeed = await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/x25519');
  const pqSeed = await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/xwing');
  try {
    const edDer = pkcs8('70', edSeed), xDer = pkcs8('6e', xSeed);
    const publicKey = await publicHex('Ed25519', ['sign'], edDer);
    const identity = await importSigningIdentity({ publicKey, privateKey: bytesToHex(edDer) });
    const wrapPublicKey = await publicHex('X25519', ['deriveBits'], xDer);
    const wrapPrivateKey = await crypto.subtle.importKey('pkcs8', xDer, { name: 'X25519' }, false, ['deriveBits']);
    const pq = createPqWrapKeyPair(pqSeed.slice());
    edDer.fill(0); xDer.fill(0);
    return Object.freeze({
      publicKey, identity,
      wrapKey: Object.freeze({ publicKey: wrapPublicKey, privateKey: wrapPrivateKey }),
      pqWrapKey: Object.freeze({ publicKey: pq.publicKey, secretKey: pq.secretKey }),
      wipe() { pq.secretKey.fill(0); },
    });
  } finally { seed.fill(0); edSeed.fill(0); xSeed.fill(0); pqSeed.fill(0); }
}

/** Whether an `$admission` member record is a keyring. */
export const isKeyringMember = member => member?.subject === KEYRING_SUBJECT;

/** The scope a keyring member was enrolled for (`account` or `page`), from its `keyring:<scope>` scope. */
export function keyringScopeOf(member) {
  const tag = (member?.scopes ?? []).find(scope => typeof scope === 'string' && scope.startsWith(SCOPE_PREFIX));
  const scope = tag?.slice(SCOPE_PREFIX.length);
  return KEYRING_SCOPES.includes(scope) ? scope : 'account';
}

export function keyringScope(value) {
  const scope = value ?? 'account';
  if (!KEYRING_SCOPES.includes(scope)) throw failure('KEYRING_SCOPE_INVALID', `Choose a passkey scope: ${KEYRING_SCOPES.join(' or ')}.`);
  return scope;
}

/** The reader-only member record an administrator admits for a keyring. */
export function keyringMemberRecord(keys, scope = 'account') {
  const checked = keyringScope(scope);
  return {
    publicKey: keys.publicKey,
    wrapKey: keys.wrapKey.publicKey,
    pqWrapKey: keys.pqWrapKey.publicKey,
    subject: KEYRING_SUBJECT,
    label: checked === 'home' ? HOME_KEYRING_LABEL : KEYRING_LABEL,
    scopes: [`${SCOPE_PREFIX}${checked}`],
    reader: true, writer: false, administrator: false, publisher: false,
  };
}

const groupScope = (logId, group) => group === DEFAULT_GROUP ? logId : `${logId}:group:${group}`;
const commitment = async key => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256',
  new Uint8Array([...utf8('chronolog/epoch-key-commitment/v2:'), ...key]))));

/**
 * A `$keys` epoch's lockbox for `publicKey`, in any form Chronolog writes it: inline, a CAS grant
 * (`{ ref }`, `chronolog-lockbox-grant/v1`) or the epoch's CAS lockbox set (`boxesRef` +
 * `activeMembers`, `chronolog-lockbox-set/v1`). `getCas(hash)` returns a public CAS node's bytes
 * or null; a box whose node is not held yet is null (the next control round brings it).
 */
export async function epochLockbox(entry, epoch, publicKey, getCas) {
  const get = async hash => (await getCas?.(hash).catch(() => null)) ?? null;
  const value = keyedMapGet(entry?.boxes, publicKey);
  const found = value !== undefined
    ? await resolveGrantedBox(value, Number(epoch), get)
    : typeof entry?.boxesRef === 'string' && (entry.activeMembers ?? []).includes(publicKey)
      ? await readLockboxFromSet(entry.boxesRef, publicKey, get) : { box: null };
  return 'box' in found ? found.box : null;
}

/** `epochLockbox`'s CAS reader over a session: the content of a public CAS node it holds, or null. */
export function sessionCasReader(session) {
  return async hash => (await session.cas?.get(hash, 'public'))?.bytes ?? null;
}

/**
 * Open every lockbox `$keys` holds for the keyring, in every flat envelope group, and check each
 * key against its epoch's `keyCommitment`. A box that does not open or does not match is skipped
 * (a later rotation or an administrator's backfill heals it). `getCas` reads the public CAS that
 * lockbox sets and grant nodes live in (`epochLockbox`). Returns `[{ group, epoch, key }]`.
 */
export async function openKeyringBoxes(keysState, keys, logId, getCas) {
  const out = [];
  for (const [group, state] of Object.entries(keysState?.groups ?? {})) {
    if (!state || state.distribution === 'tree') continue;
    for (const [epoch, entry] of Object.entries(state.epochs ?? {})) {
      const box = await epochLockbox(entry, epoch, keys.publicKey, getCas);
      if (!box) continue;
      let key;
      try {
        key = await hpkeOpenEpochKey(keys.wrapKey.privateKey, keys.wrapKey.publicKey, box, groupScope(logId, group), Number(epoch), keys.pqWrapKey.secretKey);
      } catch { continue; }
      if (typeof entry.keyCommitment === 'string' && entry.keyCommitment !== await commitment(key)) { key.fill(0); continue; }
      if (entry.mailboxVerifyKey) {
        const mailbox = deriveEpochMailboxKeyPair(key);
        const matches = bytesToHex(mailbox.publicKey) === entry.mailboxVerifyKey;
        mailbox.seed.fill(0);
        if (!matches) { key.fill(0); continue; }
      }
      out.push({ group, epoch: Number(epoch), key });
    }
  }
  return out.sort((a, b) => a.group.localeCompare(b.group) || a.epoch - b.epoch);
}

/** One lockbox of `key` for a device, by the rule `chronolog/groups` applies (X-Wing when it can or must). */
async function sealFor(device, key, scope, epoch, minSuite) {
  if (device.pqWrapKey) return hpkeSealEpochKey(device.pqWrapKey, key, scope, epoch, KEY_BOX_SUITE_XWING);
  if (minSuite === KEY_BOX_SUITE_XWING) return null;
  if (device.wrapKey) return hpkeSealEpochKey(device.wrapKey, key, scope, epoch, KEY_BOX_SUITE_X25519);
  return null;
}

/**
 * Build and sign the self-admission: one public operation authored by the keyring that admits
 * `device` (its attested keys, exactly `grant`) and grants it a lockbox of every epoch key the
 * keyring opened. Returns `{ opBytes, keys: [{ group, epoch, key }] }`; the caller merges the
 * operation into its session, installs the keys, uploads the operation and zeroes the keys.
 * With `observed`, the device signs only its own key receipt after separately admitting itself.
 * The custody key only opens authenticated epoch keys and never authorizes membership.
 * opBytes is null when that device already has every immutable epoch box.
 */
export async function signKeyringAdmission({ logId, keys, keysState, getCas, attestation, device, grant, observed, deviceSigner, now = Date.now() }) {
  if (observed && deviceSigner?.publicKey !== device.publicKey) throw failure('KEYRING_OWNER_ONLY', 'Verified membership must be signed by its own device.');
  const signer=observed ? deviceSigner : keys.identity;
  const opened = await openKeyringBoxes(keysState, keys, logId, getCas);
  if (!opened.some(item => item.group === DEFAULT_GROUP)) {
    for (const item of opened) item.key.fill(0);
    throw failure('KEYRING_KEYS_MISSING', 'This passkey holds no page key yet; an administrator device will add it on its next visit.');
  }
  const member = {
    publicKey: device.publicKey,
    ...(device.wrapKey ? { wrapKey: device.wrapKey } : {}),
    ...(device.pqWrapKey ? { pqWrapKey: device.pqWrapKey } : {}),
    ...(device.label ? { label: device.label } : {}),
    ...(device.subject ? { subject: device.subject } : {}),
    reader: grant.reader, writer: grant.writer, administrator: grant.administrator, publisher: grant.publisher,
    ...(grant.scopes?.length ? { scopes: grant.scopes } : {}),
  };
  // The device's source-verified membership and own receipt do not depend on
  // a custodian's continuing authority. Ordinary passkeys retain their attested path.
  const updates = observed ? [] : [{ topic: '$admission', input: { action: 'setMember', member, attestation } }];
  const byGroup = new Map();
  for (const item of opened) {
    // Existing devices changing admission policy already have immutable epoch boxes.
    const entry=keysState.groups[item.group]?.epochs?.[String(item.epoch)];
    if (entry && await epochLockbox(entry,String(item.epoch),device.publicKey,getCas)) continue;
    const minSuite = keysState.groups[item.group]?.policy?.minSuite;
    const box = await sealFor(device, item.key, groupScope(logId, item.group), item.epoch, minSuite);
    if (!box) continue;
    if (!byGroup.has(item.group)) byGroup.set(item.group, {});
    byGroup.get(item.group)[String(item.epoch)] = box;
  }
  for (const [group, epochBoxes] of byGroup) {
    updates.push({ topic: '$keys', input: { action: 'grantGroupBoxes', ...(group === DEFAULT_GROUP ? {} : { group }), member: device.publicKey, epochBoxes } });
  }
  const core = {
    version: 1,
    logId: hexToBytes(logId),
    author: hexToBytes(signer.publicKey),
    operationId: `keyring-admit-${device.publicKey.slice(0, 16)}-${now}`,
    authorTimestampMs: BigInt(now),
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    visibility: 'public',
    updates: updates.map(update => ({ topic: update.topic, input: normalizeJsonValue(update.input) })),
  };
  const signed = updates.length ? await signOperationCore(core, signer.privateKey) : null;
  const exposures = observed ? await import('@chronolog/peer-session/kernel').then(({signKeyExposure}) => opened.map(item => signKeyExposure(logId,item.group,item.key,{publicKey:device.publicKey,...(device.wrapKey ? {wrapKey:device.wrapKey} : {}),...(device.pqWrapKey ? {pqWrapKey:device.pqWrapKey} : {})}))) : [];
  return { opBytes: signed ? encodeSignedOperation(signed) : null, keys: opened, exposures };
}
