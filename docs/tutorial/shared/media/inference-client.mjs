import { INFERENCE_TOPICS, INFERENCE_LIMITS, normalizeEvidenceType, digestPattern, validDeviceId, deviceFingerprint, devicePrincipalId, validId, inferenceError, sha256, jsonCopy, abortable } from './inference-protocol.mjs';

// Content publication can exhaust its immediate CAS retries while a reattached
// browser is applying catch-up changes. Retry only preparation of the same
// reviewed bytes, never the signal or provider call after dispatch.
const CACHE_BACKOFF_MS = [80, 240, 720, 2160];
function cachePause(/** @type {number} */ ms, /** @type {AbortSignal} */ signal) {
  return new Promise(/** @param {(value?: undefined) => void} resolve */ (resolve, reject) => {
    const finish = /** @type {<V>(callback: (value: V) => void, value: V) => void} */ ((callback, value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      callback(value);
    });
    const onAbort = () => finish(reject, signal.reason);
    const timer = setTimeout(() => finish(resolve, undefined), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/**
 * @param {InferenceSession['content']} content
 * @param {Uint8Array} bytes
 * @param {string} mediaType
 * @param {AbortSignal} signal
 */
async function prepareInferenceContent(content, bytes, mediaType, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      // Analysis is permission to send bytes to the chosen worker. The put stores them on this
      // device and the page's log service; Save later promotes that same reference.
      return await abortable(content.put(bytes, { mediaType, signal }), signal);
    } catch (cause) {
      const error = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (cause);
      signal.throwIfAborted();
      if (error?.code !== 'CONTENT_CACHE_CONTENTION' && error?.message !== 'CONTENT_CACHE_CONTENTION') throw cause;
      if (attempt === CACHE_BACKOFF_MS.length) {
        throw Object.assign(new Error('This device is still syncing photo storage. Nothing was sent for analysis. Try again in a moment.', { cause }), { code: 'CONTENT_CACHE_CONTENTION' });
      }
      await cachePause(CACHE_BACKOFF_MS[attempt], signal);
    }
  }
}

/** @typedef {import('./inference-protocol.mjs').EvidenceReference} EvidenceReference */
/**
 * The page session, as far as analysis uses it.
 * @typedef {object} InferenceSession
 * @property {{ readonly publicKey: string }} identity
 * @property {string} applicationId
 * @property {string} [logId]
 * @property {{
 *   put(bytes: Uint8Array, options: { mediaType: string, signal: AbortSignal }): Promise<unknown>,
 *   get(reference: EvidenceReference, options: { signal: AbortSignal }): Promise<Uint8Array | null>,
 * }} content
 * @property {{
 *   send(topic: string, payload: import('@tendriller/core/signals').SignalPayload, options?: import('@tendriller/core/signals').SignalSendOptions): Promise<unknown>,
 *   subscribe(options?: import('@tendriller/core/signals').SignalSubscribeOptions): AsyncIterable<{ readonly topic: string, readonly scope: string, readonly authorId: string, readonly payload: unknown }>,
 * }} signals
 */
/** What a person chose to share: the evidence bytes, their digest and the task context. @typedef {{ id: string, sha256: string, blob: Blob, context: unknown }} InferenceCandidate */

/**
 * Browser-side analysis adapter for createReviewedInput({ analyze }). No HTTP
 * backend, credential, command dispatch or automatic repeat of a provider
 * request. Only call analyze after the person chooses to share this evidence
 * with the named provider.
 * @param {{ session: InferenceSession, workerDeviceId: string, prompt: string, maxEvidenceBytes?: number, timeoutMs?: number }} options
 */
export function createPeerInferenceClient({ session, workerDeviceId, prompt,
  maxEvidenceBytes = INFERENCE_LIMITS.evidenceBytes, timeoutMs = 45_000 }) {
  if (!validDeviceId(workerDeviceId) || !validDeviceId(session.identity.publicKey) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > INFERENCE_LIMITS.promptCharacters
    || !Number.isSafeInteger(maxEvidenceBytes) || maxEvidenceBytes < 1 || maxEvidenceBytes > INFERENCE_LIMITS.evidenceBytes
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw inferenceError('invalid');
  /** @type {AbortController | null} */ let active = null;
  let closed = false, phase = /** @type {'idle' | 'preparing' | 'staging' | 'sending' | 'awaiting-reply' | 'complete'} */ ('idle');
  return {
    get phase() { return phase; },
    /**
     * @param {{ candidate?: InferenceCandidate, signal?: AbortSignal }} [options]
     */
    async analyze({ candidate, signal } = {}) {
      if (closed) throw inferenceError('closed');
      if (active) throw inferenceError('busy');
      const mediaType = candidate?.blob instanceof Blob ? normalizeEvidenceType(candidate.blob.type) : null;
      if (!candidate || !validId(candidate.id) || !digestPattern.test(candidate.sha256)
        || !mediaType || candidate.blob.size < 1 || candidate.blob.size > maxEvidenceBytes) throw inferenceError('invalid');
      const captured = { id: candidate.id, sha256: candidate.sha256, blob: candidate.blob,
        context: jsonCopy(candidate.context, INFERENCE_LIMITS.contextBytes) };
      const owner = new AbortController(); active = owner;
      const lifetime = signal ? AbortSignal.any([owner.signal, signal]) : owner.signal;
      const deadline = setTimeout(() => owner.abort(inferenceError('deadline')), timeoutMs);
      const requestId = crypto.randomUUID();
      /** @type {unknown} */ let reference = null;
      let dispatched = false;
      /** @type {AsyncIterator<{ readonly scope: string, readonly authorId: string, readonly payload: unknown }> | undefined} */ let iterator;
      /** @type {string | undefined} */ let workerFingerprint;
      /** @type {string | undefined} */ let workerPrincipalId;
      /** @type {string | undefined} */ let recipientFingerprint;
      /** @type {string | undefined} */ let recipientPrincipalFingerprint;
      const cancelRemote = () => {
        if (!dispatched) return;
        void session.signals.send(INFERENCE_TOPICS.cancel, { workerFingerprint: /** @type {string} */ (workerFingerprint), requestId }, // set before dispatch
          { ttlMs: 5000, signal: AbortSignal.timeout(2000) }).catch(() => {});
      };
      lifetime.addEventListener('abort', cancelRemote, { once: true });
      try {
        phase = 'preparing';
        lifetime.throwIfAborted();
        // Pull the reply subscription before asynchronous content preparation.
        // The page Worker registers this stream before its later send request.
        iterator = session.signals.subscribe({ topics: [INFERENCE_TOPICS.reply], mode: 'all', signal: lifetime })[Symbol.asyncIterator]();
        const replies = iterator;
        const response = (async () => {
          for (;;) {
            const next = await replies.next();
            if (next.done) throw lifetime.reason ?? inferenceError('unavailable');
            const item = next.value;
            if ((item.authorId !== workerDeviceId && item.authorId !== workerPrincipalId) || item.scope !== session.applicationId) continue;
            /** @type {{ recipientFingerprint?: unknown, requestId?: unknown, candidateId?: unknown, sha256?: unknown, contentId?: unknown, kind?: unknown, code?: string, suggestion?: unknown } | null} */ let reply;
            try { reply = jsonCopy(item.payload, INFERENCE_LIMITS.wireBytes); } catch { continue; }
            if (!reply || (reply.recipientFingerprint !== recipientFingerprint && reply.recipientFingerprint !== recipientPrincipalFingerprint)
              || reply.requestId !== requestId || reply.candidateId !== captured.id || reply.sha256 !== captured.sha256
              || !reference || reply.contentId !== /** @type {EvidenceReference} */ (reference).id) continue;
            if (reply.kind === 'error') throw inferenceError(/** @type {string} */ (reply.code)); // an unknown code has the generic message
            if (reply.kind !== 'suggestion' || !reply.suggestion || typeof reply.suggestion !== 'object' || Array.isArray(reply.suggestion)) continue;
            return /** @type {Record<string, unknown>} */ (jsonCopy(reply.suggestion, INFERENCE_LIMITS.suggestionBytes));
          }
        })();
        // A subscription failure while staging must not become an unhandled
        // rejection; the same promise is still awaited for its actual outcome.
        response.catch(() => {});
        [workerFingerprint, workerPrincipalId, recipientFingerprint, recipientPrincipalFingerprint] = await abortable(Promise.all([
          deviceFingerprint(workerDeviceId), devicePrincipalId(workerDeviceId), deviceFingerprint(session.identity.publicKey),
          devicePrincipalId(session.identity.publicKey).then(id => deviceFingerprint(id)),
        ]), lifetime);
        const bytes = new Uint8Array(await abortable(captured.blob.arrayBuffer(), lifetime));
        if (await abortable(sha256(bytes), lifetime) !== captured.sha256) throw inferenceError('source');
        // Content references accept a canonical type/subtype, not MIME
        // parameters. Keep the original Blob and bytes; do not transcode.
        phase = 'staging';
        reference = await prepareInferenceContent(session.content, bytes, mediaType, lifetime);
        lifetime.throwIfAborted();
        const request = /** @type {import('@tendriller/core/signals').SignalPayload} */ (jsonCopy({ workerFingerprint, requestId, candidateId: captured.id,
          sha256: captured.sha256, reference, context: captured.context, prompt }, INFERENCE_LIMITS.wireBytes));
        phase = 'sending';
        dispatched = true;
        await abortable(session.signals.send(INFERENCE_TOPICS.request, request, { ttlMs: 30_000, signal: lifetime }), lifetime);
        phase = 'awaiting-reply';
        const suggestion = await abortable(response, lifetime);
        lifetime.throwIfAborted();
        phase = 'complete';
        return { suggestion, source: { candidateId: captured.id, sha256: captured.sha256, reference: structuredClone(reference) } };
      } finally {
        clearTimeout(deadline); lifetime.removeEventListener('abort', cancelRemote);
        owner.abort(inferenceError('cancelled'));
        await iterator?.return?.().catch(() => {});
        if (active === owner) active = null;
      }
    },
    close() { closed = true; active?.abort(inferenceError('closed')); },
  };
}
