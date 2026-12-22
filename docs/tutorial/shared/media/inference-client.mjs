import { INFERENCE_TOPICS, INFERENCE_LIMITS, normalizeEvidenceType, digestPattern, validDeviceId, deviceFingerprint, validId, inferenceError, sha256, jsonCopy, abortable } from './inference-protocol.mjs';

// Content publication can exhaust its immediate CAS retries while a reattached
// browser is applying catch-up changes. Retry only preparation of the same
// reviewed bytes, never the signal or provider call after dispatch.
const CACHE_BACKOFF_MS = [80, 240, 720, 2160];
function cachePause(ms, signal) {
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => finish(reject, signal.reason);
    const timer = setTimeout(() => finish(resolve), ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

async function prepareInferenceContent(content, bytes, mediaType, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      // Analysis is permission to send bytes to the chosen worker. The put stores them on this
      // device and the page's log service; Save later promotes that same reference.
      return await abortable(content.put(bytes, { mediaType, signal }), signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error?.code !== 'CONTENT_CACHE_CONTENTION' && error?.message !== 'CONTENT_CACHE_CONTENTION') throw error;
      if (attempt === CACHE_BACKOFF_MS.length) {
        throw Object.assign(new Error('This device is still syncing photo storage. Nothing was sent for analysis. Try again in a moment.', { cause: error }), { code: 'CONTENT_CACHE_CONTENTION' });
      }
      await cachePause(CACHE_BACKOFF_MS[attempt], signal);
    }
  }
}

/**
 * Browser-side analysis adapter for createReviewedInput({ analyze }). No HTTP
 * backend, credential, command dispatch or automatic repeat of a provider
 * request. Only call analyze after the person chooses to share this evidence
 * with the named provider.
 */
export function createPeerInferenceClient({ session, workerDeviceId, prompt,
  maxEvidenceBytes = INFERENCE_LIMITS.evidenceBytes, timeoutMs = 45_000 }) {
  if (!validDeviceId(workerDeviceId) || !validDeviceId(session.identity.publicKey) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > INFERENCE_LIMITS.promptCharacters
    || !Number.isSafeInteger(maxEvidenceBytes) || maxEvidenceBytes < 1 || maxEvidenceBytes > INFERENCE_LIMITS.evidenceBytes
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw inferenceError('invalid');
  let active = null, closed = false, phase = 'idle';
  return {
    get phase() { return phase; },
    /**
     * @param {{ candidate?: any, signal?: AbortSignal }} [options]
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
      let reference = null, dispatched = false, iterator, workerFingerprint, recipientFingerprint;
      const cancelRemote = () => {
        if (!dispatched) return;
        void session.signals.send(INFERENCE_TOPICS.cancel, { workerFingerprint, requestId },
          { ttlMs: 5000, signal: AbortSignal.timeout(2000) }).catch(() => {});
      };
      lifetime.addEventListener('abort', cancelRemote, { once: true });
      try {
        phase = 'preparing';
        lifetime.throwIfAborted();
        // Pull the reply subscription before asynchronous content preparation.
        // The page Worker registers this stream before its later send request.
        iterator = session.signals.subscribe({ topics: [INFERENCE_TOPICS.reply], mode: 'all', signal: lifetime })[Symbol.asyncIterator]();
        const response = (async () => {
          for (;;) {
            const next = await iterator.next();
            if (next.done) throw lifetime.reason ?? inferenceError('unavailable');
            const item = next.value;
            if (item.authorId !== workerDeviceId || item.scope !== session.applicationId) continue;
            let reply;
            try { reply = jsonCopy(item.payload, INFERENCE_LIMITS.wireBytes); } catch { continue; }
            if (!reply || reply.recipientFingerprint !== recipientFingerprint
              || reply.requestId !== requestId || reply.candidateId !== captured.id || reply.sha256 !== captured.sha256
              || !reference || reply.contentId !== reference.id) continue;
            if (reply.kind === 'error') throw inferenceError(reply.code);
            if (reply.kind !== 'suggestion' || !reply.suggestion || typeof reply.suggestion !== 'object' || Array.isArray(reply.suggestion)) continue;
            return jsonCopy(reply.suggestion, INFERENCE_LIMITS.suggestionBytes);
          }
        })();
        // A subscription failure while staging must not become an unhandled
        // rejection; the same promise is still awaited for its actual outcome.
        response.catch(() => {});
        [workerFingerprint, recipientFingerprint] = await abortable(Promise.all([
          deviceFingerprint(workerDeviceId), deviceFingerprint(session.identity.publicKey),
        ]), lifetime);
        const bytes = new Uint8Array(await abortable(captured.blob.arrayBuffer(), lifetime));
        if (await abortable(sha256(bytes), lifetime) !== captured.sha256) throw inferenceError('source');
        // Content references accept a canonical type/subtype, not MIME
        // parameters. Keep the original Blob and bytes; do not transcode.
        phase = 'staging';
        reference = await prepareInferenceContent(session.content, bytes, mediaType, lifetime);
        lifetime.throwIfAborted();
        const request = jsonCopy({ workerFingerprint, requestId, candidateId: captured.id,
          sha256: captured.sha256, reference, context: captured.context, prompt }, INFERENCE_LIMITS.wireBytes);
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
