// Canonical Personal Home, owner account, browser session and request origin are checked by
// home-account-api. Every copy is scoped to the signed enrollment that created it.
import { verifyHostAttestationV2, type HostAttestationPayload } from '@chronolog/authority';
import { sealKeyBytes } from '../../contract/key-envelope.mjs';
import { deriveKeyringKeys } from '../../contract/keyring.mjs';
import { decodeRequestControlRecord, withControlMutation } from './control/engine';
import { readControlState } from './control/replay';
import { admissionPolicy, isBlocked, isParanoid, isReader } from './control/state';
import { hostAttestationKey } from './host-attestation';
import { HttpError, json, readJson } from './http';
import { sealHostConfigSecret, unsealHostConfigSecret } from './oauth-outbound/crypto';
import type { Tendril } from './tendril';

import { activeBackupEnrollment, HOME_RECOVERY_SLOT, homeRecoveryAuthority, type RecoveryBackup } from './home-recovery-storage';

const headers = { 'Cache-Control': 'private, no-store' };
const seedBytes = (hex: string) => Uint8Array.from(hex.match(/../gu)!, value => parseInt(value, 16));

export async function completeHomeAccess(t: Tendril, account: string, method: unknown): Promise<Response> {
  if (method !== 'hosted' && method !== 'passkey' && method !== 'code') throw new HttpError(400, 'invalid_method');
  return withControlMutation(t, async () => {
    const state = await readControlState(t);
    const authority = homeRecoveryAuthority(state);
    const recovery = authority?.recovery;
    const saved = t.db.get<RecoveryBackup | null>(HOME_RECOVERY_SLOT, null);
    if (!state || !authority?.available || !recovery || !isReader(state, recovery.key, t.now()) ||
      (method !== 'code' && (!activeBackupEnrollment(state, t.now()) || saved?.enrollment !== recovery.enrollment || !saved[method]))) {
      throw new HttpError(409, 'recovery_pending', 'Your recovery method is still syncing. Try again in a moment.');
    }
    await t.env.ACCOUNTS.prepare("UPDATE accounts SET access_mode = 'unified' WHERE id = ? AND access_mode = 'setting-up'").bind(account).run();
    return json({ok:true}, 200, headers);
  });
}

export async function homeRecoveryBackup(t: Tendril, req: Request, account: string, setup?: {accessMode:string | null; privateRecoveryOnly:boolean}): Promise<Response> {
  const input = req.method === 'POST' ? await readJson(req, 32 * 1024) : null;
  const perform = async () => {
    const state = await readControlState(t);
    const authority = homeRecoveryAuthority(state);
    const passkeyStorage = state ? !isParanoid(state) : Boolean(setup && !setup.privateRecoveryOnly);
    const accountStorage = passkeyStorage && Boolean(t.env.OAUTH_CONFIG_KEY || t.env.HOST_ATTESTATION_KEY);
    const active = activeBackupEnrollment(state, t.now());
    const saved = t.db.get<RecoveryBackup | null>(HOME_RECOVERY_SLOT, null);
    const backup = active && saved?.enrollment === active.enrollment ? saved : null;
    if (req.method === 'GET') return json({ ...(setup && {accessMode:setup.accessMode, initializing:!state}), accountStorage, passkeyStorage, enrollment:authority?.recovery?.enrollment ?? null, hosted: Boolean(backup?.hosted), passkey: Boolean(backup?.passkey) }, 200, headers);
    if (!input || !state) throw new HttpError(400, 'recovery_request_invalid');
    if (input.action === 'forget') {
      if (saved && input.enrollment === saved.enrollment) t.db.del(HOME_RECOVERY_SLOT);
      return json({ removed: true }, 200, headers);
    }
    if ((input.action === 'save-passkey' || input.action === 'save-hosted') && isParanoid(state)) throw new HttpError(403, 'private_recovery_only');
    if (!active || input.enrollment !== active.enrollment) throw new HttpError(409, 'recovery_enrollment_changed', 'Open your active Home recovery method and try again.');
    const context = JSON.stringify([account, t.tid, state.logId, active.enrollment]);
    const next = backup ?? { enrollment: active.enrollment };
    if (input.action === 'save-passkey') {
      // Client-side AES-GCM wrapper. The PRF key stays on the client.
      if (typeof input.sealed !== 'string' || !/^[0-9a-f]{120}$/u.test(input.sealed)) throw new HttpError(400, 'recovery_wrapper_invalid');
      t.db.set(HOME_RECOVERY_SLOT, { ...next, passkey: input.sealed });
      return json({ saved: true }, 200, headers);
    }
    if (input.action === 'open-passkey' && backup?.passkey) return json({ sealed: backup.passkey }, 200, headers);
    if (input.action === 'remove-hosted') {
      t.db.set(HOME_RECOVERY_SLOT, { enrollment: active.enrollment, ...(next.passkey ? {passkey:next.passkey} : {}) });
      return json({ removed: true }, 200, headers);
    }
    if (!t.env.OAUTH_CONFIG_KEY && !t.env.HOST_ATTESTATION_KEY) throw new HttpError(503, 'recovery_storage_unconfigured');
    if (input.action === 'save-hosted') {
      if (typeof input.seed !== 'string' || !/^[0-9a-f]{64}$/u.test(input.seed)) throw new HttpError(400, 'recovery_seed_invalid');
      const seed = seedBytes(input.seed);
      try {
        const keys = await deriveKeyringKeys(seed, state.logId);
        try { if (keys.publicKey !== active.key) throw new HttpError(409, 'recovery_code_mismatch'); }
        finally { keys.wipe(); }
        const hosted = await sealHostConfigSecret(t.env, input.seed, 'home-recovery:' + context);
        if (!hosted.startsWith('enc:v1:')) throw new HttpError(503, 'recovery_storage_unconfigured');
        t.db.set(HOME_RECOVERY_SLOT, { ...next, hosted });
      } finally { seed.fill(0); }
      return json({ saved: true }, 200, headers);
    }
    if (input.action !== 'open-hosted' || !backup?.hosted?.startsWith('enc:v1:')) throw new HttpError(404, 'recovery_copy_unavailable');
    const proof = decodeRequestControlRecord<{payload:HostAttestationPayload;signature:string}>(input.attestation);
    const key = hostAttestationKey(t.env);
    const p = proof?.payload;
    const policy = admissionPolicy(state);
    if (!key || policy?.hostKey !== key || !p || p.pageId !== t.tid || p.accountId !== account || p.subject !== 'device' || p.inviteId || p.grant === 'pass' ||
        typeof p.wrapKey !== 'string' || isBlocked(state, p.publicKey) || authority?.retiredDevices?.[p.publicKey] ||
        state.control.roster.removedMembers.includes(p.publicKey) || policy?.removed?.includes(p.publicKey) || !await verifyHostAttestationV2(proof, key, { logId: state.logId, atMs: t.now() })) {
      throw new HttpError(403, 'recovery_owner_device_required');
    }
    const seed = seedBytes(await unsealHostConfigSecret(t.env, backup.hosted, 'home-recovery:' + context));
    try {
      const box = await sealKeyBytes(p.wrapKey, seed, 'tendriller/home-recovery/v1', JSON.stringify([state.logId, active.enrollment, p.publicKey]));
      return json({ box }, 200, headers);
    } finally { seed.fill(0); }
  };
  return req.method === 'GET' ? perform() : withControlMutation(t, perform);
}
