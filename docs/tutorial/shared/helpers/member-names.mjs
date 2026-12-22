/**
 * How a page shows who someone is. A member (or a signed-in guest) that chose a name shows it
 * (`display_name` on the page log, `tx.guest.displayName` for a guest's write); everyone else is
 * anonymous: "Anonymous" with a short alias derived from its key, never its account. An agent with
 * no name shows its handle when the caller knows it.
 */

/** A stable short alias for a key: its first four hex digits (never the account). */
export function keyAlias(publicKeyHex) {
  const hex = String(publicKeyHex ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return hex.length >= 4 ? hex.slice(0, 4) : null;
}

/** "Anonymous · 3f2a" (or "Anonymous" with no key). */
export function anonymousLabel(publicKeyHex) {
  const alias = keyAlias(publicKeyHex);
  return alias ? `Anonymous · ${alias}` : 'Anonymous';
}

/**
 * The label for a member of `members()` (`{ principalHex, displayName?, accountId? }`) or a
 * guest's write (`{ author, guest: { displayName? } }`): its chosen name, else `handle` (an agent's,
 * when known), else its anonymous alias.
 * @param {any} member
 * @param {{ handle?: any }} [options]
 */
export function memberLabel(member, { handle } = {}) {
  const name = typeof member?.displayName === 'string' && member.displayName.trim()
    ? member.displayName
    : typeof member?.guest?.displayName === 'string' && member.guest.displayName.trim() ? member.guest.displayName : null;
  if (name) return name;
  if (handle) return String(handle);
  return anonymousLabel(member?.principalHex ?? member?.publicKey ?? member?.author);
}

/**
 * Labels by lowercase key for a `members()` list: `Map<keyHex, label>`.
 * @param {any} members
 * @param {{ handleOf?: any }} [options]
 */
export function memberLabels(members, { handleOf } = {}) {
  const out = new Map();
  for (const m of members ?? []) {
    const key = String(m?.principalHex ?? m?.publicKey ?? '').toLowerCase();
    if (!key) continue;
    out.set(key, memberLabel(m, { handle: handleOf?.(m) ?? null }));
  }
  return out;
}

/** The longest name, in UTF-16 code units (Chronolog's `MAX_DISPLAY_NAME`). */
export const MAX_NAME = 64;

/** A name a person may use: 1 to 64 characters, not only spaces, no control characters (Chronolog's `validDisplayName`). */
export function validName(name) {
  // eslint-disable-next-line no-control-regex
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME && name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(name);
}
