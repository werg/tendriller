// Personal Home on the page log: its recovery methods.
//
// A Home recovery code is a 32-byte secret that derives a keyring (contract/keyring.mjs): a reader
// member of Home's log admitted as `keyring:recovery`. Home's declared `access` group admits it
// (`home-recovery`), so members seal it Home's page key and its access key like any member's. A
// new device of the owner's account opens Home with the code (`unlockWith`) while no other device
// is online. The code may also be kept by the account (sealed by the host, opened only to a device
// of the account on Home's log) or by a passkey (sealed with the passkey's PRF output); both
// copies belong to one enrollment, the keyring's key hash, so a new code retires them.
import { bytesToHex, createLogIdentity, hexToBytes } from '@chronolog/peer-session';
import { openKeyBytes } from '../contract/key-envelope.mjs';
import { deriveKeyringSeeds, recoveryEnrollmentId } from '../contract/keyring.mjs';

const RECOVERY_ACCOUNT = 'keyring:recovery';
const HEX64 = /^[0-9a-f]{64}$/u;
const refused = (code, message) => Object.assign(new Error(message), { code });

/** The 32 bytes of a recovery code given as bytes or 64 hex (dashes and spaces ignored); the caller zeroes them. */
function seedBytes(seed) {
  if (seed instanceof Uint8Array && seed.length === 32) return Uint8Array.from(seed);
  const hex = typeof seed === 'string' ? seed.replace(/[-\s]/gu, '').toLowerCase() : '';
  if (!HEX64.test(hex)) throw refused('HOME_RECOVERY_CODE_INVALID', 'Enter the 64 characters of your Home recovery code.');
  return hexToBytes(hex);
}

async function recoveryKeyring(logId, bytes) {
  const { signingSeed, wrapSeed } = await deriveKeyringSeeds(bytes, logId);
  try { return createLogIdentity({ signingSeed, wrapSeed, accountId: RECOVERY_ACCOUNT }); } finally { signingSeed.fill(0); wrapSeed.fill(0); }
}
const wipe = keyring => { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); };

async function passkeyCipher(prf, logId, enrollment) {
  if (!HEX64.test(prf ?? '')) throw refused('HOME_RECOVERY_PASSKEY_INVALID', 'The passkey could not unlock its recovery copy.');
  const raw = hexToBytes(prf);
  try {
    const material = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: hexToBytes(logId),
      info: new TextEncoder().encode('home-passkey-recovery/' + enrollment) }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally { raw.fill(0); }
}

/**
 * Home's owner methods (`homeRecovery.*`). `identity` is this device's log identity (its wrap key
 * opens the account's copy); `backup(input?)` reads (no input) or changes the account's recovery
 * copies (`_tendril/account/recovery-backup`).
 */
export function homeExtensions(app, { identity, backup }) {
  /** The active recovery keyring on the log, if any: its key and enrollment id. */
  const active = async () => {
    const found = app.members().filter(m => m.accountId === RECOVERY_ACCOUNT).at(-1);
    return found ? { publicKey: found.principalHex, enrollment: await recoveryEnrollmentId(found.principalHex) } : null;
  };
  const requireActive = async () => {
    const kit = await active();
    if (!kit) throw refused('HOME_RECOVERY_DISABLED', 'Home recovery is off.');
    return kit;
  };
  const manager = () => {
    if (!app.can('admin')) throw refused('HOME_RECOVERY_MANAGER', 'Use a Personal Home device that can manage access.');
  };
  /** Run `work(bytes, keyring)` with a recovery code's keyring, zeroing both after. */
  const withCode = async (seed, work) => {
    const bytes = seedBytes(seed);
    try {
      const keyring = await recoveryKeyring(app.logId, bytes);
      try { return await work(bytes, keyring); } finally { wipe(keyring); }
    } finally { bytes.fill(0); }
  };
  async function saveCopies(bytes, enrollment, { hosted = false, passkey = null } = {}) {
    if (hosted === true) await backup({ action: 'save-hosted', enrollment, seed: bytesToHex(bytes) });
    if (passkey) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = await passkeyCipher(passkey, app.logId, enrollment);
      const sealed = bytesToHex(iv) + bytesToHex(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)));
      await backup({ action: 'save-passkey', enrollment, sealed });
    }
  }
  /** The account's copy, sealed by the host to this device's wrap key on Home's log. */
  async function hostedSeed() {
    const { enrollment } = await requireActive();
    const { box } = await backup({ action: 'open-hosted', enrollment, publicKey: app.publicKeyHex });
    return openKeyBytes(identity.wrapSecretKey, bytesToHex(identity.wrapPublicKey), box, 'tendriller/home-recovery/v1',
      JSON.stringify([app.logId, enrollment, app.publicKeyHex]));
  }
  async function passkeySeed(prf) {
    const { enrollment } = await requireActive();
    const { sealed } = await backup({ action: 'open-passkey', enrollment });
    if (!/^[0-9a-f]{120}$/u.test(sealed ?? '')) throw refused('HOME_RECOVERY_COPY_INVALID', 'The passkey recovery copy is invalid.');
    const key = await passkeyCipher(prf, app.logId, enrollment);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(sealed.slice(0, 24)) }, key, hexToBytes(sealed.slice(24))));
  }
  /** Open Home on this device with a recovery code: take the keys sealed to its keyring. */
  async function open(seed) {
    return withCode(seed, async (_bytes, keyring) => {
      const kit = await requireActive();
      if (kit.publicKey !== keyring.publicKeyHex) throw refused('HOME_RECOVERY_CODE_STALE', 'This Home recovery code has expired or belongs to a different Home.');
      if (!app.isMember()) {
        throw refused('HOME_RECOVERY_APPROVAL', 'This Home requires approval for new devices: approve this device from another Home device, then use your code again.');
      }
      const keys = await app.unlockWith(keyring);
      return { recovered: true, keys };
    });
  }
  const links = () => app.topic('homeAccess') ?? {};
  const accessHolder = () => {
    const group = app.groupOfTopic('homeAccess');
    if (group === null || !app.holdsGroup(group) || !app.can('admin')) throw refused('HOME_ACCESS_REQUIRED', 'Open Home on a device that holds its access keys to link or open pages.');
  };
  const removeRecoveryKeyrings = async (except = null) => {
    for (const m of app.members()) if (m.accountId === RECOVERY_ACCOUNT && m.principalHex !== except) await app.removeMember(m.principalHex);
  };
  return {
    methods: {
      'homeRecovery.methods': () => backup(),
      /** Turn on (or replace) recovery with a new code, and keep it with the account or a passkey too. */
      'homeRecovery.enable': async (seed, { hosted = false, passkey = null, expectedEnrollment } = {}) => {
        manager();
        return withCode(seed, async (bytes, keyring) => {
          const before = await active();
          if (expectedEnrollment !== undefined && before?.publicKey !== keyring.publicKeyHex && (before?.enrollment ?? null) !== expectedEnrollment) {
            throw refused('HOME_RECOVERY_CHANGED', 'Recovery changed on another device. Reopen setup to use the current method.');
          }
          if (!app.isMember(keyring.publicKeyHex)) await app.enrollKeyring(keyring, RECOVERY_ACCOUNT);
          // One code at a time: the previous keyring leaves (its groups rotate)
          await removeRecoveryKeyrings(keyring.publicKeyHex);
          await app.sync();
          const enrollment = await recoveryEnrollmentId(keyring.publicKeyHex);
          await saveCopies(bytes, enrollment, { hosted, passkey });
          return { enrollment };
        });
      },
      /** Keep the active code with the account or a passkey too (the code, or a copy, proves it). */
      'homeRecovery.saveMethod': async (credential, options = {}) => {
        manager();
        const seed = credential?.hosted ? await hostedSeed() : credential?.passkey ? await passkeySeed(credential.passkey) : credential;
        try {
          return await withCode(seed, async (bytes, keyring) => {
            const kit = await requireActive();
            if (kit.publicKey !== keyring.publicKeyHex) throw refused('HOME_RECOVERY_CODE_STALE', 'Enter the recovery code for this Home.');
            await saveCopies(bytes, kit.enrollment, options);
            return { enrollment: kit.enrollment };
          });
        } finally { if (seed instanceof Uint8Array) seed.fill(0); }
      },
      'homeRecovery.open': seed => open(seed),
      'homeRecovery.openHosted': async () => { const seed = await hostedSeed(); try { return await open(seed); } finally { seed.fill(0); } },
      'homeRecovery.openPasskey': async prf => { const seed = await passkeySeed(prf); try { return await open(seed); } finally { seed.fill(0); } },
      'homeRecovery.removeHosted': async () => { manager(); await backup({ action: 'remove-hosted', enrollment: (await requireActive()).enrollment }); },
      /**
       * Link a page to Home: a new secret for its log (or the one Home keeps for it at the same
       * origin), kept in Home's access group. The page's administrator enrolls the keyring it derives.
       */
      'homeLink.prepare': async ({ logId, origin, pageId }) => {
        accessHolder();
        const existing = links()[logId];
        const secret = existing?.origin === origin ? existing.secret : bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
        if (existing?.secret !== secret || existing.pageId !== pageId) {
          await (await app.write('homeAccess', 'link', { command: 'link', arguments: { logId, origin, pageId, secret } })).finalized();
        }
        return { secret };
      },
      /** The secret Home keeps for a page log, only for the origin it was linked at. */
      'homeLink.secret': async ({ logId, origin }) => {
        accessHolder();
        const entry = links()[logId];
        if (!entry || entry.origin !== origin) throw refused('HOME_LINK_UNKNOWN', 'This page is not linked to your Home. Connect it from the page first.');
        return { secret: entry.secret, pageId: entry.pageId };
      },
      'homeLink.unlink': async logId => {
        accessHolder();
        await (await app.write('homeAccess', 'unlink', { command: 'unlink', arguments: { logId } })).finalized();
        return { unlinked: true };
      },
      /** Turn recovery off: the keyring leaves (Home's keys rotate) and the account forgets its copies. */
      'homeRecovery.disable': async () => {
        manager();
        const prior = await active();
        await removeRecoveryKeyrings();
        await app.sync();
        if (prior) await backup({ action: 'forget', enrollment: prior.enrollment });
        return { pendingRotations: [] };
      },
    },
    access: {
      'homeRecovery.methods': 'read', 'homeRecovery.open': 'read', 'homeRecovery.openHosted': 'read', 'homeRecovery.openPasskey': 'read',
      'homeRecovery.enable': 'write', 'homeRecovery.saveMethod': 'write', 'homeRecovery.removeHosted': 'write', 'homeRecovery.disable': 'write',
      'homeLink.prepare': 'write', 'homeLink.secret': 'write', 'homeLink.unlink': 'write',
    },
  };
}

/** The account recovery API of a Home page (`_tendril/account/recovery-backup`), as its Worker calls it. */
export function homeRecoveryBackup(base, fetcher = globalThis.fetch) {
  return async input => {
    const response = await fetcher(new URL('_tendril/account/recovery-backup', base), input
      ? { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }
      : { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(Error(data?.error?.message || `Home recovery storage failed (${response.status})`), { code: data?.error?.code ?? 'home_recovery_storage' });
    return data;
  };
}
