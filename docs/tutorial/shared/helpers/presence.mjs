// "Who is here", from the page's one presence (`session.presence`, see @tendriller/core's
// session/presence.mjs): each view's adapter over the devices' published states. What a peer
// published is untrusted, so every field is checked; a malformed section reads as absent.
//
//   presencePeople(entries)            the people list and room pill (desktop, commons)
//   presenceViewers(entries, topic)    who has a shared window open (its signal group)
//   callParticipants(entries, callId)  who is in a call (media/call-room.mjs, media/call-agent.mjs)
//   presenceAgents(entries)            agents' cards (helpers/agent-requests.mjs)

/**
 * The page session's presence, or null when the session has none (not a page log session).
 * @param {{ readonly presence?: import('@tendriller/core/presence').PagePresence | null } | null | undefined} session
 */
export const presenceOf = session => session?.presence?.available === true && typeof session.presence.section === 'function' ? session.presence : null;

/**
 * What `presenceOf` reads of a session.
 * @typedef {{ readonly presence?: import('@tendriller/core/presence').PagePresence | null }} PresenceHolder
 */
/**
 * @typedef {object} AgentWorker
 * @property {string} consumerId
 * @property {string} role
 * @property {readonly string[]} topics
 * @property {'listening' | 'busy' | 'stopped'} state
 * @property {number} startedAtMs
 */
/**
 * An agent device's card: its `agent` presence section.
 * @typedef {object} AgentCard
 * @property {string} handle
 * @property {string} bio
 * @property {readonly string[]} capabilities
 * @property {boolean} isPrimary
 * @property {'live' | 'turn' | 'inbox'} [wake]
 * @property {string} [route]
 * @property {boolean} [routeReachable]
 * @property {boolean} [idleWakeVerified]
 * @property {string} [detail]
 * @property {readonly AgentWorker[]} workers
 */
/** @typedef {import('@tendriller/core/presence').LogPresenceEntry | import('@tendriller/core/presence').LogPresenceMember} PresenceRecord */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => !!value && typeof value === 'object';
/** A presence section, to be read field by field. @param {unknown} value */
const fields = value => record(value) ? value : undefined;
/** @param {PresenceRecord} entry */
const sectionsOf = entry => fields(entry.state);

/** @param {unknown} value @param {number} limit */
const text = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit ? value : null;

/** @param {PresenceRecord} entry */
const personOf = entry => {
  const sections = sectionsOf(entry);
  const who = fields(sections?.who), activity = fields(sections?.activity), agent = fields(sections?.agent);
  const kind = /** @type {'agent' | 'human'} */ (who?.kind === 'agent' || agent ? 'agent' : 'human');
  return Object.freeze({
    device: entry.device,
    kind,
    label: text(who?.label, 64) ?? (kind === 'agent' && text(agent?.handle, 32) ? `@${agent?.handle}` : null),
    phase: text(activity?.phase, 32) ?? 'online',
    path: text(activity?.path, 256),
    summary: text(activity?.summary, 128),
    topics: Object.freeze([...entry.topics]),
    issuedAtMs: entry.issuedAtMs,
  });
};

/**
 * The other people and agents online on the page, newest first.
 * @param {readonly import('@tendriller/core/presence').LogPresenceEntry[]} entries
 */
export function presencePeople(entries) {
  return entries.filter(entry => entry.online).map(personOf).sort((a, b) => b.issuedAtMs - a.issuedAtMs);
}

/**
 * Who has a shared window open: the online devices that joined its signal group `topic`.
 * @param {readonly import('@tendriller/core/presence').LogPresenceEntry[]} entries
 * @param {string} topic
 */
export function presenceViewers(entries, topic) {
  return presencePeople(entries).filter(person => person.topics.includes(topic) || person.topics.includes('*'));
}

// What a participant sends: `av` (camera and microphone), `audio` (microphone only: a person past
// the mesh's video cap, or an agent that asked to hear the call), `transcript` (an agent reading
// captions only).
const CALL_MODES = new Set(['av', 'audio', 'transcript']);
const sfuOf = (/** @type {unknown} */ value) => record(value) && typeof value.session === 'string' && text(value.session, 160)
  && Array.isArray(value.tracks) && value.tracks.length <= 4 && value.tracks.every(track => text(track, 120))
  ? Object.freeze({ session: value.session, tracks: Object.freeze(/** @type {string[]} */ ([...value.tracks])) }) : null;

const SESSION_ID = /^[0-9a-f]{32}$/u;

/**
 * @typedef {object} CallParticipant
 * @property {string} peerId The device's key.
 * @property {string} session The session (tab) in the call.
 * @property {'agent' | 'human'} kind
 * @property {string | null} handle
 * @property {'av' | 'audio' | 'transcript'} mode
 * @property {boolean} muted
 * @property {boolean} cameraOn
 * @property {string | null} screenStreamId
 * @property {boolean} speaking
 * @property {boolean} savingTranscript
 * @property {{ readonly session: string, readonly tracks: readonly string[] } | null} sfu
 * @property {number} issuedAtMs
 */

/**
 * The other participants of call `callId` (from `presence.members()`: each names the session in the
 * call, and an entry without a session is no participant): online devices whose `call` section names it (the
 * section a call room sets while joined: `{ id, mode, muted?, camera?, screen?, speaking?,
 * saving?, handle?, sfu? }`). `screen` is the stream id of a screen share; `sfu` the device's SFU
 * session and published tracks once the call runs through the SFU.
 * @param {readonly import('@tendriller/core/presence').LogPresenceMember[]} entries presence members; what a peer published is checked field by field
 * @param {string} callId
 * @returns {readonly Readonly<CallParticipant>[]}
 */
export function callParticipants(entries, callId) {
  /** @type {Map<string, import('@tendriller/core/presence').LogPresenceMember>} */
  const byDevice = new Map();
  for (const entry of entries) {
    const call = fields(sectionsOf(entry)?.call);
    if (!entry.online || !call || call.id !== callId || !CALL_MODES.has(String(call.mode))) continue;
    // A participant is a session (presence members name it): media and streams go to that tab
    if (typeof entry.session !== 'string' || !SESSION_ID.test(entry.session)) continue;
    // One participant per device: when two tabs of a profile both joined, the same one every time
    // (the lower session id; issue times change with every refresh)
    const held = byDevice.get(entry.device);
    if (held && held.session <= entry.session) continue;
    byDevice.set(entry.device, entry);
  }
  /** @type {Readonly<CallParticipant>[]} */
  const out = [];
  for (const entry of byDevice.values()) {
    const sections = sectionsOf(entry);
    const call = fields(sections?.call) ?? {};
    const person = personOf(entry);
    const handle = text(call.handle, 32) ?? text(fields(sections?.agent)?.handle, 32);
    out.push(Object.freeze({
      peerId: entry.device,
      session: entry.session,
      kind: person.kind,
      handle: handle && /^[a-z][a-z0-9_-]{1,31}$/u.test(handle) ? handle : null,
      mode: /** @type {CallParticipant['mode']} */ (call.mode),
      muted: call.muted === true,
      cameraOn: call.camera === true,
      screenStreamId: text(call.screen, 128),
      speaking: call.speaking === true,
      savingTranscript: call.saving === true,
      sfu: sfuOf(call.sfu),
      issuedAtMs: entry.issuedAtMs,
    }));
  }
  return out.sort((a, b) => a.peerId < b.peerId ? -1 : 1);
}

const WORKER_STATES = new Set(['listening', 'busy', 'stopped']);
/** @param {unknown} value @returns {value is AgentWorker} */
const validWorker = value => record(value) && !!text(value.consumerId, 96) && !!text(value.role, 32)
  && WORKER_STATES.has(String(value.state)) && Array.isArray(value.topics) && value.topics.length > 0 && value.topics.length <= 8
  && value.topics.every(item => text(item, 64)) && Number.isSafeInteger(value.startedAtMs);
/**
 * An agent's card, checked field by field; null when its `agent` section is malformed.
 * @param {unknown} input
 * @returns {Readonly<AgentCard> | null}
 */
export function agentCardOf(input) {
  if (!record(input) || Array.isArray(input)) return null;
  // Each field is checked below before the card is built from it
  const value = /** @type {Partial<AgentCard>} */ (input);
  if (value.handle !== undefined && value.handle !== '' && !/^[a-z][a-z0-9_-]{1,31}$/u.test(value.handle)) return null;
  if (value.bio !== undefined && (typeof value.bio !== 'string' || value.bio.length > 160)) return null;
  if (value.capabilities !== undefined && !(Array.isArray(value.capabilities) && value.capabilities.length <= 16 && value.capabilities.every(item => text(item, 64)))) return null;
  if (value.detail !== undefined && (typeof value.detail !== 'string' || value.detail.length > 128)) return null;
  if (value.route !== undefined && !text(value.route, 64)) return null;
  if (value.wake !== undefined && !['live', 'turn', 'inbox'].includes(value.wake)) return null;
  for (const flag of /** @type {const} */ (['isPrimary', 'routeReachable', 'idleWakeVerified'])) if (value[flag] !== undefined && typeof value[flag] !== 'boolean') return null;
  if (!Array.isArray(value.workers) || value.workers.length > 8 || !value.workers.every(validWorker)) return null;
  return Object.freeze({
    handle: value.handle ?? '', bio: value.bio ?? '', capabilities: Object.freeze([...(value.capabilities ?? [])]), isPrimary: value.isPrimary === true,
    ...(value.wake !== undefined ? { wake: value.wake } : {}),
    ...(value.route !== undefined ? { route: value.route } : {}),
    ...(value.routeReachable !== undefined ? { routeReachable: value.routeReachable } : {}),
    ...(value.idleWakeVerified !== undefined ? { idleWakeVerified: value.idleWakeVerified } : {}),
    ...(value.detail !== undefined && value.detail !== '' ? { detail: value.detail } : {}),
    workers: Object.freeze(value.workers.map(worker => Object.freeze({ consumerId: worker.consumerId, role: worker.role,
      topics: Object.freeze([...worker.topics]), state: worker.state, startedAtMs: worker.startedAtMs }))),
  });
}

/**
 * Every listed device with a valid card.
 * @param {readonly import('@tendriller/core/presence').LogPresenceEntry[]} entries
 */
export function presenceAgents(entries) {
  /** @type {Readonly<{ device: string, online: boolean, card: Readonly<AgentCard>, issuedAtMs: number }>[]} */
  const out = [];
  for (const entry of entries) {
    const agent = sectionsOf(entry)?.agent;
    if (!agent) continue;
    const card = agentCardOf(agent);
    if (card) out.push(Object.freeze({ device: entry.device, online: entry.online, card, issuedAtMs: entry.issuedAtMs }));
  }
  return out;
}
