// Canonical Personal Home, owner account, browser session and request origin are checked by
// home-account-api. Home's recovery code is a keyring on Home's page log (a member
// `keyring:recovery`); every account or passkey copy of it is kept under its enrollment (the
// keyring key's hash), so a new code leaves earlier copies unusable.
import { deviceSubjectOf, principalOfSubject } from './log-authority';
import { approvesNewcomers } from '../../contract/page-rules.ts';
import { sealKeyBytes } from '../../contract/key-envelope.ts';
import { recoveryEnrollmentId } from '../../contract/keyring.ts';
import { forgetCentralChoice } from './central-access';
import { accountHostKeys, allowHostKeys } from './host-keys';
import { HttpError, json, readJson } from './http';
import { keyringPublicKey, logServiceHost, pageLogId } from './log-service';
import { sealHostConfigSecret, unsealHostConfigSecret } from './oauth-outbound/crypto';
import type { Tendril } from './tendril';

import { HOME_RECOVERY_SLOT, type RecoveryBackup } from './home-recovery-storage';

const headers = { 'Cache-Control': 'private, no-store' };
const seedBytes = (hex: string) => Uint8Array.from(hex.match(/../gu)!, value => parseInt(value, 16));
/** The scope Home's recovery keyring is admitted under (`keyring:recovery` names its keyrings). */
const RECOVERY_SCOPE = 'recovery';

interface HomeLog {
  logId: string;
  paranoid: boolean;
  /** The account's active recovery keyring, if its recovery is on. */
  recovery: { key: string; enrollment: string } | null;
  /** The account a device of the log signed in as, if it is a current member. */
  deviceAccount(publicKey: string): string | null;
  wrapKey(publicKey: string): string | null;
}

/** Home's log as `account`'s recovery reads it: whether it asks approval for devices, and the account's newest recovery keyring (or one nobody is named for). */
async function homeLog(t: Tendril, account: string): Promise<HomeLog | null> {
  const logId = pageLogId(t);
  if (!logId) return null;
  const regs = await logServiceHost(t).service.authorityRegisters(logId);
  let key: string | null = null, madeAt = -1;
  for (const [principal, scope] of regs.keyringScopes) {
    const owner = regs.keyringOwners.get(principal);
    if (scope !== RECOVERY_SCOPE || regs.revoked.has(principal) || (owner?.accountId ?? account) !== account || (owner?.atMs ?? 0) < madeAt) continue;
    key = principal; madeAt = owner?.atMs ?? 0;
  }
  return {
    logId,
    paranoid: approvesNewcomers(regs) !== null,
    recovery: key ? { key, enrollment: await recoveryEnrollmentId(key) } : null,
    deviceAccount: publicKey => { const id = principalOfSubject(deviceSubjectOf(publicKey)); return regs.revoked.has(id) ? null : regs.accounts.get(id) ?? null; },
    wrapKey: publicKey => regs.wrapKeys?.get(principalOfSubject(deviceSubjectOf(publicKey))) ?? null,
  };
}

export async function completeHomeAccess(t: Tendril, account: string, method: unknown): Promise<Response> {
  if (method !== 'hosted' && method !== 'passkey' && method !== 'code') throw new HttpError(400, 'invalid_method');
  const log = await homeLog(t, account);
  const saved = t.db.get<RecoveryBackup | null>(HOME_RECOVERY_SLOT, null);
  if (!log?.recovery || (method !== 'code' && (log.paranoid || saved?.enrollment !== log.recovery.enrollment || !saved[method]))) {
    throw new HttpError(409, 'recovery_pending', 'Your recovery method is still syncing. Try again in a moment.');
  }
  await t.env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'unified', home_later = NULL WHERE id = ? AND access_mode = 'setting-up'").bind(account).run();
  return json({ok:true}, 200, headers);
}

export async function homeRecoveryBackup(t: Tendril, req: Request, account: string, setup?: {accessMode:string | null; privateRecoveryOnly:boolean}): Promise<Response> {
  const input = req.method === 'POST' ? await readJson(req, 32 * 1024) : null;
  const log = await homeLog(t, account);
  // An approval-required Home keeps its recovery key private: no account or passkey copies
  const passkeyStorage = log ? !log.paranoid : Boolean(setup && !setup.privateRecoveryOnly);
  const accountStorage = passkeyStorage && Boolean(t.env.OAUTH_CONFIG_KEY || t.env.HOST_ATTESTATION_KEY);
  const active = log && !log.paranoid ? log.recovery : null;
  const saved = t.db.get<RecoveryBackup | null>(HOME_RECOVERY_SLOT, null);
  const backup = active && saved?.enrollment === active.enrollment ? saved : null;
  if (req.method === 'GET') return json({ ...(setup && {accessMode:setup.accessMode, initializing:!log}), accountStorage, passkeyStorage, enrollment:log?.recovery?.enrollment ?? null, hosted: Boolean(backup?.hosted), passkey: Boolean(backup?.passkey) }, 200, headers);
  if (!input || !log) throw new HttpError(400, 'recovery_request_invalid');
  if (input.action === 'forget') {
    if (saved && input.enrollment === saved.enrollment) t.db.del(HOME_RECOVERY_SLOT);
    return json({ removed: true }, 200, headers);
  }
  if ((input.action === 'save-passkey' || input.action === 'save-hosted') && log.paranoid) throw new HttpError(403, 'private_recovery_only');
  if (!active || input.enrollment !== active.enrollment) throw new HttpError(409, 'recovery_enrollment_changed', 'Open your active Home recovery method and try again.');
  const context = JSON.stringify([account, t.tid, log.logId, active.enrollment]);
  const next: RecoveryBackup = backup ?? { enrollment: active.enrollment };
  if (input.action === 'save-passkey') {
    // Client-side AES-GCM wrapper. The PRF key stays on the client.
    if (typeof input.sealed !== 'string' || !/^[0-9a-f]{120}$/u.test(input.sealed)) throw new HttpError(400, 'recovery_wrapper_invalid');
    t.db.set(HOME_RECOVERY_SLOT, { ...next, passkey: input.sealed });
    return json({ saved: true }, 200, headers);
  }
  if (input.action === 'open-passkey' && backup?.passkey) return json({ sealed: backup.passkey }, 200, headers);
  if (!t.env.OAUTH_CONFIG_KEY && !t.env.HOST_ATTESTATION_KEY) throw new HttpError(503, 'recovery_storage_unconfigured');
  if (input.action === 'save-hosted') {
    if (typeof input.seed !== 'string' || !/^[0-9a-f]{64}$/u.test(input.seed)) throw new HttpError(400, 'recovery_seed_invalid');
    const seed = seedBytes(input.seed);
    try {
      if (principalOfSubject(deviceSubjectOf(await keyringPublicKey(seed, log.logId))) !== active.key) throw new HttpError(409, 'recovery_code_mismatch');
      const hosted = await sealHostConfigSecret(t.env, input.seed, 'home-recovery:' + context);
      t.db.set(HOME_RECOVERY_SLOT, { ...next, hosted });
      // Recovery by signing in is a key the host keeps: whoever chooses it after "Only I hold the
      // key" lets the host keep the others again, which the account's devices then admit
      if (await accountHostKeys(t.env, account) !== 'kept') {
        await allowHostKeys(t.env, account);
        forgetCentralChoice(t);
      }
    } finally { seed.fill(0); }
    return json({ saved: true }, 200, headers);
  }
  if (input.action !== 'open-hosted' || !backup?.hosted?.startsWith('enc:v1:')) throw new HttpError(404, 'recovery_copy_unavailable');
  // Only to a device of this account on Home's log, sealed to the wrap key it published there
  const publicKey = typeof input.publicKey === 'string' ? input.publicKey : '';
  const wrapKey = log.deviceAccount(publicKey) === account ? log.wrapKey(publicKey) : null;
  if (!wrapKey) throw new HttpError(403, 'recovery_owner_device_required');
  const seed = seedBytes(await unsealHostConfigSecret(t.env, backup.hosted, 'home-recovery:' + context));
  try {
    const box = await sealKeyBytes(wrapKey, seed, 'tendriller/home-recovery/v1', JSON.stringify([log.logId, active.enrollment, publicKey]));
    return json({ box }, 200, headers);
  } finally { seed.fill(0); }
}
