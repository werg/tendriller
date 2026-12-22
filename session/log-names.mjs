/**
 * The name a person shows on a page (docs/MEMBERSHIP.md "Names").
 *
 * A signed-in account keeps one confirmed name (the host's `accounts.display_name`); each page keeps
 * the person's choice for it (server/src/page-names.ts): the account's name, a name for that page
 * only, or none (anonymous: others see a short alias of the device key). The name rides in the
 * join fact (Chronolog `join({ displayName })`), so others know a new member by name from its first
 * fact; a member's device puts a changed choice on the log when it opens, once per change; a
 * signed-in guest's writes carry it only once the guest kept it. A visitor without an account is
 * anonymous unless it types a name on an invite screen (kept on this device only). Agents show
 * their handle and never choose.
 *
 * `pageNames(...)` is the device's controller; `nameExtensions` gives pages `name.state` and
 * `name.choose` (the name line, helpers/name-line.mjs).
 */

import { guestWritesOf, registersOf } from './log-grants.mjs';

const SYNC_KEY = 'tendriller/page-name-synced';
const LOCAL_CHOICE_KEY = 'tendriller/page-name-choice';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Chronolog's `validDisplayName`
// eslint-disable-next-line no-control-regex
const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 64 && name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(name);

const refused = (code, message) => Object.assign(Error(`${code}: ${message}`), { code });

/**
 * The name this page shows for the person, given the host's `PageNameInfo` (`log/page` `name`):
 * null when anonymous, or when nothing is known. `chosen` is whether the person (or, for an agent,
 * the host) decided it: a confirmed account name or a choice on this page.
 */
export function pageNameTarget(info) {
  if (!info) return { name: null, chosen: false };
  const choice = info.choice?.choice ?? null;
  if (choice === 'anonymous') return { name: null, chosen: true };
  if (choice === 'page') return { name: validName(info.choice.name) ? info.choice.name : null, chosen: true };
  const name = info.confirmed ?? info.suggested ?? null;
  return { name: validName(name) ? name : null, chosen: choice === 'account' || info.confirmed !== null };
}

/** The name a join of this device carries (undefined: none). */
export function joinDisplayName(info) {
  return pageNameTarget(info).name ?? undefined;
}

/** The name a signed-in guest's writes carry: only one it kept here (undefined: anonymous). */
export function guestDisplayName(info) {
  const choice = info?.choice?.choice;
  return choice === 'account' || choice === 'page' ? pageNameTarget(info).name ?? undefined : undefined;
}

/** This device's name on the page log (its account's), or null. */
export function ownDisplayName(app) {
  return app.members?.().find(m => m.principalHex === app.publicKeyHex)?.displayName ?? null;
}

/**
 * Put the page's chosen name on the log for a member device, best effort and once per change: a
 * target this device already put (or tried to) is not put again, so a name changed elsewhere (the
 * CLI, another page setting) stands until the choice changes. Nothing is put before a choice or a
 * confirmed account name exists.
 */
export async function syncPageName(app, { info, store, force = false }) {
  if (!app.isMember?.() || !info) return { changed: false };
  const { name, chosen } = pageNameTarget(info);
  if (!chosen) return { changed: false };
  const key = `${SYNC_KEY}/${app.logId}`;
  const last = await store?.get(key).then(b => (b ? JSON.parse(textDecoder.decode(b)) : null)).catch(() => null);
  const current = ownDisplayName(app);
  if (current === name || (!force && last?.name === name)) return { changed: false };
  await store?.put(key, textEncoder.encode(JSON.stringify({ name }))).catch(() => {});
  try {
    await app.setDisplayName(name);
    return { changed: true };
  } catch (error) {
    return { changed: false, error: String(error?.code ?? error?.message ?? error).split(':')[0] };
  }
}

/**
 * The device's name controller for an open page. `fetchName(body?)` reaches the host's
 * `_tendril/log/name` (GET without a body); `renewGuest()` signs the guest in again so its writes
 * carry the new choice. A visitor without an account keeps its choice on this device.
 */
export function pageNames({ app, page, store, fetchName, renewGuest }) {
  let info = page?.name ?? null;
  const signedIn = Boolean(page?.accountId);
  const agent = page?.role === 'agent';
  const localKey = `${LOCAL_CHOICE_KEY}/${app.logId}`;
  const local = async () => {
    const bytes = await store?.get(localKey).catch(() => null);
    return bytes ? JSON.parse(textDecoder.decode(bytes)) : null;
  };
  const current = async () => {
    if (signedIn) return info;
    const choice = await local();
    return choice ? { confirmed: null, suggested: null, choice } : null;
  };
  const state = async () => {
    const now = await current();
    const { name } = pageNameTarget(now);
    const member = app.isMember?.() === true;
    const opensToGuests = guestWritesOf(registersOf(app)) !== null;
    const guest = !member && signedIn && opensToGuests;
    return {
      // member: on the page log; guest: writes without joining; visitor: reads (or joins by invite)
      mode: agent ? 'agent' : member ? 'member' : guest ? 'guest' : 'visitor',
      signedIn,
      /** The account this device is signed in as here (what its writes carry as `tx.account`), or null. */
      account: page?.accountId ?? null,
      name,
      suggested: now?.suggested ?? null,
      confirmed: now?.confirmed ?? null,
      choice: now?.choice?.choice ?? null,
      /** Whether the first-connect line was answered here (any choice). */
      acknowledged: agent || now?.choice != null,
      /** How others see this device when it shows no name. */
      alias: String(app.publicKeyHex ?? '').slice(0, 4),
      /** Whether this device may write here without joining (an open page's guest writes). */
      guestWrites: !member && opensToGuests,
      /** The name on the page log now (members). */
      onLog: member ? ownDisplayName(app) : null,
    };
  };
  /**
   * Choose: `{ choice: 'account', name? }` (the account's name everywhere; without `name`, keep
   * what the line showed), `{ choice: 'page', name }` (this page only) or `{ choice: 'anonymous' }`.
   * A member's device puts it on the log at once; a guest's later writes carry it.
   */
  const choose = async (/** @type {{ choice?: any, name?: string }} */ { choice, name } = {}) => {
    if (agent) throw refused('PAGE_NAME_AGENT', 'An agent appears under its handle');
    if (!['account', 'page', 'anonymous'].includes(choice)) throw refused('PAGE_NAME_CHOICE', "Choose 'account', 'page' or 'anonymous'");
    const trimmed = typeof name === 'string' ? name.trim() : undefined;
    if (trimmed !== undefined && !validName(trimmed)) throw refused('PAGE_NAME_INVALID', 'A name is 1 to 64 characters, with no control characters');
    if (signedIn) {
      info = await fetchName({ choice, ...(trimmed !== undefined ? { name: trimmed } : {}) });
    } else {
      // No account: the choice stays on this device
      if (choice !== 'anonymous' && trimmed === undefined) throw refused('PAGE_NAME_MISSING', 'Type a name, or stay anonymous');
      const kept = choice === 'anonymous' ? { choice } : { choice: 'page', name: trimmed };
      await store?.put(localKey, textEncoder.encode(JSON.stringify(kept)));
    }
    const now = await current();
    if (app.isMember?.()) await syncPageName(app, { info: now, store, force: true });
    else await renewGuest?.();
    return state();
  };
  /** Ask the host again (another device or page changed the account's name). */
  const refresh = async () => {
    if (!signedIn || agent) return state();
    info = await fetchName().catch(() => info);
    await syncPageName(app, { info, store });
    return state();
  };
  return {
    state, choose, refresh,
    /** The name a join carries now. */
    joinName: async () => joinDisplayName(await current()),
    /** The name a signed-in guest's writes carry now. */
    guestName: async () => guestDisplayName(await current()),
    /** Put a changed choice on the log (members), once per change. */
    sync: async () => syncPageName(app, { info: await current(), store }),
  };
}

/** `name.state`, `name.choose`, `name.refresh` for pages (the name line). */
export function nameExtensions(names) {
  return {
    methods: {
      'name.state': () => names.state(),
      'name.choose': choice => names.choose(choice),
      'name.refresh': () => names.refresh(),
    },
    // Choosing one's own name is reading the page as oneself: visitors and guests may too
    access: { 'name.state': 'read', 'name.choose': 'read', 'name.refresh': 'read' },
  };
}
