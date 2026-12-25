// Authenticated session signals are visible to application readers. A target
// device is routing metadata, not a private recipient or a grant of authority.
export const INFERENCE_TOPICS = Object.freeze({ request: 'media/inference/request', cancel: 'media/inference/cancel', reply: 'media/inference/reply' });
// Request and reply JSON share this budget with the full ML-DSA-65 signer and
// signature in a 16 KiB signal frame. Individual field limits are additional
// bounds, not a promise that every field's maximum fits together.
export const INFERENCE_LIMITS = Object.freeze({ evidenceBytes: 8 * 1024 * 1024, wireBytes: 10_000, contextBytes: 4096, suggestionBytes: 6000, promptCharacters: 2000 });
export const IMAGE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
// Bounded clips use the same immutable evidence transport. Provider support is
// separate: the bundled OpenAI image adapter deliberately rejects audio.
export const AUDIO_TYPES = Object.freeze(['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/wav']);
export const MEDIA_TYPES = Object.freeze([...IMAGE_TYPES, ...AUDIO_TYPES]);
// MediaRecorder commonly includes a codecs parameter on its local Blob.
// Content references use the canonical type/subtype; staging normalizes only
// that metadata while preserving the original capture bytes and digest.
// Byte limits bound transport; acquisition controllers additionally bound time.
/** @param {unknown} type */
export function normalizeEvidenceType(type) {
  if (typeof type !== 'string' || type.length > 128 || /[\x00-\x1f\x7f]/u.test(type)) return null;
  if (IMAGE_TYPES.includes(type)) return type;
  const base = type.split(';', 1)[0].trim().toLowerCase();
  return AUDIO_TYPES.includes(base) ? base : null;
}
/** @param {unknown} type */
export function isEvidenceType(type) { return normalizeEvidenceType(type) !== null; }
export const digestPattern = /^[a-f0-9]{64}$/u;
/** @type {(value: unknown) => value is string} */
export const validDeviceId = /** @returns {value is string} */ value => typeof value === 'string' && /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/u.test(value);
export const validId = /** @returns {value is string} */ (/** @type {unknown} */ value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);
/** @param {string} code */
export function inferenceError(code) {
  const messages = { cancelled: 'Analysis was cancelled. No suggestion was accepted.', deadline: 'Analysis timed out. Retry only if you want a new provider request.',
    busy: 'The authorized inference peer is busy. Try again after it finishes.', budget: 'The native inference request budget is exhausted.',
    invalid: 'The inference request is invalid or exceeds its limits.', source: 'The immutable evidence bytes do not match this request.',
    conflict: 'This request identity was already used with different inputs.', provider: 'The selected inference provider failed. Check the private native process.',
    closed: 'The inference connection is closed.', unavailable: 'The inference peer is unavailable. Keep the candidate and try again deliberately.' };
  return Object.assign(Error(messages[/** @type {keyof typeof messages} */ (code)] ?? 'Analysis could not finish.'), { code });
}
/** @param {Uint8Array | ArrayBuffer} bytes */
export async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', /** @type {BufferSource} */ (bytes)))].map(value => value.toString(16).padStart(2, '0')).join('');
}
// Hash every decoded public-key byte for compact routing. Authorization still
// compares the complete identity from the authenticated signal envelope.
/** @param {unknown} publicKey */
export async function deviceFingerprint(publicKey) {
  if (!validDeviceId(publicKey)) throw inferenceError('invalid');
  // A valid id is hex pairs, so the match is not null.
  return sha256(Uint8Array.from(/** @type {RegExpMatchArray} */ (publicKey.match(/../gu)), value => Number.parseInt(value, 16)));
}
const PRINCIPAL_HEAD = new Uint8Array([
  ...new TextEncoder().encode('chronolog/principal/v2'),
  0x82, 0x69, ...new TextEncoder().encode('ml-dsa-65'), 0x59, 0x07, 0xa0,
]);
/** Chronolog 0.4.0 64-hex PrincipalId derived from a 3904-hex ML-DSA-65 public key (or returned as-is when already a 64-hex PrincipalId). @param {unknown} publicKey */
export async function devicePrincipalId(publicKey) {
  if (!validDeviceId(publicKey)) throw inferenceError('invalid');
  if (publicKey.length === 64) return publicKey;
  const keyBytes = Uint8Array.from(/** @type {RegExpMatchArray} */ (publicKey.match(/../gu)), value => Number.parseInt(value, 16));
  const combined = new Uint8Array(PRINCIPAL_HEAD.length + keyBytes.length);
  combined.set(PRINCIPAL_HEAD, 0);
  combined.set(keyBytes, PRINCIPAL_HEAD.length);
  return sha256(combined);
}
/**
 * The value as it arrives over the wire, within `maximum` bytes; `unknown` in, the caller's shape out.
 * @template [T=unknown]
 * @param {unknown} value
 * @param {number} maximum
 * @returns {T}
 */
export function jsonCopy(value, maximum) {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string' || new TextEncoder().encode(encoded).length > maximum) throw inferenceError('invalid');
  return JSON.parse(encoded);
}
/** @param {unknown} value */
export function requestFingerprint(value) {
  /** @type {(item: unknown) => string} */
  const canonical = item => item === null || typeof item !== 'object' ? JSON.stringify(item)
    : Array.isArray(item) ? `[${item.map(canonical).join(',')}]`
      : `{${Object.keys(item).sort().map(key => `${JSON.stringify(key)}:${canonical(/** @type {Record<string, unknown>} */ (item)[key])}`).join(',')}}`;
  return canonical(value);
}
/** @typedef {{ profile: 'authored-content-v1', applicationId: string, id: string, epoch: string, bytes: number, mediaType: string }} EvidenceReference */
/** @typedef {{ workerFingerprint: string, requestId: string, candidateId: string, sha256: string, reference: EvidenceReference, context: unknown, prompt: string }} InferenceRequest */
/**
 * @param {unknown} input
 * @param {{ applicationId: string, workerFingerprint: string, maxEvidenceBytes: number }} expected
 * @returns {InferenceRequest}
 */
export function validRequest(input, { applicationId, workerFingerprint, maxEvidenceBytes }) {
  const value = /** @type {InferenceRequest} */ (input); // every field is checked below
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'candidateId,context,prompt,reference,requestId,sha256,workerFingerprint'
    || value.workerFingerprint !== workerFingerprint || !validId(value.requestId) || !validId(value.candidateId)
    || !digestPattern.test(value.sha256) || typeof value.prompt !== 'string' || !value.prompt.trim()
    || value.prompt.length > INFERENCE_LIMITS.promptCharacters) throw inferenceError('invalid');
  const ref = value.reference;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)
    || Object.keys(ref).sort().join(',') !== 'applicationId,bytes,epoch,id,mediaType,profile'
    || ref.profile !== 'authored-content-v1' || ref.applicationId !== applicationId
    || !digestPattern.test(ref.id) || typeof ref.epoch !== 'string' || !ref.epoch
    || !Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > maxEvidenceBytes
    || !MEDIA_TYPES.includes(ref.mediaType)) throw inferenceError('invalid');
  jsonCopy(value.context, INFERENCE_LIMITS.contextBytes);
  return value;
}
/**
 * @template T
 * @param {T | PromiseLike<T>} task
 * @param {AbortSignal} signal
 * @returns {Promise<T>}
 */
export function abortable(task, signal) {
  return new Promise((resolve, reject) => {
    const finish = /** @type {<V>(callback: (value: V) => void, value: V) => void} */ ((callback, value) => { signal.removeEventListener('abort', abort); callback(value); });
    const abort = () => finish(reject, signal.reason ?? inferenceError('cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(task).then(value => finish(resolve, value), error => finish(reject, error));
    if (signal.aborted) abort();
  });
}
