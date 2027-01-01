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

import { guestWritesOf, registersOf } from './log-grants.ts';
import type { BytesStore } from '@chronolog/peer-session';
import type { Caught, LogApplicationSession, OwnerAccess } from './log-primitives.ts';

export type PageNameChoice =
  | { readonly choice: 'account' }
  | { readonly choice: 'page'; readonly name: string }
  | { readonly choice: 'anonymous' };

/** What the name line gives (`names.choose`) and the host's name route takes. */
export interface PageNameChoiceInput {
  readonly choice: PageNameChoice['choice'];
  readonly name?: string;
}

/** What the host says of the signed-in person's name for a page (server/src/page-names.ts). */
export interface PageNameInfo {
  confirmed: string | null;
  suggested: string | null;
  choice: PageNameChoice | null;
}

/** What the name line shows. */
export interface PageNameState {
  /** member: on the page log; guest: writes without joining; visitor: reads (or joins by invite). */
  mode: 'member' | 'guest' | 'visitor' | 'agent';
  signedIn: boolean;
  /** The account this device is signed in as here (what its writes carry as `tx.account`). */
  account: string | null;
  name: string | null;
  suggested: string | null;
  confirmed: string | null;
  choice: PageNameChoice['choice'] | null;
  /** Whether the first-connect line was answered here (any choice). */
  acknowledged: boolean;
  /** How others see this device when it shows no name. */
  alias: string;
  /** Whether this device may write here without joining. */
  guestWrites: boolean;
  /** The name on the page log now (members). */
  onLog: string | null;
}

export interface NameSyncResult {
  readonly changed: boolean;
  readonly error?: string;
}

/** The device's name controller for an open page (`pageNames`). */
export interface PageNames {
  state: () => Promise<PageNameState>;
  choose: (choice: PageNameChoiceInput) => Promise<PageNameState>;
  refresh: () => Promise<PageNameState>;
  /** The name a join carries now. */
  joinName: () => Promise<string | undefined>;
  /** The name a signed-in guest's writes carry now. */
  guestName: () => Promise<string | undefined>;
  /** Put a changed choice on the log (members), once per change. */
  sync: () => Promise<NameSyncResult>;
}

export type NamedSession = Pick<LogApplicationSession, 'members' | 'publicKeyHex'>;

const SYNC_KEY = 'tendriller/page-name-synced';
const LOCAL_CHOICE_KEY = 'tendriller/page-name-choice';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Chronolog's `validDisplayName`
// eslint-disable-next-line no-control-regex
const validName = (name: unknown): name is string => typeof name === 'string' && name.length > 0 && name.length <= 64 && name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(name);

const refused = (code: string, message: string) => Object.assign(Error(`${code}: ${message}`), { code });

/**
 * The name this page shows for the person, given the host's `PageNameInfo` (`log/page` `name`):
 * null when anonymous, or when nothing is known. `chosen` is whether the person (or, for an agent,
 * the host) decided it: a confirmed account name or a choice on this page.
 */
export function pageNameTarget(info: PageNameInfo | null | undefined): { readonly name: string | null; readonly chosen: boolean } {
  if (!info) return { name: null, chosen: false };
  const kept = info.choice, choice = kept?.choice ?? null;
  if (choice === 'anonymous') return { name: null, chosen: true };
  if (kept?.choice === 'page') return { name: validName(kept.name) ? kept.name : null, chosen: true };
  const name = info.confirmed ?? info.suggested ?? null;
  return { name: validName(name) ? name : null, chosen: choice === 'account' || info.confirmed !== null };
}

/**
 * The name a join of this device carries (undefined: none).
 */
export function joinDisplayName(info: PageNameInfo | null | undefined): string | undefined {
  return pageNameTarget(info).name ?? undefined;
}

/**
 * The name a signed-in guest's writes carry: only one it kept here (undefined: anonymous).
 */
export function guestDisplayName(info: PageNameInfo | null | undefined): string | undefined {
  const choice = info?.choice?.choice;
  return choice === 'account' || choice === 'page' ? pageNameTarget(info).name ?? undefined : undefined;
}

/**
 * This device's name on the page log (its account's), or null.
 */
export function ownDisplayName(app: NamedSession): string | null {
  const self = (app as { readonly id?: string; readonly publicKeyHex?: string }).id ?? app.publicKeyHex;
  return app.members?.().find(m => m.principalHex === self)?.displayName ?? null;
}

/**
 * Put the page's chosen name on the log for a member device, best effort and once per change: a
 * target this device already put (or the log refused) is not put again, so a name changed elsewhere (the
 * CLI, another page setting) stands until the choice changes. Nothing is put before a choice or a
 * confirmed account name exists.
 */
export async function syncPageName(
  app: LogApplicationSession,
  { info, store, force = false }: { info: PageNameInfo | null | undefined; store?: BytesStore | null; force?: boolean },
): Promise<NameSyncResult> {
  if (!app.isMember?.() || !info) return { changed: false };
  const { name, chosen } = pageNameTarget(info);
  if (!chosen) return { changed: false };
  const key = `${SYNC_KEY}/${app.logId}`;
  const last = await store?.get(key).then(b => (b ? (JSON.parse(textDecoder.decode(b)) as { name?: string | null }) : null)).catch(() => null);
  const current = ownDisplayName(app);
  if (current === name || (!force && last?.name === name)) return { changed: false };
  const settled = (): Promise<unknown> | undefined => store?.put(key, textEncoder.encode(JSON.stringify({ name }))).catch(() => {});
  try {
    await app.setDisplayName(name);
    await settled();
    return { changed: true };
  } catch (error) {
    const caught = error as Caught, code = String(caught?.code ?? caught?.message ?? error).split(':')[0];
    // The log's own answer stands; what never reached it is tried again at the next opening
    if (code?.startsWith('AUTHORITY_')) await settled();
    return { changed: false, error: code };
  }
}

/**
 * The device's name controller for an open page. `fetchName(body?)` reaches the host's
 * `_tendril/log/name` (GET without a body); `renewGuest()` signs the guest in again so its writes
 * carry the new choice. A visitor without an account keeps its choice on this device.
 */
export function pageNames({ app, page, store, fetchName, renewGuest }: {
  app: LogApplicationSession;
  page: { readonly name?: PageNameInfo | null; readonly accountId?: string | null; readonly role?: string | null } | null | undefined;
  store?: BytesStore | null;
  fetchName: (body?: PageNameChoiceInput) => Promise<PageNameInfo | null>;
  renewGuest?: () => Promise<unknown>;
}): PageNames {
  let info: PageNameInfo | null = page?.name ?? null;
  const signedIn = Boolean(page?.accountId);
  const agent = page?.role === 'agent';
  const localKey = `${LOCAL_CHOICE_KEY}/${app.logId}`;
  const local = async (): Promise<PageNameChoice | null> => {
    const bytes = await store?.get(localKey).catch(() => null);
    return bytes ? (JSON.parse(textDecoder.decode(bytes)) as PageNameChoice) : null;
  };
  const current = async (): Promise<PageNameInfo | null> => {
    if (signedIn) return info;
    const choice = await local();
    return choice ? { confirmed: null, suggested: null, choice } : null;
  };
  const state = async (): Promise<PageNameState> => {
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
      alias: String((app as { readonly id?: string }).id ?? app.publicKeyHex ?? '').slice(0, 4),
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
  const choose = async ({ choice, name }: Partial<PageNameChoiceInput> = {}): Promise<PageNameState> => {
    if (agent) throw refused('PAGE_NAME_AGENT', 'An agent appears under its handle');
    if (!choice || !['account', 'page', 'anonymous'].includes(choice)) throw refused('PAGE_NAME_CHOICE', "Choose 'account', 'page' or 'anonymous'");
    const trimmed = typeof name === 'string' ? name.trim() : undefined;
    if (trimmed !== undefined && !validName(trimmed)) throw refused('PAGE_NAME_INVALID', 'A name is 1 to 64 characters, with no control characters');
    if (signedIn) {
      info = await fetchName({ choice, ...(trimmed !== undefined ? { name: trimmed } : {}) });
    } else {
      // No account: the choice stays on this device
      if (choice !== 'anonymous' && trimmed === undefined) throw refused('PAGE_NAME_MISSING', 'Type a name, or stay anonymous');
      const kept: PageNameChoice = choice === 'anonymous' ? { choice } : { choice: 'page', name: trimmed as string };
      await store?.put(localKey, textEncoder.encode(JSON.stringify(kept)));
    }
    const now = await current();
    if (app.isMember?.()) await syncPageName(app, { info: now, store, force: true });
    else await renewGuest?.();
    return state();
  };
  /** Ask the host again (another device or page changed the account's name). */
  const refresh = async (): Promise<PageNameState> => {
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

/**
 * `name.state`, `name.choose`, `name.refresh` for pages (the name line).
 */
export function nameExtensions(names: PageNames) {
  return {
    methods: {
      'name.state': () => names.state(),
      'name.choose': (choice: PageNameChoiceInput) => names.choose(choice),
      'name.refresh': () => names.refresh(),
    },
    // Choosing one's own name is reading the page as oneself: visitors and guests may too
    access: { 'name.state': 'read', 'name.choose': 'read', 'name.refresh': 'read' } satisfies OwnerAccess,
  };
}
