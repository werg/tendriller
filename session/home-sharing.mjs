// Cross-origin transport for Chronolog observations. Custody secrets release keys;
// admission separately verifies the source computation and exact device grant.
const CHANNEL = 'tendriller-sharing/v1';
const HEX = /^[0-9a-f]{64}$/u;
const SIGNING_KEY = /^[0-9a-f]{3904}$/u, WRAP_KEY = /^[0-9a-f]{2432}$/u;
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const secureOrigin = raw => {
  const u = new URL(raw);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw new Error('Secure Home origin required.');
  return u.origin;
};

// Transport retries can carry a large, identical replay graph while its first
// delivery is still being verified. Compare the complete clone data, never just
// claimed certificate IDs: a repaired graph with different bytes must still run.
function sameCloneData(a, b, depth = 0, activeA = new WeakSet(), activeB = new WeakSet()) {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b);
  if (depth > 64 || activeA.has(a) || activeB.has(b)) return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || !(a.buffer instanceof ArrayBuffer) || !(b.buffer instanceof ArrayBuffer) || a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  } else {
    const ap = Object.getPrototypeOf(a), bp = Object.getPrototypeOf(b);
    if (ap !== bp || (ap !== Object.prototype && ap !== null)) return false;
  }
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  activeA.add(a); activeB.add(b);
  try {
    return keys.every(key => {
      const left = Object.getOwnPropertyDescriptor(a, key), right = Object.getOwnPropertyDescriptor(b, key);
      return left && right && 'value' in left && 'value' in right && sameCloneData(left.value, right.value, depth + 1, activeA, activeB);
    });
  } finally { activeA.delete(a); activeB.delete(b); }
}

const sameEvidence = (a, b) => sameCloneData(a.packet, b.packet) && sameCloneData(a.custodyPacket, b.custodyPacket);
const sameAdmission = (a, b) => a.type === b.type && a.secret === b.secret && a.source === b.source && a.generation === b.generation && sameEvidence(a, b);

/** Public, replay-verified lifetime of a Home recovery key group; no epoch secret is exported. */
export async function prepareHomeCustody(session, target) {
  const visibility = await session.groups.visibility('homeRecovery');
  if (!visibility?.canRead || visibility.everyone || !HEX.test(visibility.group ?? '')) throw new Error('Owner-only Home recovery group required.');
  const group = visibility.group;
  const projection = { kind: 'query', topic: '$keys', input: { kind: 'currentEpoch', group } };
  const binding = new TextEncoder().encode(target + ':' + group);
  const exportName = 'custody-' + hex(new Uint8Array(await crypto.subtle.digest('SHA-256', binding))).slice(0, 56);
  const current = (await session.query('$exports', { name: exportName }).catch(error => {
    if (String(error?.message).includes('APPLICATION_QUERY_UNKNOWN')) return { value: null };
    throw error;
  })).value;
  if (!current) {
    const operation = await session.observations.defineExport({ name: exportName, projection, recipients: [target], disclosure: 'full-replay' });
    if ((await operation.materialized()).outcome !== 'accepted') throw new Error('Home custody disclosure refused.');
  } else if ((current.projection?.kind !== 'query' || current.projection?.topic !== '$keys' || current.projection?.input?.kind !== 'currentEpoch' || current.projection?.input?.group !== group) || !current.recipients?.includes(target)) {
    throw new Error('Home recovery group changed; renew the custody export policy.');
  }
  const packet = await session.observations.share(exportName, target);
  const expected = packet.certificate.result?.value;
  if (expected?.group !== group || !Number.isSafeInteger(expected.epoch) || expected.epoch < 0 || !HEX.test(expected.keyCommitment ?? '') ||
      !SIGNING_KEY.test(expected.mailboxVerifyKey ?? '') || expected.rotateOnRemove !== true) throw new Error('Home recovery group must rotate on removal.');
  return { source: packet.certificate.source, group, exportName, packet };
}

export function attachHomeSharingResponder({ session, getPageSecret, isAllowedOrigin, targetWindow = globalThis }) {
  const peers = new Map();
  let closed = false, retryTimer, sourceRevision = 0;
  async function send(peer, initial) {
    // Retries can arrive while a cold source is constructing a replay witness.
    // Share that work, and reuse the witness until source state changes.
    if (peer.delivery) {
      await peer.delivery;
      if (!closed && peer.cached?.revision !== sourceRevision) await send(peer, initial);
      return;
    }
    peer.delivery = (async () => {
      const revision = sourceRevision;
      const cached = peer.cached;
      const packet = cached?.revision === revision ? cached.packet : await session.observations.share('grant-' + peer.generation, peer.logId);
      const custodyPacket = cached?.revision === revision ? cached.custodyPacket : await session.observations.share(peer.custodyExportName, peer.logId);
      peer.cached = { revision, packet, custodyPacket };
      const credentials = initial ? { secret: await getPageSecret(peer.origin, peer.logId), source: peer.source, generation: peer.generation } : {};
      if (!closed && !peer.window.closed) peer.window.postMessage({ channel: CHANNEL, type: initial ? 'admission' : 'evidence', nonce: peer.nonce, logId: peer.logId, ...credentials, packet, custodyPacket }, peer.origin);
    })();
    try { await peer.delivery; } finally { peer.delivery = undefined; }
  }
  async function onMessage(event) {
    const d = event.data;
    if (closed || !d || d.channel !== CHANNEL || d.type !== 'request' || !HEX.test(d.logId ?? '') || !/^[0-9a-f]{32}$/u.test(d.nonce ?? '') ||
        !SIGNING_KEY.test(d.device?.publicKey ?? '') || !WRAP_KEY.test(d.device?.wrapKey ?? '') || !event.source) return;
    if (!await isAllowedOrigin(event.origin, d.logId) || !HEX.test(await getPageSecret(event.origin, d.logId) ?? '') || closed) return;
    const key = event.origin + ':' + d.nonce;
    const existing = peers.get(key);
    if (existing) {
      if (existing.window === event.source && !existing.pending) await send(existing, true);
      return;
    }
    for (const [id, old] of peers) if (old.window.closed || old.window === event.source) peers.delete(id);
    if (peers.size >= 64) return;
    // Reserve before awaiting: repeated requests while Home boots cannot issue duplicate grants.
    const peer = { window: event.source, origin: event.origin, nonce: d.nonce, logId: d.logId, pending: true };
    peers.set(key, peer);
    try {
      // Explicit fields: a child must never override the allowlisted target or reducer action.
      const device = { publicKey: d.device.publicKey, wrapKey: d.device.wrapKey };
      const state = (await session.query('$devices').catch(error => {
        if (String(error?.message).includes('APPLICATION_QUERY_UNKNOWN')) return { value: null };
        throw error;
      })).value;
      const match = Object.entries(state?.grants ?? {}).find(([, g]) => g.target === d.logId && g.publicKey === device.publicKey && g.wrapKey === device.wrapKey);
      const live = match && (await session.query('$devices', { generation: match[0] })).value;
      const grant = live ? { source: (await session.extensions.call('admission.state', [])).logId, generation: match[0] }
        : await session.observations.authorizeDevice({ ...device, target: d.logId });
      const custody = await prepareHomeCustody(session, d.logId);
      Object.assign(peer, { source: grant.source, generation: grant.generation, custodyExportName: custody.exportName, pending: false });
      await send(peer, true);
    } catch (error) {
      peers.delete(key);
      if (!closed) event.source.postMessage({ channel: CHANNEL, type: 'error', nonce: d.nonce, logId: d.logId, message: error?.message || 'Home could not authorize this device.' }, event.origin);
    }
  }
  const listener = event => { void onMessage(event).catch(() => {}); };
  targetWindow.addEventListener('message', listener);
  let sending = false, again = false;
  const publish = async () => {
    again = true;
    if (sending) return;
    sending = true;
    try {
      while (again && !closed) {
        again = false;
        for (const [key, peer] of peers) {
          if (peer.window.closed) { peers.delete(key); continue; }
          if (!peer.pending) await send(peer, false).catch(() => {
            if (!retryTimer && !closed) retryTimer = setTimeout(() => { retryTimer = undefined; void publish(); }, 5000);
          });
        }
      }
    } finally { sending = false; }
  };
  const stop = session.onChange(() => { sourceRevision++; void publish(); });
  const close = () => { closed = true; stop(); clearTimeout(retryTimer); peers.clear(); targetWindow.removeEventListener('message', listener); session.signal?.removeEventListener('abort', close); };
  session.signal?.addEventListener('abort', close, { once: true });
  return { close };
}

/** Called in a click handler; opens Home before awaiting Worker identity so popup policy works. */
export function requestHomeSharing(session, homeUrl, { targetWindow = globalThis, homeWindow, timeoutMs = 90000, onError } = {}) {
  const origin = secureOrigin(homeUrl), peer = homeWindow ?? targetWindow.open(homeUrl, '_blank');
  if (!peer) throw new Error('Allow a Home window to authorize this device.');
  const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
  let closed = false, stop;
  const close = () => { closed = true; stop?.(); };
  const ready = (async () => {
    const identity = await session.extensions.call('admission.sharing.identity', []);
    if (closed || session.signal?.aborted) throw new Error('Home authorization cancelled.');
    const { logId, publicKey, wrapKey } = identity;
    const device = { publicKey, wrapKey };
    return new Promise((resolve, reject) => {
      let admitted = false, working = false, retryWork, completed;
      const queue = [];
      const cleanup = () => {
        clearInterval(retry); clearTimeout(timer); clearTimeout(retryWork);
        completed = undefined;
        targetWindow.removeEventListener('message', onMessage);
        session.signal?.removeEventListener('abort', close);
      };
      const fail = error => { if (!admitted) { closed = true; cleanup(); reject(error); } else onError?.(error); };
      const drain = async () => {
        if (working || closed) return;
        working = true;
        try {
          while (!closed && queue.length) {
            // Evidence can overtake admission. Retain every packet and establish membership first.
            const index = admitted ? 0 : queue.findIndex(d => d.type === 'admission');
            if (index < 0) break;
            const d = queue[index];
            if (admitted && completed && sameEvidence(completed, d)) { queue.splice(index, 1); continue; }
            try {
              if (admitted) await session.extensions.call('admission.sharing.receive', [d.packet, d.custodyPacket]);
              else await session.extensions.call('admission.sharing.unlock', [{ secret: d.secret, source: d.source, generation: d.generation, packet: d.packet, custodyPacket: d.custodyPacket }]);
            } catch (error) {
              onError?.(error);
              // Missing dependencies and transient Worker failures must not lose final revocations.
              retryWork = setTimeout(() => { retryWork = undefined; void drain(); }, 1000);
              break;
            }
            if (closed) return;
            completed = { packet: d.packet, custodyPacket: d.custodyPacket };
            queue.splice(index, 1);
            if (!admitted && !closed) {
              admitted = true; clearTimeout(timer); clearInterval(retry); resolve({ received: true });
            }
          }
        } finally { working = false; }
      };
      const onMessage = event => {
        const d = event.data;
        if (closed || event.source !== peer || event.origin !== origin || d?.channel !== CHANNEL || d.nonce !== nonce || d.logId !== logId) return;
        if (d.type === 'error') { fail(new Error(d.message || 'Home authorization failed.')); return; }
        if (!['admission', 'evidence'].includes(d.type) || !d.packet) return;
        // A pending/failed packet stays queued. Only exact retransmissions are
        // coalesced; every distinct proof, disclosure, custody tuple or CAS byte
        // keeps its place. Retain at most one successful pair for late retries.
        if (queue.some(queued => admitted ? sameEvidence(queued, d) : sameAdmission(queued, d)) ||
            (admitted && completed && sameEvidence(completed, d))) return;
        // Other window listeners can mutate MessageEvent.data after this handler.
        // The pending and successful comparison records must own their bytes.
        queue.push(structuredClone({ type: d.type, packet: d.packet, custodyPacket: d.custodyPacket, secret: d.secret, source: d.source, generation: d.generation }));
        void drain();
      };
      const request = () => { try { peer.postMessage({ channel: CHANNEL, type: 'request', logId, device, nonce }, origin); } catch {} };
      const retry = setInterval(request, 1000), timer = setTimeout(() => fail(new Error('Home authorization timed out.')), timeoutMs);
      stop = () => { cleanup(); queue.length = 0; if (!admitted) reject(new Error('Home authorization cancelled.')); };
      targetWindow.addEventListener('message', onMessage);
      session.signal?.addEventListener('abort', close, { once: true });
      request();
    });
  })();
  return { ready, close };
}
