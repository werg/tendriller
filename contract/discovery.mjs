/**
 * Bounded routing hints. Nothing in this directory grants application authority.
 * `peers` bounds one page's directory. An account (or the page's anonymous visitors) holds
 * `peersPerPrincipal` presences plus `peersPerDevice` for each of its devices admitted as a reader,
 * so a page's capacity follows who takes part in it while unadmitted principals stay at the base.
 */
/**
 * Connections one device may hold at once on a page (its tabs, each with its own instance; see
 * docs/MULTI_TAB.md). Per-device allowances of per-connection resources scale by it, so a device's
 * tabs never exhaust each other while a device with hundreds of tabs still holds a bounded number.
 */
export const CONNECTIONS_PER_DEVICE = 8;
export const PEER_DIRECTORY_LIMITS = Object.freeze({ peers: 256, peersPerPrincipal: 8, peersPerDevice: CONNECTIONS_PER_DEVICE, routes: 4,
  advertisementBytes: 24 * 1024 });
export class PeerDiscoveryError extends Error {
  constructor(code, message) { super(message); this.name = 'PeerDiscoveryError'; this.code = code; this.retryable = false; }
}
const invalid = message => { throw new PeerDiscoveryError('invalid_advertisement', message); };
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(value);
export function validatePeerId(value) {
  if (!(typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,3904}$/.test(value))) invalid('Expected a bounded peer identity');
  return value;
}
/**
 * One connection of a device: every tab (or agent process) draws a random instance at start, so
 * several connections that share one device key are several ordinary addresses (`docs/MULTI_TAB.md`).
 */
export function validatePeerInstance(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) invalid('Expected a bounded connection instance');
  return value;
}
/** The directory key of one connection: `peerId` plus `instance`. */
export const peerAddress = (peerId, instance) => `${peerId}/${instance}`;
export function validatePeerRoute(route) {
  if (route?.kind === 'invitation' && exact(route, ['kind', 'peerId', 'instance']) && typeof route.peerId === 'string' && /^[A-Za-z0-9_.:-]{1,3904}$/.test(route.peerId))
    return Object.freeze({ kind: 'invitation', peerId: route.peerId, instance: validatePeerInstance(route.instance) });
  if (route?.kind === 'rendezvous' && exact(route, ['kind', 'channel']) && identifier(route.channel) && route.channel.length <= 160)
    return Object.freeze({ kind: 'rendezvous', channel: route.channel });
  if (route?.kind !== 'https' || !exact(route, ['kind', 'url']) || typeof route.url !== 'string' || route.url.length > 2048)
    invalid('Expected an HTTPS introduction, invitation listener or rendezvous channel');
  let url; try { url = new URL(route.url); } catch { invalid('Invalid peer route'); }
  const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.username || url.password || url.search || url.hash || url.href.length > 2048 ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && local))
    invalid('Peer introductions require secure URLs without credentials');
  return Object.freeze({ kind: 'https', url: url.href });
}
export function validatePeerAdvertisement(value) {
  if (!exact(value, ['peerId', 'instance', 'storageId', 'routes']) ||
      !(typeof value.peerId === 'string' && /^[A-Za-z0-9_.:-]{1,3904}$/.test(value.peerId)) || !identifier(value.storageId) ||
      !Array.isArray(value.routes) || !value.routes.length || value.routes.length > PEER_DIRECTORY_LIMITS.routes)
    invalid('Expected a bounded peer advertisement');
  const routes = value.routes.map(validatePeerRoute);
  if (new Set(routes.map(route => JSON.stringify(route))).size !== routes.length) invalid('Peer routes must be distinct');
  return Object.freeze({ peerId: value.peerId, instance: validatePeerInstance(value.instance), storageId: value.storageId, routes: Object.freeze(routes) });
}
export function validatePeerAdvertisementPresence(value) {
  if (!exact(value, ['advertisement'])) invalid('Invalid advertisement presence');
  return Object.freeze({ advertisement: validatePeerAdvertisement(value.advertisement) });
}
export function validatePeerDirectory(value) {
  const withRevision = value && typeof value === 'object' && Object.hasOwn(value, 'revision');
  if (!exact(value, withRevision ? ['applicationId', 'peers', 'revision'] : ['applicationId', 'peers']) || !identifier(value.applicationId) || !Array.isArray(value.peers) ||
      value.peers.length > PEER_DIRECTORY_LIMITS.peers || withRevision && (typeof value.revision !== 'string' || !/^[0-9a-f]{12}\.(?:0|[1-9][0-9]{0,9})$/.test(value.revision))) invalid('Invalid peer directory');
  const peers = value.peers.map(validatePeerAdvertisementPresence);
  if (new Set(peers.map(({ advertisement: a }) => peerAddress(a.peerId, a.instance))).size !== peers.length) invalid('Duplicate directory peer');
  return Object.freeze({ applicationId: value.applicationId, peers: Object.freeze(peers), ...(withRevision ? { revision: value.revision } : {}) });
}
