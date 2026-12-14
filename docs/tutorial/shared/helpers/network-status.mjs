// How this page is connected, in plain words, from what the session actually reports: its direct
// links (`session.peers.list()`, Chronolog's peer mesh over WebRTC), the other people online
// (presence), whether it syncs with the host (`session.status.online`), the writes waiting for the
// host (`status.pendingOperations`) and the browser's own network state. Nothing here guesses or
// animates: every number is one the session gave.
//
// What each part does (Chronolog docs/PAGE_PEERS.md), which the words below must stay true to:
// - Changes are signed on the device that makes them. They go to linked people directly, and to the
//   host, which stores them and notarizes their time. Everyone checks every signature, so neither
//   the host nor a peer can change or forge them.
// - Live cursors and drafts go over direct links; the host relays them to people no link reaches.
// - Pausing the host connection (`session.setOnline(false)`) stops syncing with the host only:
//   writes wait on this device, and direct links stay open, so linked people may still get them.
//
//   networkSummary(input)    the indicator's state, label and explanation
//   createSyncTally()        counts the changes a reconnect sent ("Synced 3 changes")
//   pauseHostSync(session, paused)

/**
 * The network indicator's state from:
 *   people         other people online (devices, from presence)
 *   links          this device's direct links (`session.peers.list()`): `{ peer, reasons }`
 *   meshEnabled    whether the session runs the peer mesh (`session.peers.enabled`)
 *   hostOnline     whether it syncs with the host (`session.status.online`)
 *   browserOnline  `navigator.onLine`
 *   pending        writes waiting for the host (`status.pendingOperations`)
 *   hostCanRead    true on a public page (the host stores readable data), false when the page's
 *                  data is encrypted for members, null when unknown (then nothing is claimed)
 * Returns `{ state, label, detail, direct, relayed, pending }`; `state` is one of 'offline',
 * 'paused', 'alone', 'direct', 'mixed', 'relay'.
 */
export function networkSummary({ people = [], links = [], meshEnabled = false, hostOnline = true, browserOnline = true, pending = 0, hostCanRead = null } = {}) {
  const online = people.filter(person => typeof person?.device === 'string');
  const linked = new Set(links.map(link => link?.peer).filter(peer => typeof peer === 'string'));
  const direct = online.filter(person => linked.has(person.device)).length;
  const relayed = online.length - direct;
  const waiting = Number.isSafeInteger(pending) && pending > 0 ? pending : 0;
  const changes = n => `${n} change${n === 1 ? '' : 's'}`;
  const trust = 'Your changes are signed on this device, and everyone checks the signatures, so neither the host nor anyone else can change or forge them.';
  const reading = hostCanRead === true ? ' This page is public: the host stores a copy, and anyone with the link can read it.'
    : hostCanRead === false ? ' The page\'s data is encrypted for its members: the host stores a copy it cannot read.' : '';
  let state, label, detail;
  if (!browserOnline) {
    state = 'offline';
    label = waiting ? `Offline · ${changes(waiting)} waiting` : 'Offline';
    detail = 'This device is offline. Keep working: your changes are saved here and sent when the network is back.';
  } else if (!hostOnline) {
    state = 'paused';
    label = waiting ? `Host paused · ${changes(waiting)} waiting` : 'Host paused';
    detail = 'Syncing with the host is paused; your changes wait on this device until you resume.' +
      (direct ? ` Your ${direct === 1 ? 'direct link stays' : `${direct} direct links stay`} open, so linked people can still get your changes.` : '');
  } else if (!online.length) {
    state = 'alone';
    label = waiting ? `Just you · sending ${changes(waiting)}` : 'Just you';
    detail = 'Nobody else is here right now. Your changes are saved on this device and sent to the host.';
  } else if (!meshEnabled) {
    state = 'relay';
    label = `${online.length} here · through the host`;
    detail = 'This browser makes no direct links, so changes and live cursors go through the host.';
  } else if (!relayed) {
    state = 'direct';
    label = `Direct to ${online.length === 1 ? '1 person' : `${online.length} people`}`;
    detail = 'Changes and live cursors go straight between your devices. The host also gets your changes, to store them.';
  } else {
    state = 'mixed';
    label = `Direct to ${direct} of ${online.length}`;
    detail = `${relayed === 1 ? 'One person is' : `${relayed} people are`} not linked directly (yet): the host passes changes and live cursors on to them.`;
  }
  return Object.freeze({ state, label, detail: `${detail} ${trust}${reading}`, direct, relayed, pending: waiting });
}

/**
 * Counts what a reconnect sent. Feed it each status (`update({ online, pending })`, with `online`
 * false while the browser is offline or the host is paused); it returns `{ synced: n }` once the
 * writes that waited while offline have all been taken by the host (`pending` back to 0 after
 * coming online), else null.
 */
export function createSyncTally() {
  let offline = false, peak = 0, armed = false;
  return Object.freeze({
    update({ online, pending }) {
      const waiting = Number.isSafeInteger(pending) && pending > 0 ? pending : 0;
      if (!online) {
        offline = true;
        peak = Math.max(peak, waiting);
        return null;
      }
      if (offline) { offline = false; armed = peak > 0; peak = Math.max(peak, waiting); }
      if (!armed) { peak = 0; return null; }
      peak = Math.max(peak, waiting);
      if (waiting > 0) return null;
      const synced = peak;
      armed = false;
      peak = 0;
      return Object.freeze({ synced });
    },
    get waiting() { return offline ? peak : 0; },
  });
}

/** Pause (true) or resume syncing with the host. Direct links stay open (see above). */
export async function pauseHostSync(session, paused) {
  if (typeof session?.setOnline !== 'function') throw Object.assign(Error('This session cannot pause its host connection'), { code: 'NETWORK_PAUSE_UNAVAILABLE' });
  await session.setOnline(!paused);
  if (!paused) await session.sync?.();
}
