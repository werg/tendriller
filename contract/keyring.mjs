// Passkey self-admission: the page keyring.
//
// A keyring is an ordinary reader-only `$admission` member (`subject: 'keyring'`) whose ML-DSA-65
// signing key, ML-KEM-768 wrap key all derive from one 32-byte secret that only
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
  createWrapKeyPair, importSigningPrivateKey, signingPublicKey, destroySigningPrivateKey, KEY_BOX_SUITE_MLKEM, keyedMapGet, normalizeJsonValue, readLockboxFromSet,
  resolveGrantedBox, signOperationCore,
} from '@chronolog/peer-session';

export const KEYRING_SUBJECT = 'keyring';
/** How a passkey secret is obtained: the account broker or the page origin. */
/** `home`: a Personal Home's link to a page (its secret kept in Home's access group). */
export const KEYRING_SCOPES = Object.freeze(['account', 'page', 'recovery', 'home']);
export const KEYRING_LABEL = 'Passkey unlock';
const SCOPE_PREFIX = 'keyring:';
const DEFAULT_GROUP = 'default';
const HEX32 = /^[0-9a-f]{64}$/u;
const failure = (code, message = code) => Object.assign(new Error(message), { code });
const utf8 = value => new TextEncoder().encode(value);
async function hkdf(ikm, salt, info, length = 32) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) }, key, length * 8));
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
 * are a non-extractable signing handle and an ML-KEM-768 seed; `wipe()` invalidates and zeroes both.
 */
export async function deriveKeyringKeys(secret, logId) {
  if (!(secret instanceof Uint8Array) || secret.byteLength < 32) throw failure('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
  if (!HEX32.test(logId ?? '')) throw failure('KEYRING_LOG_ID_INVALID');
  const seed = await hkdf(secret, hexToBytes(logId), 'tendriller/keyring/v1');
  const signingSeed = await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ML-DSA-65');
  const wrapSeed = await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ML-KEM-768', 64);
  let privateKey;
  try {
    privateKey = await importSigningPrivateKey(signingSeed, false);
    const publicKey = bytesToHex(signingPublicKey(privateKey));
    const identity = Object.freeze({ publicKey, privateKey });
    const wrapKey = await createWrapKeyPair(wrapSeed);
    return Object.freeze({ publicKey, identity, wrapKey: Object.freeze(wrapKey),
      wipe() { destroySigningPrivateKey(privateKey); wrapKey.privateKey.fill(0); },
    });
  } catch (error) {
    if (privateKey) destroySigningPrivateKey(privateKey);
    throw error;
  } finally { seed.fill(0); signingSeed.fill(0); wrapSeed.fill(0); }
}

/**
 * The raw seeds of a keyring's keys (the same HKDF chain as `deriveKeyringKeys`): an ML-DSA-65
 * signing seed and a 64-byte ML-KEM-768 seed, for a page log identity
 * (`createLogIdentity({ signingSeed, wrapSeed })`). The caller zeroes both after use.
 */
export async function deriveKeyringSeeds(secret, logId) {
  if (!(secret instanceof Uint8Array) || secret.byteLength < 32) throw failure('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
  if (!HEX32.test(logId ?? '')) throw failure('KEYRING_LOG_ID_INVALID');
  const seed = await hkdf(secret, hexToBytes(logId), 'tendriller/keyring/v1');
  try {
    return {
      signingSeed: await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ML-DSA-65'),
      wrapSeed: await hkdf(seed, new Uint8Array(0), 'tendriller/keyring/v1/ML-KEM-768', 64),
    };
  } finally { seed.fill(0); }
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
    subject: KEYRING_SUBJECT,
    label: checked === 'recovery' ? 'Home recovery kit' : KEYRING_LABEL,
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
        key = await hpkeOpenEpochKey(keys.wrapKey.privateKey, keys.wrapKey.publicKey, box, groupScope(logId, group), Number(epoch));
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

/** One lockbox of `key` for a device, by the rule `chronolog/groups` applies (ML-KEM-768 when it can or must). */
async function sealFor(device, key, scope, epoch) {
  return device.wrapKey ? hpkeSealEpochKey(device.wrapKey, key, scope, epoch, KEY_BOX_SUITE_MLKEM) : null;
}

/**
 * Build and sign the self-admission: one public operation authored by the keyring that admits
 * `device` (its attested keys, exactly `grant`) and grants it a lockbox of every epoch key the
 * keyring opened. Returns `{ opBytes, keys: [{ group, epoch, key }] }`; the caller merges the
 * operation into its session, installs the keys, uploads the operation and zeroes the keys.
 */
export async function signKeyringAdmission({ logId, keys, keysState, getCas, attestation, device, grant, now = Date.now() }) {
  const signer=keys.identity;
  const opened = await openKeyringBoxes(keysState, keys, logId, getCas);
  if (!opened.some(item => item.group === DEFAULT_GROUP)) {
    for (const item of opened) item.key.fill(0);
    throw failure('KEYRING_KEYS_MISSING', 'This passkey holds no page key yet; an administrator device will add it on its next visit.');
  }
  const member = {
    publicKey: device.publicKey,
    ...(device.wrapKey ? { wrapKey: device.wrapKey } : {}),
    ...(device.label ? { label: device.label } : {}),
    ...(device.subject ? { subject: device.subject } : {}),
    reader: grant.reader, writer: grant.writer, administrator: grant.administrator, publisher: grant.publisher,
    ...(grant.scopes?.length ? { scopes: grant.scopes } : {}),
  };
  const updates = [{ topic: '$admission', input: { action: 'setMember', member, attestation } }];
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
  const signed = await signOperationCore(core, signer.privateKey);
  return { opBytes: encodeSignedOperation(signed), keys: opened };
}

/**
 * A Home recovery enrollment's id: SHA-256 of the recovery keyring's public key. The page log
 * names the keyring (a member `keyring:recovery`); account and passkey copies of its secret are
 * kept under this id, so a new recovery code (a new keyring) leaves the old copies unusable.
 */
export async function recoveryEnrollmentId(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !/^[0-9a-f]+$/u.test(publicKeyHex) || publicKeyHex.length % 2) throw failure('KEYRING_PUBLIC_KEY_INVALID');
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', hexToBytes(publicKeyHex))));
}
