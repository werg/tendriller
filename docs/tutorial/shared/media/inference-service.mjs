import { INFERENCE_TOPICS, INFERENCE_LIMITS, validDeviceId, deviceFingerprint, devicePrincipalId, validId, inferenceError, sha256, jsonCopy, validRequest, requestFingerprint } from './inference-protocol.mjs';

/** @typedef {import('./inference-protocol.mjs').InferenceRequest} InferenceRequest */
/** @typedef {{ bytes: Uint8Array, mediaType: string, prompt: string, context: unknown, source: { candidateId: string, sha256: string, contentId: string }, signal: AbortSignal }} InferenceInput */
/** The provider: one bounded computation that answers with a suggestion object. @typedef {(input: InferenceInput) => object | Promise<object>} Infer */
/** @typedef {{ recipientFingerprint: string, requestId: string, candidateId: string, sha256: string, contentId: string }} ReplyBase */
/** @typedef {ReplyBase & ({ kind: 'suggestion', suggestion: unknown } | { kind: 'error', code: string })} InferenceReply */

/**
 * Opt-in native computation only. The operator explicitly grants device IDs a
 * bounded process-lifetime spend budget. Credentials stay in infer's closure.
 * This is not recovery finality, a durable effect queue, or a ChatGPT bridge.
 * Replies and request metadata are visible to authorized application readers.
 * @param {{
 *   session: import('./inference-client.mjs').InferenceSession,
 *   allowedDevices: readonly string[],
 *   maxRequests?: number,
 *   maxConcurrent?: number,
 *   maxEvidenceBytes?: number,
 *   timeoutMs?: number,
 *   infer: Infer,
 *   signal?: AbortSignal,
 *   onStatus?: (status: { admitted: number, remaining: number, active: number, stopped: boolean }) => unknown,
 * }} options
 */
export function servePeerInference({ session, allowedDevices, maxRequests = 1, maxConcurrent = 1,
  maxEvidenceBytes = INFERENCE_LIMITS.evidenceBytes, timeoutMs = 30_000, infer, signal, onStatus = () => {} }) {
  if (!validDeviceId(session.identity.publicKey) || !Array.isArray(allowedDevices) || !allowedDevices.length || allowedDevices.length > 32 || allowedDevices.some(id => !validDeviceId(id))
    || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 100
    || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4
    || !Number.isSafeInteger(maxEvidenceBytes) || maxEvidenceBytes < 1 || maxEvidenceBytes > INFERENCE_LIMITS.evidenceBytes
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 || typeof infer !== 'function') throw inferenceError('invalid');
  /** @type {Map<string, string> | undefined} */ let allowedByAuthor;
  const resolveAllowed = async () => {
    if (allowedByAuthor) return allowedByAuthor;
    const map = new Map();
    for (const id of allowedDevices) {
      map.set(id, id);
      map.set(await devicePrincipalId(id), id);
    }
    return allowedByAuthor = map;
  };
  const stopped = new AbortController();
  /** @typedef {{ fingerprint: string, owner: AbortController, response: InferenceReply | null }} InferenceRecord */
  /** @type {Map<string, InferenceRecord>} */ const records = new Map();
  /** @type {Set<string>} */ const cancellations = new Set();
  /** @type {Set<Promise<unknown>>} */ const jobs = new Set();
  const lifetime = signal ? AbortSignal.any([stopped.signal, signal]) : stopped.signal;
  let admitted = 0, cancellationOverflow = false;
  /** @type {string | undefined} */ let workerFingerprint;
  /** @type {string | undefined} */ let workerPrincipalFingerprint;
  const status = () => ({ admitted, remaining: Math.max(0, maxRequests - admitted), active: jobs.size, stopped: lifetime.aborted });
  const notify = () => onStatus(status());
  const reply = async (/** @type {InferenceReply | null} */ value, replySignal = lifetime) => {
    if (replySignal.aborted) return;
    try { await session.signals.send(INFERENCE_TOPICS.reply, jsonCopy(value, INFERENCE_LIMITS.wireBytes), { ttlMs: 30_000, signal: replySignal }); }
    catch { /* An ephemeral reply can be lost. It is never a reason to rerun inference. */ }
  };
  const reject = (/** @type {ReplyBase} */ responseBase, /** @type {string} */ code) => reply({ ...responseBase, kind: 'error', code });
  const run = async (/** @type {InferenceRecord} */ record, /** @type {InferenceRequest} */ request, /** @type {ReplyBase} */ responseBase) => {
    const owner = record.owner, requestSignal = AbortSignal.any([lifetime, owner.signal]);
    const timer = setTimeout(() => owner.abort(inferenceError('deadline')), timeoutMs);
    try {
      requestSignal.throwIfAborted();
      // `get` resolves null when no source holds the content.
      const bytes = await session.content.get(request.reference, { signal: requestSignal });
      if (!(bytes instanceof Uint8Array) || bytes.length !== request.reference.bytes) throw inferenceError('source');
      if (await sha256(bytes) !== request.sha256) throw inferenceError('source');
      requestSignal.throwIfAborted();
      // No session, signer, credential or command function is passed to the
      // provider. Its only output is JSON for an authored review interface.
      const suggestion = await infer({ bytes, mediaType: request.reference.mediaType, prompt: request.prompt,
        context: jsonCopy(request.context, INFERENCE_LIMITS.contextBytes),
        source: { candidateId: request.candidateId, sha256: request.sha256, contentId: request.reference.id }, signal: requestSignal });
      requestSignal.throwIfAborted();
      if (!suggestion || typeof suggestion !== 'object' || Array.isArray(suggestion)) throw inferenceError('provider');
      record.response = { ...responseBase, kind: 'suggestion', suggestion: jsonCopy(suggestion, INFERENCE_LIMITS.suggestionBytes) };
    } catch (cause) {
      const error = /** @type {{ code?: string } | null | undefined} */ (cause);
      const code = requestSignal.aborted ? (requestSignal.reason?.code === 'deadline' ? 'deadline' : 'cancelled')
        : error?.code && ['source', 'invalid'].includes(error.code) ? error.code : 'provider';
      record.response = { ...responseBase, kind: 'error', code };
    } finally { clearTimeout(timer); }
    await reply(record.response, record.response?.kind === 'suggestion' ? requestSignal : lifetime);
  };
  const done = (async () => {
    notify();
    try {
      for await (const envelope of session.signals.subscribe({ topics: [INFERENCE_TOPICS.request, INFERENCE_TOPICS.cancel], mode: 'all', signal: lifetime })) {
        lifetime.throwIfAborted();
        const allowed = await resolveAllowed();
        lifetime.throwIfAborted();
        const callerDevice = allowed.get(envelope.authorId);
        // Identity comes from the authenticated envelope, never a payload role.
        if (envelope.scope !== session.applicationId || !callerDevice) continue;
        const input = /** @type {{ workerFingerprint?: unknown, requestId?: unknown } | null | undefined} */ (envelope.payload);
        workerFingerprint ??= await deviceFingerprint(session.identity.publicKey);
        workerPrincipalFingerprint ??= await deviceFingerprint(await devicePrincipalId(session.identity.publicKey));
        lifetime.throwIfAborted();
        const matchedWorkerFingerprint = input?.workerFingerprint === workerFingerprint ? workerFingerprint
          : input?.workerFingerprint === workerPrincipalFingerprint ? workerPrincipalFingerprint : null;
        if (!input || !matchedWorkerFingerprint || !validId(input.requestId)) continue;
        const key = `${callerDevice}/${input.requestId}`;
        if (envelope.topic === INFERENCE_TOPICS.cancel) {
          if (Object.keys(input).sort().join(',') !== 'requestId,workerFingerprint') continue;
          if (!cancellations.has(key) && cancellations.size >= maxRequests * 4) cancellationOverflow = true;
          else cancellations.add(key);
          records.get(key)?.owner.abort(inferenceError('cancelled'));
          continue;
        }
        let request;
        try {
          // A content reference names the store it lives in: on a page log, the log
          request = validRequest(jsonCopy(input, INFERENCE_LIMITS.wireBytes), { applicationId: session.logId ?? session.applicationId,
            workerFingerprint: matchedWorkerFingerprint, maxEvidenceBytes });
        } catch { continue; }
        const responseBase = { recipientFingerprint: await deviceFingerprint(callerDevice), requestId: request.requestId,
          candidateId: request.candidateId, sha256: request.sha256, contentId: request.reference.id };
        lifetime.throwIfAborted();
        const fingerprint = requestFingerprint(request), previous = records.get(key);
        if (previous) {
          if (previous.fingerprint !== fingerprint) await reject(responseBase, 'conflict');
          else if (cancellations.has(key)) await reject(responseBase, 'cancelled');
          else if (previous.response) await reply(previous.response);
          continue;
        }
        if (cancellations.has(key) || cancellationOverflow) { await reject(responseBase, 'cancelled'); continue; }
        if (admitted >= maxRequests) { await reject(responseBase, 'budget'); continue; }
        if (jobs.size >= maxConcurrent) { await reject(responseBase, 'busy'); continue; }
        const record = /** @type {InferenceRecord} */ ({ fingerprint, owner: new AbortController(), response: null }); records.set(key, record); admitted++;
        // Keep the physical slot until infer settles, even if it ignores abort.
        // A cancelled waiter must not allow unbounded provider requests.
        const task = run(record, request, responseBase).finally(() => { jobs.delete(task); notify(); });
        jobs.add(task); notify();
      }
    } catch (error) { if (!lifetime.aborted) throw error; }
    finally {
      stopped.abort(inferenceError('closed'));
      for (const record of records.values()) record.owner.abort(inferenceError('closed'));
      await Promise.allSettled(jobs); notify();
    }
  })();
  return { done, snapshot: status, async close() { stopped.abort(inferenceError('closed')); await done; } };
}
