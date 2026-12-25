// One presence per page: Chronolog's `app.presence`, as the page session serves it
// (`session.presence`). Each device publishes one signed state of at most 1 KiB, which Chronolog
// republishes before its TTL lapses and withdraws when the session closes; every other member keeps
// the latest unexpired state of each device, with the signal topics it joined (the shared windows
// it has open) and its links. Nothing here sends a heartbeat or a ping, and nothing writes the log.
//
// A page's parts each own one section of the device's state and set only that section:
//
//   who       { label, kind: 'human' | 'agent' }                      the desktop, chat, any page
//   activity  { phase, path?, summary? }                               what the person or agent is doing
//   call      { id, mode, sfu? }                                       the call room (kit media/call-room.mjs)
//   agent     { handle, bio, capabilities, isPrimary, ..., workers }   agent workers (kit helpers/agent-requests.mjs)
//
// `pagePresence` is the one instance per session that merges them. The kit's
// helpers/presence.mjs reads what peers published (untrusted: every field is checked) for each
// "who is here" view.
//
// Two tabs of one browser profile are one device (they share its key) but each run their own
// session: Chronolog lists the device once (`entries`, with its latest session's state) and each
// session apart (`members`). A call addresses the session in it, not the device; a tab does not
// see its sibling in either list.

/** @typedef {import('@chronolog/peer-session/log-service').LogApplicationSession['presence']} LogPresence Chronolog's own presence. */
/** @typedef {ReturnType<LogPresence['list']>[number]} LogPresenceEntry One device's latest presence, as Chronolog's `app.presence` lists it. */
/** @typedef {ReturnType<LogPresence['members']>[number]} LogPresenceMember One session's latest presence (a device's tabs and processes each publish their own). */
/** @typedef {typeof PRESENCE_SECTIONS[number]} PresenceSection */
/**
 * The page's one presence (`session.presence` of a page session): this device's state in sections.
 * @typedef {object} PagePresence
 * @property {boolean} available
 * @property {string} self This device's key.
 * @property {number | null} ttlMs
 * @property {(section: PresenceSection, value: unknown) => Promise<void>} set Replace this device's `section` (null removes it) and publish the merged state.
 * @property {(name: PresenceSection) => unknown} section This device's own section, as last set here.
 * @property {(section: PresenceSection, value: unknown) => boolean} fits Whether this device's state stays within 1 KiB with `section` set to `value`.
 * @property {() => readonly LogPresenceEntry[]} entries Every other device's latest unexpired presence (offline ones until they expire).
 * @property {() => readonly LogPresenceEntry[]} online Online devices other than this one.
 * @property {(device: string) => LogPresenceEntry | undefined} get
 * @property {() => readonly LogPresenceMember[]} members Each online session of the other devices: what a call or a transfer
 *   addresses (its `session`). A view shows a device once (`entries`, whose state is the device's latest session's).
 * @property {(listener: (entries: readonly LogPresenceEntry[]) => void) => () => void} onChange
 */
/**
 * What `pagePresence` reads of a session: a log application session, its port client, or a page session.
 * @typedef {{ readonly presence?: unknown, readonly id?: unknown, readonly publicKeyHex?: unknown, readonly identity?: { readonly id?: unknown, readonly publicKey?: unknown } | null }} PresenceSession
 */

export const PRESENCE_SECTIONS = Object.freeze(['who', 'activity', 'call', 'agent']);
/** Chronolog's bound on one device's presence state, in bytes of its JSON. */
export const MAX_PRESENCE_STATE_BYTES = 1024;

/** @type {WeakMap<object, PagePresence>} */
const instances = new WeakMap();
const presenceError = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });
// A log application session names its key `publicKeyHex` (its `identity.publicKey` is bytes); a page session `identity.publicKey`
/**
 * @param {PresenceSession | null | undefined} session
 * @returns {string}
 */
const selfOf = session => typeof (/** @type {{ readonly id?: unknown }} */ (session))?.id === 'string' ? /** @type {{ readonly id: string }} */ (session).id
  : typeof (/** @type {{ readonly identity?: { readonly id?: unknown } | null }} */ (session))?.identity?.id === 'string' ? /** @type {{ readonly identity: { readonly id: string } }} */ (session).identity.id
  : typeof session?.publicKeyHex === 'string' ? session.publicKeyHex
  : typeof session?.identity?.publicKey === 'string' ? session.identity.publicKey : '';

/**
 * The page's presence for a log application `session` (one per session, however often it is asked for):
 * `set(section, value)` replaces this device's section (null removes it) and publishes the merged
 * state; `entries()`/`online()` are the other devices; `onChange(fn)` hears every change.
 * Without `session.presence` it is unavailable: the lists stay empty and `set` refuses.
 * @param {PresenceSession | null | undefined} session
 * @returns {PagePresence}
 */
export function pagePresence(session) {
  // Chronolog's own presence, complete in a log session, without `start` and `ttlMs` in its port client
  const source = /** @type {(import('@chronolog/peer-session/log-service').RemoteLogApplication['presence'] & Partial<LogPresence>) | null | undefined} */ (session?.presence);
  // Already the page's presence (a page session wrapped again)
  if (source && 'section' in source && typeof source.section === 'function') return /** @type {PagePresence} */ (/** @type {unknown} */ (source));
  if (!source || typeof source.set !== 'function' || typeof source.list !== 'function') {
    return Object.freeze({
      available: false, self: selfOf(session), ttlMs: null,
      entries: () => [], online: () => [], members: () => [], get: () => undefined, section: () => null, fits: () => false, onChange: () => () => {},
      set: () => Promise.reject(presenceError('PRESENCE_UNAVAILABLE', 'This session has no presence: it is not a page log session')),
    });
  }
  const existing = instances.get(source);
  if (existing) return existing;
  const hasOwnerState = 'state' in source;
  /** @param {unknown} value @returns {value is Record<string, unknown>} */
  const isPlainState = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  /** @type {Map<string, unknown>} */
  const sections = new Map();
  let /** @type {Promise<void> | null} */ publishing = null;
  // When `source` exposes this device's live owner state (`LogPresenceApi.state` or attached
  // `RemoteLogApplicationSession.presence.state`), merge sections published by other processes
  // sharing the same native owner (such as an attached chat consumer announcing `agent`).
  const currentSections = () => {
    /** @type {Map<string, unknown>} */
    const merged = new Map();
    const held = hasOwnerState ? source.state : null;
    if (isPlainState(held)) {
      for (const name of PRESENCE_SECTIONS) {
        if (Object.hasOwn(held, name) && held[name] !== null && held[name] !== undefined) {
          merged.set(name, held[name]);
        }
      }
    }
    for (const [name, value] of sections) {
      if (value === null || value === undefined) merged.delete(name);
      else merged.set(name, value);
    }
    return merged;
  };
  const state = (map = currentSections()) => map.size ? Object.fromEntries([...map].sort(([a], [b]) => a < b ? -1 : 1)) : null;
  const bytesWith = (/** @type {PresenceSection} */ section, /** @type {unknown} */ value) => {
    const next = currentSections();
    if (value === null || value === undefined) next.delete(section); else next.set(section, value);
    return new TextEncoder().encode(JSON.stringify(state(next))).byteLength;
  };
  const publish = () => {
    // Coalesce the sections set in one turn into one signed frame
    publishing ??= Promise.resolve().then(() => {
      publishing = null;
      const published = new Map(sections);
      const pending = Promise.resolve(source.set(state()));
      if (hasOwnerState) {
        // Once the owner holds what this process published, its state is the truth: drop each
        // section entry not set again here since (a later set publishes again). One kept past
        // its publish would override what another process sharing the owner sets later; a
        // removal (null) kept so would delete that process's section on every publish here.
        return pending.then(() => {
          for (const [name, value] of published) if (sections.has(name) && sections.get(name) === value) sections.delete(name);
        });
      }
      return pending;
    });
    return publishing;
  };
  const self = selfOf(session);
  /** @type {PagePresence} */
  const presence = Object.freeze({
    available: true,
    self,
    get ttlMs() { return source.ttlMs ?? null; },
    /** Replace this device's `section` (null removes it) and publish. @type {PagePresence['set']} */
    set(section, value) {
      if (!PRESENCE_SECTIONS.includes(section)) return Promise.reject(presenceError('PRESENCE_SECTION_UNKNOWN', `Unknown presence section "${section}"`));
      const bytes = bytesWith(section, value);
      if (bytes > MAX_PRESENCE_STATE_BYTES) {
        return Promise.reject(presenceError('PRESENCE_STATE_TOO_LARGE', `This device's presence would be ${bytes} bytes; Chronolog carries at most ${MAX_PRESENCE_STATE_BYTES}. Shorten the "${section}" section.`));
      }
      sections.set(section, value ?? null);
      return publish();
    },
    /** Whether this device's state would stay within Chronolog's 1 KiB with `section` set to `value`. */
    fits: (/** @type {PresenceSection} */ section, /** @type {unknown} */ value) => PRESENCE_SECTIONS.includes(section) && bytesWith(section, value) <= MAX_PRESENCE_STATE_BYTES,
    /** This device's own section, as last set here or by another process sharing this owner. */
    section: (/** @type {PresenceSection} */ name) => currentSections().get(name) ?? null,
    /** Every other device's latest unexpired presence (offline ones until they expire). */
    entries: () => source.list().filter(entry => entry.device !== self),
    /** Online devices other than this one. */
    online: () => source.list().filter(entry => entry.online && entry.device !== self),
    get: (/** @type {string} */ device) => source.get?.(device),
    /** Each online session of the other devices (Chronolog's `presence.members()`). */
    members: () => source.members().filter(entry => entry.online && entry.device !== self),
    onChange(/** @type {Parameters<PagePresence['onChange']>[0]} */ listener) {
      // Listening takes part: this device publishes (an empty state at least) and hears the others
      source.start?.();
      return source.onChange(() => { try { listener(presence.entries()); } catch { /* A listener's failure is its own */ } });
    },
  });
  instances.set(source, presence);
  return presence;
}

