/**
 * How a page shows who someone is. A member (or a signed-in guest) that chose a name shows it
 * (`display_name` on the page log, `tx.guest.displayName` for a guest's write); everyone else is
 * anonymous: "Anonymous" with a short alias derived from its key, never its account. An agent with
 * no name shows its handle when the caller knows it.
 */

/** A stable short alias for a key: its first four hex digits (never the account). */
export function keyAlias(publicKeyHex: string | null | undefined): string | null {
  const hex = String(publicKeyHex ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return hex.length >= 4 ? hex.slice(0, 4) : null;
}

/** "Anonymous · 3f2a" (or "Anonymous" with no key). */
export function anonymousLabel(publicKeyHex: string | null | undefined): string {
  const alias = keyAlias(publicKeyHex);
  return alias ? `Anonymous · ${alias}` : 'Anonymous';
}

/** A member of `members()`, or a guest's write. */
export interface NamedMember {
  displayName?: string | null;
  guest?: { readonly displayName?: string | null } | null;
  principalHex?: string;
  publicKey?: string;
  author?: string;
}

/**
 * The label for a member of `members()` (`{ principalHex, displayName?, accountId? }`) or a
 * guest's write (`{ author, guest: { displayName? } }`): its chosen name, else `handle` (an agent's,
 * when known), else its anonymous alias.
 */
export function memberLabel(
  member: NamedMember | null | undefined,
  { handle }: { handle?: string | null } = {},
): string {
  const name = typeof member?.displayName === 'string' && member.displayName.trim()
    ? member.displayName
    : typeof member?.guest?.displayName === 'string' && member.guest.displayName.trim()
      ? member.guest.displayName
      : null;
  if (name) return name;
  if (handle) return String(handle);
  return anonymousLabel(member?.principalHex ?? member?.publicKey ?? member?.author);
}

/** Labels by lowercase key for a `members()` list: `Map<keyHex, label>`. */
export function memberLabels<M extends NamedMember>(
  members: Iterable<M> | null | undefined,
  { handleOf }: { handleOf?: (member: M) => string | null | undefined } = {},
): Map<string, string> {
  const out = new Map<string, string>();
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
export function validName(name: unknown): name is string {
  // eslint-disable-next-line no-control-regex
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME && name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(name);
}

/**
 * Bind a page session's 64-hex principal identity and admission roster into reusable `isMe`,
 * `nameOf`, and `resolve` helpers (replacing hand-rolled identity logic across templates).
 */
export function bindSessionIdentity(
  session: {
    readonly id?: string | null;
    readonly identity?: {
      readonly id?: string | null;
      readonly principalId?: string | null;
      readonly publicKey?: string | null;
    } | null;
  },
  {
    getMembers = () => [],
    setResolver = null,
  }: {
    getMembers?: () => Iterable<NamedMember & {
      readonly principalId?: string;
      readonly self?: boolean;
      readonly label?: string | null;
      readonly subject?: string | null;
    }> | null | undefined;
    setResolver?: ((fn: (key: string) => { name: string; kind?: string } | null) => void) | null;
  } = {},
) {
  const principalId = String(session?.identity?.principalId ?? session?.identity?.id ?? session?.id ?? session?.identity?.publicKey ?? '').toLowerCase();
  const publicKey = String(session?.identity?.publicKey ?? '').toLowerCase();
  const isMe = (value: unknown): boolean => {
    if (typeof value !== 'string' || !value) return false;
    const low = value.toLowerCase();
    return (Boolean(principalId) && low === principalId) || (Boolean(publicKey) && low === publicKey);
  };
  const findMember = (low: string) => {
    for (const m of getMembers() ?? []) {
      const mId = String(m?.principalId ?? m?.principalHex ?? m?.publicKey ?? '').toLowerCase();
      if (mId && mId === low) return m;
    }
    return null;
  };
  const resolve = (key: string): { name: string; kind?: string } | null => {
    if (!key) return null;
    const low = String(key).toLowerCase();
    if (isMe(low)) return { name: 'You' };
    const hit = findMember(low);
    if (!hit) return null;
    if (hit.self) return { name: 'You' };
    const name = hit.displayName?.trim() || hit.label?.trim() || anonymousLabel(low);
    return { name, ...(hit.subject ? { kind: hit.subject } : {}) };
  };
  const nameOf = (key: string | null | undefined): string => {
    if (!key) return 'Anonymous';
    return resolve(key)?.name ?? anonymousLabel(key);
  };
  if (typeof setResolver === 'function') setResolver(resolve);
  return Object.freeze({ principalId, publicKey, isMe, nameOf, resolve });
}
