// Bounded public CAS exchange over an already origin/window/nonce-bound channel.
// Bytes authenticate only after the recipient's independent observation verifier accepts them.
const HASH = /^[0-9a-f]{64}$/u;
const REQUEST = /^[0-9a-f]{32}$/u;
const MAX_NODES = 64, MAX_BYTES = 8 * 1024 * 1024;
let serving = 0;
const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const hashesValid = hashes => Array.isArray(hashes) && hashes.length > 0 && hashes.length <= MAX_NODES && hashes.every(hash => HASH.test(hash));
function nodesValid(nodes) {
  if (!Array.isArray(nodes) || nodes.length > MAX_NODES) return false;
  let bytes = 0;
  for (const node of nodes) {
    if (!HASH.test(node?.hash ?? '') || !(node.bytes instanceof Uint8Array)) return false;
    bytes += node.bytes.byteLength;
    if (bytes > MAX_BYTES) return false;
  }
  return true;
}

export function createEvidenceExchange({ post, readNodes, releasePrepared, timeoutMs = 20_000 }) {
  const pending = new Map();
  const retained = new Map();
  let closed = false;
  const release = async lease => {
    const transfer = retained.get(lease);
    if (!transfer) return;
    await releasePrepared(transfer);
    if (retained.get(lease) === transfer) retained.delete(lease);
  };
  return {
    retain(packet) {
      if (!packet?.transfer) return packet;
      if (closed && typeof releasePrepared === 'function') void releasePrepared(packet.transfer).catch(() => {});
      if (closed || typeof releasePrepared !== 'function' || !HASH.test(packet.transfer.lease ?? '')) throw new Error('Prepared evidence needs an active transfer owner.');
      retained.set(packet.transfer.lease, packet.transfer);
      return packet;
    },
    release(packet) { return packet?.transfer ? release(packet.transfer.lease) : Promise.resolve(); },
    acknowledge(...packets) {
      const leases = [...new Set(packets.map(packet => packet?.transfer?.lease).filter(lease => HASH.test(lease ?? '')))];
      if (!closed && leases.length) post({type:'cas-release',leases});
    },
    requestNodes(hashes) {
      if (closed || !hashesValid(hashes) || pending.size >= 4) return Promise.reject(new Error('Evidence request unavailable or outside its bound.'));
      return new Promise((resolve, reject) => {
        const id = requestId();
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('Public evidence transfer timed out.')); }, timeoutMs);
        pending.set(id, { resolve, reject, timer, hashes: [...hashes] });
        try { post({ type: 'cas-request', requestId: id, hashes }); }
        catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
      });
    },
    accept(message) {
      if (!['cas-request', 'cas-nodes', 'cas-release'].includes(message.type)) return false;
      if (message.type === 'cas-release') {
        if (!closed && Array.isArray(message.leases) && message.leases.length <= MAX_NODES) {
          for (const lease of message.leases) if (HASH.test(lease ?? '')) void release(lease).catch(() => {});
        }
        return true;
      }
      if (closed || !REQUEST.test(message.requestId ?? '')) return true;
      if (message.type === 'cas-nodes') {
        const waiting = pending.get(message.requestId);
        if (!waiting) return true;
        pending.delete(message.requestId); clearTimeout(waiting.timer);
        if (!message.error && nodesValid(message.nodes) && waiting.hashes.every(hash => message.nodes.some(node => node.hash === hash))) waiting.resolve(message.nodes);
        else waiting.reject(new Error('Public evidence transfer was refused or malformed.'));
      } else {
        const reply = extra => { if (!closed) { try { post({ type: 'cas-nodes', requestId: message.requestId, ...extra }); } catch { /* The requester times out if its window has gone away. */ } } };
        if (!hashesValid(message.hashes) || serving >= 2 || typeof readNodes !== 'function') { reply({ error: true }); return true; }
        serving++;
        void Promise.resolve().then(() => readNodes(message.hashes)).then(nodes => {
          if (!nodesValid(nodes)) throw new Error('Public evidence exceeds its transport budget.');
          reply({ nodes });
        }).catch(() => reply({ error: true })).finally(() => { serving--; });
      }
      return true;
    },
    close() {
      closed = true;
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('Evidence exchange closed.')); }
      pending.clear();
      for (const lease of retained.keys()) void release(lease).catch(() => {});
    },
  };
}

/** Keep the exact certificate fixed while supplying missing CAS or advancing bounded local work. */
export async function hydrateObservation(packet, { step, requestNodes, cancelVerification, closed = () => false }, consume = verified => verified) {
  let next = packet, verification;
  try { for (;;) {
    if (closed()) throw new Error('Observation verification cancelled.');
    const result = await step(next, verification ? {verification} : {});
    verification = result?.verification ?? verification;
    if (verification && typeof cancelVerification !== 'function') throw new Error('Observation verification needs a retention owner.');
    if (closed()) throw new Error('Observation verification cancelled.');
    if (result?.status === 'verified') return await consume(result.verified);
    if (result?.status === 'requires-inputs') {
      // Optional tools can import transport helpers before a page runtime is installed.
      const { ObservationInputsRequiredError } = await import('@chronolog/peer-session/browser');
      throw new ObservationInputsRequiredError(result);
    }
    if (result?.status !== 'pending' || !Array.isArray(result.missing) || result.missing.length > MAX_NODES || result.missing.some(hash => !HASH.test(hash))) throw new Error('Invalid observation verification progress.');
    const casNodes = result.missing.length ? await requestNodes(result.missing) : [];
    next = { ...packet, casNodes };
    // Missing=[] means bounded verification work remains, not false or unavailable authority.
    await new Promise(resolve => setTimeout(resolve, 0));
  } } finally { if (verification) await cancelVerification?.(verification); }
}

/** Hold all independently verified inputs until the dependent operation has consumed them. */
export async function withObservationEvidence(packets, options, consume) {
  const next = index => index === packets.length ? consume() : hydrateObservation(packets[index], options, () => next(index + 1));
  return next(0);
}
