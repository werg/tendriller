// "Set up" means the host holds it: a keyring this device enrolls (a passkey, Home's keyring, a
// Home recovery code, central access) is shown as on only once the host has stored its admission,
// its wrap key and a lockbox of every key group it holds.
//
// Chronolog's `admitMember` / `enrollKeyring` already wait for the device's key delivery. Two cases
// remain, and both are handled here:
// - an enrollment that failed part way (the admission settled, the wrap key or the lockboxes did
//   not) leaves a keyring on the log without keys, and enrolling again finds it already a member;
//   `confirmMemberKeys` then finishes what is missing and checks the host holds it all, instead of
//   answering "done";
// - while an enrollment runs, and after one failed, the log already names the keyring: the
//   admission state marks it `settingUp` (`keyringsSettingUp`), so views keep "Setting up…" (or offer
//   to try again) instead of "on".
import { bytesToHex } from '@chronolog/peer-session';

const refused = (code, message) => Object.assign(new Error(message), { code });

/** Per session: keyrings this device started enrolling and has not confirmed yet, and who listens. */
const pending = new WeakMap();
function entry(app) {
  let e = pending.get(app);
  if (!e) pending.set(app, e = { keys: new Set(), listeners: new Set() });
  return e;
}
function changed(e) {
  for (const listener of [...e.listeners]) { try { listener(); } catch { /* A listener's failure is its own. */ } }
}

/** The keyrings (public key hex) this device is enrolling, or whose enrollment failed and is not confirmed yet. */
export function keyringsSettingUp(app) {
  return pending.get(app)?.keys ?? new Set();
}

/** Call `listener` whenever the set of keyrings being set up changes. Returns a stop function. */
export function onKeyringSetup(app, listener) {
  const e = entry(app);
  e.listeners.add(listener);
  return () => { e.listeners.delete(listener); };
}

/**
 * Run `work` (the enrollment of the keyring `principalHex`) with the keyring marked as being set up.
 * It stays marked if `work` fails, so a keyring the log names but the host may hold no keys for is
 * never shown as on; a later enrollment that succeeds clears it.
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
 * Wait until the host holds what the member `principalHex` needs to open what it holds: its wrap
 * key on the log (published now with `keyring`, the member's own identity, when it is missing) and a
 * lockbox of the current epoch of every key group it holds that this device can key. A sync
 * delivers any missing lockbox; anything still missing afterwards throws
 * `MEMBER_KEYS_NOT_STORED`, so the caller can show the error and let the person try again.
 */
export async function confirmMemberKeys(app, principalHex, { keyring = null } = {}) {
  const registers = () => app.session.authority?.latest().registers;
  if (!registers()?.wrapKeys.get(principalHex) && keyring?.publicKeyHex === principalHex) {
    const res = await app.session.submitAuthorityAs(keyring, [{ relation: 'wrap_key', wrapKeyHex: bytesToHex(keyring.wrapPublicKey) }]);
    if (!res.ok) throw refused(res.code ?? 'MEMBER_KEYS_NOT_STORED', `The host did not take the keyring's key (${res.code ?? 'refused'}). Try again.`);
  }
  await app.sync();
  const regs = registers();
  if (!regs?.wrapKeys.get(principalHex)) throw refused('MEMBER_KEYS_NOT_STORED', 'The host does not have the keyring\'s key yet. Check your connection and try again.');
  const wanted = [];
  for (const [group, g] of regs.groups) {
    if (app.holdsGroup(group, principalHex) && app.session.getGroupKey(group, g.currentEpoch) !== null) {
      wanted.push({ group, epoch: g.currentEpoch, recipientHex: principalHex });
    }
  }
  if (wanted.length === 0) return;
  const held = await app.session.lockboxPresence(wanted);
  if (wanted.some(w => !held.has(`${w.group}@${w.epoch}:${w.recipientHex}`))) {
    throw refused('MEMBER_KEYS_NOT_STORED', 'The host does not hold the page keys for it yet. Check your connection and try again.');
  }
}
