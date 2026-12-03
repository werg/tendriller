// Call presence roster shared by the browser call room and the native call agent.
// Presence is an ephemeral signed signal (`call/presence`) each participant repeats every
// PRESENCE_EVERY_MS. The roster decides who is in the call right now:
// - your own presence comes back over the same subscription and is never a participant;
// - `joined: false` (Leave call, closing the tab) removes the participant at once;
// - a participant whose heartbeats stop (a crashed or closed tab, a lost network) expires after
//   three missed heartbeats, and within LINK_LOST_GRACE_MS of its direct link closing unless a
//   fresh heartbeat arrives through another link.

export const PRESENCE_EVERY_MS = 5_000;
export const PRESENCE_TTL_MS = 15_000;
export const LINK_LOST_GRACE_MS = 5_000;
// Older senders did not say how often they repeat; they repeated at most every 15 s.
const LEGACY_EVERY_MS = 15_000;

const heartbeatOf = info => {
  const every = Number(info?.everyMs);
  return Number.isFinite(every) && every >= 1_000 ? Math.min(every, LEGACY_EVERY_MS) : LEGACY_EVERY_MS;
};

/** When a presence entry stops counting, in ms since the epoch. */
export function presenceExpiresAt(info) {
  const expires = info.receivedAtMs + 3 * heartbeatOf(info);
  return info.linkLostAtMs === undefined ? expires : Math.min(expires, info.linkLostAtMs + LINK_LOST_GRACE_MS);
}

export function createPresenceRoster({ selfKey = '', callId = 'main', now = () => Date.now() } = {}) {
  const entries = new Map(); // peerId -> presence payload + { authorId, receivedAtMs, linkLostAtMs? }

  const live = info => info.joined !== false && now() < presenceExpiresAt(info);

  return Object.freeze({
    /**
     * Apply one `call/presence` frame. Returns { accepted, previous, entry } where `accepted`
     * is false for frames of another call, our own echo, or malformed payloads.
     */
    apply(frame) {
      const payload = frame?.payload;
      const authorId = frame?.authorId;
      if (!payload || typeof payload !== 'object' || payload.callId !== callId) return { accepted: false };
      if (typeof authorId !== 'string' || !authorId || authorId === selfKey) return { accepted: false };
      const previous = entries.get(authorId) ?? null;
      // Signals can arrive out of order over two links: within one signal session (a tab's or
      // agent's lifetime) an older heartbeat never replaces a newer one, so a late "joined"
      // cannot bring back someone who already left.
      const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : null;
      const sequence = Number.isSafeInteger(frame.sequence) ? frame.sequence : null;
      if (previous && sessionId !== null && sequence !== null && previous.signalSession === sessionId && previous.signalSequence >= sequence) {
        return { accepted: false, previous, entry: previous };
      }
      const entry = Object.freeze({ ...payload, authorId, receivedAtMs: now(), signalSession: sessionId, signalSequence: sequence });
      entries.set(authorId, entry);
      return { accepted: true, previous, entry };
    },
    /** A direct link to `peerId` closed: its presence lapses soon unless a fresh heartbeat arrives. */
    linkLost(peerId) {
      const info = entries.get(peerId);
      if (info && info.linkLostAtMs === undefined) entries.set(peerId, Object.freeze({ ...info, linkLostAtMs: now() }));
    },
    /** The latest presence of `peerId`, live or not. */
    get(peerId) { return entries.get(peerId) ?? null; },
    /** Participants in the call now (joined and not expired), in arrival order. */
    current() {
      const out = [];
      for (const [peerId, info] of entries) {
        if (live(info)) out.push(info);
        // Forget long-gone entries so the roster stays bounded.
        else if (now() - info.receivedAtMs > 10 * 60_000) entries.delete(peerId);
      }
      return out;
    },
    /** A key that changes whenever the set of current participants changes. */
    membershipKey() {
      return this.current().map(info => info.authorId).join(',');
    },
  });
}
