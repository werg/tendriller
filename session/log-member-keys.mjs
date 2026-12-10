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
 * key on the log and a lockbox of the current epoch of every key group it holds that this device can
 * key. A sync delivers any missing lockbox; anything still missing afterwards throws
 * `MEMBER_KEYS_NOT_STORED`, so the caller can show the error and let the person try again.
 */
export async function confirmMemberKeys(app, principalHex) {
  const registers = () => app.session.authority?.latest().registers;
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
