// Stalled-renegotiation recovery for the tab's Chronolog WebRTC connections.
//
// Adding a camera, microphone or screen track to a connected peer renegotiates the existing
// RTCPeerConnection in-band (W3C Perfect Negotiation, run by Chronolog). Perfect Negotiation
// assumes every offer reaches the other side. When one does not (the peer dropped it because
// it had not finished verifying this device yet, or the send timed out), the offerer waits in
// `have-local-offer` forever; if it is the impolite side it also ignores the other side's
// offers, so both end up in `have-local-offer` and no media flows on a healthy link.
//
// The watchdog rolls such a stalled offer back once it has waited `stallMs` (likewise an offer
// this side received but never answered, for example when its answer timed out). The connection is
// stable again, the browser fires `negotiationneeded` for the tracks still to be negotiated,
// and Chronolog sends a fresh offer, which the other side (polite or now stable) answers.
// Only renegotiations of a connection that has connected are touched: the initial offer is
// Chronolog's own connection attempt, with its own timeout and relay fallback.

export const NEGOTIATION_STALL_MS = 8_000;
const MAX_STALL_MS = 60_000;

/**
 * Returns `{ createPeerConnection, watch, connections, close }`. Pass `createPeerConnection`
 * to `openBrowserOwner({ createPeerConnection })` so every tab connection is watched; it builds
 * each connection with the current `globalThis.RTCPeerConnection`.
 */
export function createNegotiationWatchdog({
  stallMs = NEGOTIATION_STALL_MS,
  create = config => new globalThis.RTCPeerConnection(config),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = id => clearTimeout(id),
  onRecover,
} = {}) {
  const watched = new Map(); // pc -> { timer, stalls, off }
  let closed = false;

  const watch = pc => {
    if (closed || !pc || watched.has(pc) || typeof pc.addEventListener !== 'function') return pc;
    const entry = { timer: null, stalls: 0, connected: pc.connectionState === 'connected', state: null, offer: null, rollingBack: false };
    const pending = () => pc.signalingState === 'have-local-offer' || pc.signalingState === 'have-remote-offer';
    const offerOf = () => (pc.signalingState === 'have-local-offer' ? pc.localDescription : pc.remoteDescription)?.sdp ?? null;
    const disarm = () => { if (entry.timer !== null) { clearTimer(entry.timer); entry.timer = null; } };
    const check = () => {
      entry.timer = null;
      if (closed || !entry.connected || !pending()) return;
      // A different offer than the one we waited on: a new negotiation, wait for it afresh.
      if (pc.signalingState !== entry.state || offerOf() !== entry.offer) { arm(); return; }
      entry.stalls++;
      entry.rollingBack = true;
      // Our own unanswered offer, or an offer we received and never answered (an answer that
      // timed out): roll it back so the next negotiation can start from a stable connection.
      Promise.resolve()
        .then(() => entry.state === 'have-local-offer' ? pc.setLocalDescription({ type: 'rollback' }) : pc.setRemoteDescription({ type: 'rollback' }))
        .then(() => { try { onRecover?.({ pc, stalls: entry.stalls, state: entry.state }); } catch {} })
        .catch(() => {})
        .finally(() => { entry.rollingBack = false; });
    };
    const arm = () => {
      disarm();
      if (!entry.connected || !pending()) return;
      entry.state = pc.signalingState;
      entry.offer = offerOf();
      // Each further stall on this connection waits longer (8 s, 16 s, 32 s, then 60 s).
      entry.timer = setTimer(check, Math.min(MAX_STALL_MS, stallMs * 2 ** Math.min(entry.stalls, 3)));
    };
    const onSignaling = () => {
      if (pc.signalingState === 'closed') { forget(); return; }
      if (pending()) arm();
      else {
        disarm();
        // A negotiation that completed (not one we rolled back) resets the backoff.
        if (pc.signalingState === 'stable' && !entry.rollingBack) entry.stalls = 0;
      }
    };
    const onConnection = () => {
      if (pc.connectionState === 'closed') { forget(); return; }
      if (pc.connectionState === 'connected' && !entry.connected) { entry.connected = true; onSignaling(); }
    };
    const forget = () => {
      disarm();
      pc.removeEventListener('signalingstatechange', onSignaling);
      pc.removeEventListener('connectionstatechange', onConnection);
      watched.delete(pc);
    };
    pc.addEventListener('signalingstatechange', onSignaling);
    pc.addEventListener('connectionstatechange', onConnection);
    entry.off = forget;
    watched.set(pc, entry);
    return pc;
  };

  return Object.freeze({
    createPeerConnection: config => watch(create(config)),
    watch,
    connections: () => [...watched.keys()],
    close() {
      closed = true;
      for (const entry of [...watched.values()]) entry.off();
    },
  });
}
