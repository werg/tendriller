// How this page is connected, in plain words, from what the session actually reports: its direct
// links (`session.peers.list()`, Chronolog's peer mesh over WebRTC), the other people online
// (presence), its network state (`session.status.network`: online, offline or paused), whether its
// signal stream is open (`status.signalStream`), the writes waiting for the host
// (`status.pendingOperations`) and the browser's own network state. Nothing here guesses or
// animates: every number is one the session gave.
//
// What each part does (Chronolog docs/PAGE_PEERS.md), which the words below must stay true to:
// - Changes are signed on the device that makes them. They go to linked people directly, and to the
//   host, which stores them and notarizes their time. Everyone checks every signature, so neither
//   the host nor a peer can change or forge them.
// - Live cursors and drafts go over direct links; the host relays them to people no link reaches.
// - `session.network.pause()` takes the page off the network until `resume()`: it closes the
//   direct links, dials no one, ends the signal stream and stops syncing with the host. Writes wait
//   on this device; this browser's other tabs still hear it. `resume()` links, announces and syncs.
// - `session.setOnline(false)` (status.network 'offline') stops syncing with the host only: direct
//   links and live cursors stay up, so linked people may still get the changes.
//
//   networkSummary(input)    the indicator's state, label and explanation
//   createSyncTally()        counts the changes a reconnect sent ("Synced 3 changes")
//   canPauseNetwork(session), pauseNetwork(session, paused)

export type NetworkState = 'offline' | 'paused' | 'host-off' | 'alone' | 'direct' | 'mixed' | 'relay';

export interface NetworkSummaryOptions {
  people?: readonly ({ readonly device?: unknown } | null | undefined)[];
  links?: readonly ({ readonly peer?: unknown } | null | undefined)[];
  meshEnabled?: boolean;
  network?: string;
  hostOnline?: boolean;
  signalStream?: boolean;
  browserOnline?: boolean;
  pending?: number;
  hostCanRead?: boolean | null;
}

export interface NetworkSummary {
  readonly state: NetworkState;
  readonly label: string;
  readonly detail: string;
  readonly direct: number;
  readonly relayed: number;
  readonly pending: number;
}

/**
 * The network indicator's state from:
 *   people         other people online (devices, from presence)
 *   links          this device's direct links (`session.peers.list()`): `{ peer, reasons }`
 *   meshEnabled    whether the session runs the peer mesh (`session.peers.enabled`)
 *   network        `session.status.network`: 'online', 'offline' (host sync off) or 'paused' (off
 *                  the network); absent from an older session, which gives `hostOnline` instead
 *   hostOnline     whether it syncs with the host (`session.status.online`), without `network`
 *   signalStream   `session.status.signalStream`: false while live cursors cannot flow
 *   browserOnline  `navigator.onLine`
 *   pending        writes waiting for the host (`status.pendingOperations`)
 *   hostCanRead    true on a public page (the host stores readable data), false when its
 *                  data is encrypted and the host is known to keep no key to it, to the page's
 *                  Home either; null when unknown (then nothing is claimed)
 * Returns `{ state, label, detail, direct, relayed, pending }`; `state` is one of 'offline',
 * 'paused', 'host-off', 'alone', 'direct', 'mixed', 'relay'.
 */
export function networkSummary({
  people = [],
  links = [],
  meshEnabled = false,
  network,
  hostOnline = true,
  signalStream,
  browserOnline = true,
  pending = 0,
  hostCanRead = null,
}: NetworkSummaryOptions = {}): NetworkSummary {
  const net = network === 'online' || network === 'offline' || network === 'paused' ? network : (hostOnline ? 'online' : 'offline');
  const online = people.filter((person): person is { readonly device: string } => typeof person?.device === 'string');
  const linked = new Set(links.map(link => link?.peer).filter((peer): peer is string => typeof peer === 'string'));
  const direct = online.filter(person => linked.has(person.device)).length;
  const relayed = online.length - direct;
  const waiting = Number.isSafeInteger(pending) && pending > 0 ? pending : 0;
  const changes = (n: number) => `${n} change${n === 1 ? '' : 's'}`;
  const trust = 'Your changes are signed on this device, and everyone checks the signatures, so neither the host nor anyone else can change or forge them.';
  const reading = hostCanRead === true ? ' This page is public: the host stores a copy, and anyone with the link can read it.'
    : hostCanRead === false ? ' The page\'s data is encrypted for its members, and the host keeps no key to it.' : '';
  let state: NetworkState;
  let label: string;
  let detail: string;
  if (!browserOnline) {
    state = 'offline';
    label = waiting ? `Offline · ${changes(waiting)} waiting` : 'Offline';
    detail = 'This device is offline. Keep working: your changes are saved here and sent when the network is back.';
  } else if (net === 'paused') {
    state = 'paused';
    label = waiting ? `Paused · ${changes(waiting)} waiting` : 'Paused';
    detail = 'This page is off the network: no direct links, no host and no live cursors from others. Your changes wait on this device and go out when you resume. Your other tabs in this browser still see your cursor.';
  } else if (net === 'offline') {
    state = 'host-off';
    label = waiting ? `Host sync off · ${changes(waiting)} waiting` : 'Host sync off';
    detail = 'Syncing with the host is off; your changes wait on this device until it is back on.' +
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
  // Live cursors and drafts need the signal stream or a link; say so when neither carries them
  if (net === 'online' && browserOnline && online.length && signalStream === false && relayed > 0) {
    detail += ' Live cursors are reconnecting; changes still arrive.';
  }
  return Object.freeze({ state, label, detail: `${detail} ${trust}${reading}`, direct, relayed, pending: waiting });
}

/**
 * Counts what a reconnect sent. Feed it each status (`update({ online, pending })`, with `online`
 * false while the browser is offline or the page is paused or not syncing); it returns `{ synced: n }` once the
 * writes that waited while offline have all been taken by the host (`pending` back to 0 after
 * coming online), else null.
 */
export function createSyncTally() {
  let offline = false, peak = 0, armed = false;
  return Object.freeze({
    update({ online, pending }: { online: boolean; pending?: number }): Readonly<{ synced: number }> | null {
      const waiting = typeof pending === 'number' && Number.isSafeInteger(pending) && pending > 0 ? pending : 0;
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

/** A session that may take itself off the network. */
export interface PausableSession {
  readonly network?: { pause?: () => unknown; resume?: () => unknown } | null;
}

/** Whether `session` can take itself off the network (`session.network.pause()`). */
export const canPauseNetwork = (
  session: PausableSession | null | undefined,
): session is { readonly network: { pause: () => unknown; resume: () => unknown } } =>
  typeof session?.network?.pause === 'function' && typeof session.network.resume === 'function';

/**
 * Take the page off the network (true) or back on (`session.network.pause()` / `resume()`): no
 * stand-in, a session without them refuses with NETWORK_PAUSE_UNAVAILABLE.
 */
export async function pauseNetwork(session: PausableSession | null | undefined, paused: boolean): Promise<void> {
  if (!canPauseNetwork(session)) throw Object.assign(Error('This page cannot take itself off the network'), { code: 'NETWORK_PAUSE_UNAVAILABLE' });
  await (paused ? session.network.pause() : session.network.resume());
}
