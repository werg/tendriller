/**
 * Peer overlay for pages with many participants online at once.
 *
 * Chronolog forwards every fact a link delivers to the session's other links (`session.onFacts`
 * skips only the link it came from), so a write reaches every online participant as long as the
 * links form one connected graph. Nobody needs to link everybody: each online reader links a
 * deterministic, bounded set of neighbours, the same set every other participant computes from
 * the same directory.
 *
 * The neighbours of a participant are its ring neighbours at a few geometric distances. The ring
 * is the online readers' signing identities in sorted order (public keys, so the order is uniform
 * and nobody chooses their place). Participant `i` picks `ring[i + d]` for each distance `d` in
 * `1 = d0 < d1 < ... < d(fanout-1) <= N/2`, spaced geometrically; the neighbours it links are the
 * ones it picks plus the ones that pick it (`ring[i - d]`). Distance 1 keeps the graph connected;
 * the longer chords keep its diameter near `fanout * (N/2)^(1/(fanout-1)) / 2` hops (about 6 at
 * 100 online with fanout 4). Each participant has at most `2 * fanout` neighbours, whatever N is,
 * so host signaling and relay cost grow with N, not N². Up to `2 * fanout + 1` participants every
 * pair links (the full mesh is already within the degree bound).
 *
 * `wantedNeighbours` is symmetric (a wants b exactly when b wants a, for the same directory), so
 * the existing tie-break still applies: the lower identity dials, the higher one dials only after
 * a passive wait.
 *
 * Presence (`setOnlinePeers` / `onlinePeersOf`) is the last directory participation read: the
 * signing identities online on this page. The admission controller ranks online administrators
 * with it (`session/admission.mjs`, `admissionRank`).
 *
 * Only `peer`s take part (`readiness.role`, `roleOf`): a `viewer` (a public log's reader that
 * does not write it) links nobody and nobody links it; it reads from the host alone. Every
 * participant judges the others by the same verified control state, so the ring stays the same
 * set on every side even while a demoted writer's advertisement lingers in the directory.
 */
import { readinessOf, roleOf } from './readiness.mjs';

export const OVERLAY_LIMITS = Object.freeze({
  /** Distances each participant picks; it links at most twice as many neighbours. */
  fanout: 4,
  /** Links this device keeps (dialed or accepted); Chronolog's own hard limit is 16. */
  links: 12,
  /** Outgoing dials in flight at once (rendezvous + invite, or relay). */
  dials: 3,
});

/** Geometric ring distances `1 .. floor(n/2)` for a ring of `n` (at most `fanout`, distinct). */
export function overlayDistances(n, fanout = OVERLAY_LIMITS.fanout) {
  const half = Math.floor(n / 2);
  if (half < 1) return [];
  const out = [];
  for (let k = 0; k < fanout; k++) {
    const raw = fanout === 1 ? 1 : Math.round(half ** (k / (fanout - 1)));
    const d = Math.min(half, Math.max(out.length ? out.at(-1) + 1 : 1, raw));
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

/**
 * The neighbours `self` links among `identities` (online readers, `self` included or not): the
 * whole set while it is within the degree bound, else its ring neighbours at `overlayDistances`.
 */
export function wantedNeighbours(self, identities, { fanout = OVERLAY_LIMITS.fanout } = {}) {
  const ring = [...new Set([...identities, self])].sort();
  const n = ring.length, others = ring.filter(id => id !== self);
  if (n - 1 <= 2 * fanout) return new Set(others);
  const index = ring.indexOf(self), wanted = new Set();
  for (const d of overlayDistances(n, fanout)) {
    wanted.add(ring[(index + d) % n]);
    wanted.add(ring[(index - d + n) % n]);
  }
  wanted.delete(self);
  return wanted;
}

/**
 * Largest hop count between two participants of the overlay all of `identities` form (each
 * linking its `wantedNeighbours`), or Infinity when it is disconnected. Tests and benches.
 */
export function overlayDiameter(identities, options) {
  const ids = [...new Set(identities)].sort();
  const edges = new Map(ids.map(id => [id, wantedNeighbours(id, ids, options)]));
  let worst = 0;
  for (const start of ids) {
    const seen = new Map([[start, 0]]), queue = [start];
    while (queue.length) {
      const at = queue.shift();
      for (const next of edges.get(at)) if (!seen.has(next)) { seen.set(next, seen.get(at) + 1); queue.push(next); }
    }
    if (seen.size < ids.length) return Infinity;
    worst = Math.max(worst, ...seen.values());
  }
  return worst;
}

/** The identities among `identities` that take part in `session`'s overlay: readers whose role is `peer`. */
export function overlayMembers(session, identities) {
  return [...new Set(identities)].filter(id => session.isReader?.(id) !== false && roleOf(session, id) === 'peer').sort();
}

/** The key participation and the overlay know one connection by: device identity plus instance. */
export const connectionKey = (identity, instance) => `${identity}/${instance}`;

/**
 * The connections this tab links among the online `peers` (`{ identity, instance }`, default: the
 * last directory read), plus every online connection of a `preferred` identity (a call's): none
 * for a viewer. Several tabs of one device are several connections (docs/MULTI_TAB.md). The ring
 * orders connections by instance (random), so one device's tabs are spread around it, and a tab
 * never links a connection of its own device: its sibling tabs are linked through the shared
 * store. Returns connection keys (`connectionKey`).
 */
export function neighboursOf(session, peers = onlineConnectionsOf(session) ?? [], { instance, preferred = [] } = {}) {
  if (readinessOf(session).value.role !== 'peer') return new Set();
  const self = session.identity.publicKey;
  const members = new Set(overlayMembers(session, peers.map(peer => peer.identity)));
  const online = peers.filter(peer => peer.identity !== self && members.has(peer.identity));
  const ring = new Map(online.map(peer => [`${peer.instance}/${peer.identity}`, peer]));
  const selfRing = `${instance}/${self}`;
  const wanted = new Set();
  for (const id of wantedNeighbours(selfRing, [...ring.keys()])) {
    const peer = ring.get(id);
    if (peer) wanted.add(connectionKey(peer.identity, peer.instance));
  }
  const prefer = new Set(preferred);
  for (const peer of online) if (prefer.has(peer.identity)) wanted.add(connectionKey(peer.identity, peer.instance));
  return wanted;
}

const presence = new WeakMap();
/**
 * Record the connections online on this page (`{ identity, instance }`, participation's latest
 * directory read). A device with several tabs open is several connections and one identity.
 */
export function setOnlinePeers(session, connections) {
  if (!session || typeof session !== 'object') return;
  const list = Object.freeze(connections.map(({ identity, instance }) => Object.freeze({ identity, instance })));
  presence.set(session, Object.freeze({ connections: list, identities: Object.freeze([...new Set(list.map(peer => peer.identity))]) }));
}
/** The identities online on this page as participation last read them, or null when unknown. */
export function onlinePeersOf(session) {
  return (session && typeof session === 'object' && presence.get(session)?.identities) || null;
}
/** The connections online on this page as participation last read them, or null when unknown. */
export function onlineConnectionsOf(session) {
  return (session && typeof session === 'object' && presence.get(session)?.connections) || null;
}
