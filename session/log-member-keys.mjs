// "Set up" means the host holds it: a keyring this device enrolls (a passkey, Home's keyring, a
// Home recovery code, central access) is shown as on only once the host has stored its admission,
// its wrap key and a lockbox of every key group it holds.
//
// A keyring whose secret this device holds (a passkey, Home's keyring, a recovery code) is enrolled
// with Chronolog's `enrollKeyring`, which is idempotent and repairing: enrolling again stores the
// wrap key or lockboxes the host lacks (one the host lost included), checks each lockbox opens with
// the keyring's keys, and answers only once the host holds them all (else `MEMBER_KEYS_NOT_STORED`;
// a slot holding something else is refused, never replaced). Two cases remain, handled here:
// - central access, whose keyring's secret is the host's: `confirmMemberKeys` checks, by the
//   host's lockbox presence, that it holds a lockbox of every group the keyring holds;
// - while an enrollment runs, and after one failed, the log already names the keyring: the
//   admission state marks it `settingUp` (`keyringsSettingUp`), so views keep "Setting up…" (or offer
//   to try again) instead of "on".
import { deviceSubjectOf, evaluateLogAuthority, groupAdmits, sealGroupLockbox } from '@chronolog/peer-session/log-service';
import { principalOfSubject } from '@chronolog/peer-session';
import { PAGE, accountRoleOf, registersOf } from './log-grants.mjs';
import { confirmWithCode } from './log-approval.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {{ readonly keys: Set<string>, readonly listeners: Set<() => void> }} KeyringSetup */
/** @typedef {import('@chronolog/peer-session/log-service').AuthorityAssertion} AuthorityAssertion */
/** @typedef {Parameters<import('@chronolog/peer-session/log-service').LogServiceApi['openLog']>[0]} OpenLogParams */
/** @typedef {{ readonly keyring: string, readonly wrapKey: string, readonly assertions: readonly AuthorityAssertion[] }} FirstKeyring A keyring that is on a log from its first entry: its public keys, and what admits it there. */
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const hexBytes = (/** @type {string} */ hex) => Uint8Array.from(hex.match(/../gu) ?? [], b => parseInt(b, 16));

/**
 * For the request that makes a log: the first keys of its groups, sealed to a keyring that is on it
 * from its first entry, of each group whose policy admits it. The page then never exists without a
 * way in for the owner's other devices, whatever becomes of the one that made it.
 * @param {{ readonly genesis: OpenLogParams['genesis'], readonly entries?: readonly import('@chronolog/peer-session').LogEntry[] }} params
 * @param {readonly FirstKeyring[]} keyrings
 * @param {readonly { readonly group: string, readonly key: Uint8Array }[]} keys
 */
export function firstLockboxes({ genesis, entries }, keyrings, keys) {
  if (!keyrings.length) return Promise.all([]);
  const { registers } = evaluateLogAuthority(genesis, entries ?? []);
  return Promise.all(keyrings.flatMap(({ keyring, wrapKey }) => {
    const id = principalOfSubject(deviceSubjectOf(keyring));
    return keys.filter(k => groupAdmits(genesis, registers, k.group, id)).map(k => sealGroupLockbox({
      logId: genesis.logId, group: k.group, epochKey: k.key, recipientHex: id, recipientWrapPublicKey: hexBytes(wrapKey),
    }));
  }));
}

/**
 * Per session: keyrings this device started enrolling and has not confirmed yet, and who listens.
 * @type {WeakMap<LogApplicationSession, KeyringSetup>}
 */
const pending = new WeakMap();
/** @param {LogApplicationSession} app */
function entry(app) {
  let e = pending.get(app);
  if (!e) pending.set(app, e = { keys: new Set(), listeners: new Set() });
  return e;
}
/** @param {KeyringSetup} e */
function changed(e) {
  for (const listener of [...e.listeners]) { try { listener(); } catch { /* A listener's failure is its own. */ } }
}

/**
 * The keyrings (public key hex) this device is enrolling, or whose enrollment failed and is not confirmed yet.
 * @param {LogApplicationSession} app
 * @returns {ReadonlySet<string>}
 */
export function keyringsSettingUp(app) {
  return pending.get(app)?.keys ?? new Set();
}

/**
 * Call `listener` whenever the set of keyrings being set up changes. Returns a stop function.
 * @param {LogApplicationSession} app
 * @param {() => void} listener
 */
export function onKeyringSetup(app, listener) {
  const e = entry(app);
  e.listeners.add(listener);
  return () => { e.listeners.delete(listener); };
}

/**
 * Run `work` (the enrollment of the keyring `principalHex`) with the keyring marked as being set up.
 * It stays marked if `work` fails, so a keyring the log names but the host may hold no keys for is
 * never shown as on; a later enrollment that succeeds clears it.
 * @template T
 * @param {LogApplicationSession} app
 * @param {string} principalHex
 * @param {() => T | Promise<T>} work
 * @returns {Promise<T>}
 */
export async function settingUpKeyring(app, principalHex, work) {
  const e = entry(app);
  e.keys.add(principalHex);
  changed(e);
  const value = await work();
  e.keys.delete(principalHex);
  changed(e);
  return value;
}

/**
 * A page that asks for approval of each device: its recovery code lets this device in. The code's
 * keyring is an owner there and signs the approval itself, so nobody else has to be online and
 * nothing the host says decides it: the device gets its account's role where the host attested the
 * account and the page gives it one, else (another account, or no attestation) an owner's role of
 * its own. Whoever holds the code gets in, which is why it is replaced after use. Answers false
 * while other approvers have to confirm still (a quorum).
 * @param {LogApplicationSession} app
 * @param {import('./log-primitives.mjs').LogPrincipalIdentity} keyring
 */
export async function approveWithKeyring(app, keyring) {
  const unknownKeyring = (/** @type {unknown} */ code) =>
    code === 'AUTHORITY_UNAUTHORIZED' || code === 'AUTHORITY_NOT_MEMBER' || code === 'AUTHORITY_SIGNER_UNKNOWN' || code === 'AUTHORITY_DEVICE_REVOKED';
  const device = app.id;
  const knownMember = app.members().find(m => m.principalHex === keyring.id);
  const canReadAuthority = app.isMember() || app.status?.standing === null;
  if (canReadAuthority && !knownMember?.capabilities.includes('admit')) {
    throw refused('RECOVERY_CODE_UNKNOWN', 'This code does not open this page.');
  }
  const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === device);
  if (request && accountRoleOf(registersOf(app), request.accountId)) {
    return confirmWithCode(app, keyring);
  }
  const standing = app.status?.standing ?? null;
  const waiting = standing?.waits === true;
  const hasOwnerRole = (standing?.grants ?? []).some(g => g.target === PAGE && (g.role === 'owner' || g.role === 'admin'));
  const tryApproveJoinWith = async () => {
    const { applied } = await app.approveJoinWith(keyring);
    if (applied) await app.sync();
    return applied;
  };
  if (waiting && (hasOwnerRole || standing?.approval !== null) && typeof app.approveJoinWith === 'function') {
    try {
      return await tryApproveJoinWith();
    } catch (error) {
      const code = /** @type {{ code?: unknown } | null} */ (error)?.code;
      if (unknownKeyring(code)) throw refused('RECOVERY_CODE_UNKNOWN', 'This code does not open this page.');
      // Waiting device's account has no role on the page: fall through to explicit owner approval
    }
  }
  const assertions = request || waiting
    ? [{ relation: /** @type {const} */ ('approve_join'), principalHex: device, role: 'owner' }]
    : [{ relation: /** @type {const} */ ('admit'), principalHex: device }, { relation: /** @type {const} */ ('grant'), subject: deviceSubjectOf(device), role: 'owner', target: PAGE }];
  const res = await app.session.submitAuthorityAs(keyring, assertions);
  if (res.ok !== true) {
    if (res.code === 'AUTHORITY_QUORUM_REQUIRED' && waiting && typeof app.approveJoinWith === 'function') {
      try { return await tryApproveJoinWith(); } catch (error) {
        const code = /** @type {{ code?: unknown } | null} */ (error)?.code;
        if (unknownKeyring(code)) throw refused('RECOVERY_CODE_UNKNOWN', 'This code does not open this page.');
        throw error;
      }
    }
    if (unknownKeyring(res.code)) throw refused('RECOVERY_CODE_UNKNOWN', 'This code does not open this page.');
    throw refused('RECOVERY_CODE_APPROVAL', `Your recovery code could not approve this device (${res.code}).`);
  }
  await app.sync();
  return true;
}

/**
 * Wait until the host holds what the member `principalHex` needs to open what it holds: its wrap
 * key on the log and a lockbox of the current epoch of every key group it holds that this device can
 * key. A sync delivers any missing lockbox; anything still missing afterwards throws
 * `MEMBER_KEYS_NOT_STORED`, so the caller can show the error and let the person try again.
 * @param {LogApplicationSession} app
 * @param {string} principalHex
 * @returns {Promise<void>}
 */
export async function confirmMemberKeys(app, principalHex) {
  const id = principalOfSubject(deviceSubjectOf(principalHex));
  const registers = () => app.session.authority?.latest().registers;
  if (!registers()?.wrapKeys.get(id)) await app.sync();
  const regs = registers();
  const wrapKeyHex = regs?.wrapKeys.get(id);
  if (!regs || !wrapKeyHex) throw refused('MEMBER_KEYS_NOT_STORED', 'The host does not have the keyring\'s key yet. Check your connection and try again.');
  const wanted = [];
  for (const [group, g] of regs.groups) {
    if (!app.holdsGroup(group, id)) continue;
    for (const epoch of g.epochs.keys()) {
      if (app.session.getGroupKey(group, epoch) !== null) wanted.push({ group, epoch, recipientHex: id });
    }
  }
  if (wanted.length === 0) return;
  let held = await app.session.lockboxPresence(wanted);
  const missing = wanted.filter(w => !held.has(`${w.group}@${w.epoch}:${w.recipientHex}`));
  if (missing.length > 0 && (app.can('admit') || app.can('deliver_keys'))) {
    const wrapPublicKey = hexBytes(wrapKeyHex);
    const boxes = [];
    for (const { group, epoch } of missing) {
      const key = app.session.getGroupKey(group, epoch);
      if (!key) continue;
      boxes.push(await sealGroupLockbox({
        logId: app.logId, group, epochKey: key.key,
        recipientHex: id, recipientWrapPublicKey: wrapPublicKey,
      }));
    }
    if (boxes.length > 0) {
      try { await app.session.storeLockboxes(boxes); } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        throw Object.assign(refused('MEMBER_KEYS_NOT_STORED', `The host did not take the page keys yet (${cause}). Check your connection and try again.`), { cause: error });
      }
      held = await app.session.lockboxPresence(wanted);
    }
  }
  if (wanted.some(w => !held.has(`${w.group}@${w.epoch}:${w.recipientHex}`))) {
    throw refused('MEMBER_KEYS_NOT_STORED', 'The host does not hold the page keys for it yet. Check your connection and try again.');
  }
}
