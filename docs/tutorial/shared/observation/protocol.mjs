// Optional application convention, not a Tendriller or Chronolog protocol.
export const TOPICS = Object.freeze({
  sample: 'sensing-reference/location',
  reply: 'sensing-reference/reply',
  request: 'sensing-reference/request',
  stop: 'sensing-reference/stop',
});

export const MAX_AGE_MS = 5000;
export const MAX_FUTURE_MS = 1000;
export const MAX_ACCURACY_M = 100;

/** @typedef {'simulated' | 'location'} ObservationSource */
/** @typedef {{ source: ObservationSource, sampledAtMs: number, latitude: number, longitude: number, accuracyM: number }} Fix */
/** @typedef {{ recipient: string, streamId: string, sequence: number, requestId: string | null, fix: Fix }} Sample */
/** @typedef {{ recipient: string, streamId: string }} Stop */
/** @typedef {{ recipient: string, streamId: string, sequence: number, requestId: string | null, sampledAtMs: number, status: 'accepted' | 'stale' }} Reply */
/** @typedef {{ recipient: string, requestId: string, source: ObservationSource, expiresAtMs: number }} ObservationRequest */
/** @typedef {{ text: string, streamId: string, sequence: number, requestId: string | null, fix: Fix }} RetentionInput */
/**
 * The page session, as far as observing uses it.
 * @typedef {Pick<import('@tendriller/core/page-session').PageSession, 'applicationId' | 'identity' | 'signal' | 'status' | 'onStatus' | 'signals'>} ObservationSession
 */

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const deviceId = value => typeof value === 'string' && /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/u.test(value);

/**
 * An object with the expected keys, each field read as the type the caller's next checks require.
 * No inline casts below: esbuild keeps them in the pinned reducer program's bytes.
 * @typedef {{ source: string, sampledAtMs: number, latitude: number, longitude: number, accuracyM: number, text: string, streamId: string, sequence: number, requestId: string | null, status: string, expiresAtMs: number, recipient: string, fix: unknown }} Candidate
 */
/**
 * @param {unknown} value
 * @param {readonly string[]} expected
 * @returns {value is Candidate}
 */
const exactKeys = (value, expected) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...expected].sort().join(',');

/**
 * @param {unknown} value
 * @returns {value is Fix}
 */
export function validFix(value) {
  return exactKeys(value, ['source', 'sampledAtMs', 'latitude', 'longitude', 'accuracyM'])
    && ['simulated', 'location'].includes(value.source)
    && Number.isSafeInteger(value.sampledAtMs) && value.sampledAtMs > 0
    && Number.isFinite(value.latitude) && Math.abs(value.latitude) <= 90
    && Number.isFinite(value.longitude) && Math.abs(value.longitude) <= 180
    && Number.isFinite(value.accuracyM) && value.accuracyM >= 0 && value.accuracyM <= MAX_ACCURACY_M;
}

/**
 * @param {unknown} value
 * @returns {value is Sample}
 */
export function validSample(value) {
  return exactKeys(value, ['recipient', 'streamId', 'sequence', 'requestId', 'fix'])
    && deviceId(value.recipient)
    && id(value.streamId)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && (value.requestId === null || id(value.requestId))
    && validFix(value.fix);
}

/**
 * @param {unknown} value
 * @returns {value is Stop}
 */
export function validStop(value) {
  return exactKeys(value, ['recipient', 'streamId'])
    && deviceId(value.recipient)
    && id(value.streamId);
}

/**
 * @param {unknown} value
 * @returns {value is Reply}
 */
export function validReply(value) {
  return exactKeys(value, ['recipient', 'streamId', 'sequence', 'requestId', 'sampledAtMs', 'status'])
    && deviceId(value.recipient)
    && id(value.streamId)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && (value.requestId === null || id(value.requestId))
    && Number.isSafeInteger(value.sampledAtMs) && value.sampledAtMs > 0
    && ['accepted', 'stale'].includes(value.status);
}

/**
 * @param {unknown} fix
 * @param {number} [now]
 * @param {number} [maxAgeMs]
 */
export function fresh(fix, now = Date.now(), maxAgeMs = MAX_AGE_MS) {
  return validFix(fix) && now - fix.sampledAtMs <= maxAgeMs && fix.sampledAtMs - now <= MAX_FUTURE_MS;
}

/**
 * @param {unknown} value
 * @param {number} [now]
 * @returns {value is ObservationRequest}
 */
export function validRequest(value, now = Date.now()) {
  return exactKeys(value, ['recipient', 'requestId', 'source', 'expiresAtMs'])
    && deviceId(value.recipient)
    && id(value.requestId)
    && ['simulated', 'location'].includes(value.source)
    && Number.isSafeInteger(value.expiresAtMs) && value.expiresAtMs > now && value.expiresAtMs <= now + 30_000;
}

/**
 * The public session reports whether it reaches the host (`online`) and how many devices it is linked to
 * directly (`connectedPeers`), not who is there. Either permits an attempt;
 * the authenticated author of each frame, its sample age and its expiry define whether the actual target is
 * available. A count is never evidence that a particular remote peer is present.
 * @param {Pick<ObservationSession, 'status'>} session
 */
export function connected(session) {
  return session.status?.online === true || (session.status?.connectedPeers ?? 0) > 0;
}

/**
 * @param {Pick<ObservationSession, 'onStatus'>} session
 * @param {Parameters<ObservationSession['onStatus']>[0]} callback
 */
export function observeConnection(session, callback) {
  return session.onStatus(callback);
}

/**
 * @param {unknown} value
 * @returns {value is RetentionInput}
 */
export function validRetentionInput(value) {
  return exactKeys(value, ['text', 'streamId', 'sequence', 'requestId', 'fix'])
    && typeof value.text === 'string' && value.text.trim().length > 0 && value.text.length <= 2000
    && id(value.streamId)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && (value.requestId === null || id(value.requestId))
    && validFix(value.fix);
}

/**
 * @param {unknown} sample
 * @param {unknown} text
 * @returns {RetentionInput}
 */
export function retentionInput(sample, text) {
  if (!validSample(sample) || typeof text !== 'string' || !text.trim() || text.length > 2000) {
    throw Error('Review a bounded observation before retaining it.');
  }
  return {
    text: text.trim(),
    streamId: sample.streamId,
    sequence: sample.sequence,
    requestId: sample.requestId,
    fix: structuredClone(sample.fix),
  };
}

// One capture run of one device: the page log's relay authenticates the sender (`authorId`);
// each run (each tab, each Share) draws a fresh random `streamId`.
/** @param {{ readonly authorId?: unknown, readonly payload?: unknown } | null | undefined} envelope */
export function streamIdentity(envelope) {
  const streamId = /** @type {{ streamId?: unknown } | null | undefined} */ (envelope?.payload)?.streamId;
  if (!deviceId(envelope?.authorId) || !id(streamId)) return null;
  return JSON.stringify([envelope.authorId, streamId]);
}
