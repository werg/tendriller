import type { SignalPayload } from '@tendriller/core/signals';
import {
  INFERENCE_TOPICS, INFERENCE_LIMITS, validDeviceId, deviceFingerprint, devicePrincipalId,
  validId, inferenceError, sha256, jsonCopy, validRequest, requestFingerprint,
  type InferenceRequest,
} from './inference-protocol.ts';
import type { InferenceSession } from './inference-client.ts';

export type { InferenceRequest };

export interface InferenceInput {
  bytes: Uint8Array;
  mediaType: string;
  prompt: string;
  context: unknown;
  source: { candidateId: string; sha256: string; contentId: string };
  signal: AbortSignal;
}

/** The provider: one bounded computation that answers with a suggestion object. */
export type Infer = (input: InferenceInput) => object | Promise<object>;

export interface ReplyBase {
  recipientFingerprint: string;
  requestId: string;
  candidateId: string;
  sha256: string;
  contentId: string;
}

export type InferenceReply = ReplyBase & (
  | { kind: 'suggestion'; suggestion: unknown }
  | { kind: 'error'; code: string }
);

export interface InferenceStatus {
  admitted: number;
  remaining: number;
  active: number;
  stopped: boolean;
}

export interface ServePeerInferenceOptions {
  session: InferenceSession;
  allowedDevices: readonly string[];
  maxRequests?: number;
  maxConcurrent?: number;
  maxEvidenceBytes?: number;
  timeoutMs?: number;
  infer: Infer;
  signal?: AbortSignal;
  onStatus?: (status: InferenceStatus) => unknown;
}

interface InferenceRecord {
  fingerprint: string;
  owner: AbortController;
  response: InferenceReply | null;
}

/**
 * Opt-in native computation only. The operator explicitly grants device IDs a
 * bounded process-lifetime spend budget. Credentials stay in infer's closure.
 * This is not recovery finality, a durable effect queue, or a ChatGPT bridge.
 * Replies and request metadata are visible to authorized application readers.
 */
export function servePeerInference({
  session, allowedDevices, maxRequests = 1, maxConcurrent = 1,
  maxEvidenceBytes = INFERENCE_LIMITS.evidenceBytes, timeoutMs = 30_000, infer, signal, onStatus = () => {},
}: ServePeerInferenceOptions) {
  if (!validDeviceId(session.identity.publicKey) || !Array.isArray(allowedDevices) || !allowedDevices.length || allowedDevices.length > 32 || allowedDevices.some(id => !validDeviceId(id))
    || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 100
    || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 4
    || !Number.isSafeInteger(maxEvidenceBytes) || maxEvidenceBytes < 1 || maxEvidenceBytes > INFERENCE_LIMITS.evidenceBytes
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 || typeof infer !== 'function') throw inferenceError('invalid');
  let allowedByAuthor: Map<string, string> | undefined;
  const resolveAllowed = async () => {
    if (allowedByAuthor) return allowedByAuthor;
    const map = new Map<string, string>();
    for (const id of allowedDevices) {
      map.set(id, id);
      map.set(await devicePrincipalId(id), id);
    }
    return allowedByAuthor = map;
  };
  const stopped = new AbortController();
  const records = new Map<string, InferenceRecord>();
  const cancellations = new Set<string>();
  const jobs = new Set<Promise<unknown>>();
  const lifetime = signal ? AbortSignal.any([stopped.signal, signal]) : stopped.signal;
  let admitted = 0, cancellationOverflow = false;
  let workerFingerprint: string | undefined;
  let workerPrincipalFingerprint: string | undefined;
  const status = (): InferenceStatus => ({ admitted, remaining: Math.max(0, maxRequests - admitted), active: jobs.size, stopped: lifetime.aborted });
  const notify = () => onStatus(status());
  const reply = async (value: InferenceReply | null, replySignal = lifetime) => {
    if (replySignal.aborted) return;
    try { await session.signals.send(INFERENCE_TOPICS.reply, jsonCopy<SignalPayload>(value, INFERENCE_LIMITS.wireBytes), { ttlMs: 30_000, signal: replySignal }); }
    catch { /* An ephemeral reply can be lost. It is never a reason to rerun inference. */ }
  };
  const reject = (responseBase: ReplyBase, code: string) => reply({ ...responseBase, kind: 'error', code });
  const run = async (record: InferenceRecord, request: InferenceRequest, responseBase: ReplyBase) => {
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
      const suggestion = await infer({
        bytes, mediaType: request.reference.mediaType, prompt: request.prompt,
        context: jsonCopy(request.context, INFERENCE_LIMITS.contextBytes),
        source: { candidateId: request.candidateId, sha256: request.sha256, contentId: request.reference.id }, signal: requestSignal,
      });
      requestSignal.throwIfAborted();
      if (!suggestion || typeof suggestion !== 'object' || Array.isArray(suggestion)) throw inferenceError('provider');
      record.response = { ...responseBase, kind: 'suggestion', suggestion: jsonCopy(suggestion, INFERENCE_LIMITS.suggestionBytes) };
    } catch (cause) {
      const error = typeof cause === 'object' && cause !== null ? (cause as { code?: string }) : undefined;
      const abortCode = typeof requestSignal.reason === 'object' && requestSignal.reason !== null && 'code' in requestSignal.reason
        ? (requestSignal.reason as { code?: unknown }).code : undefined;
      const code = requestSignal.aborted ? (abortCode === 'deadline' ? 'deadline' : 'cancelled')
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
        const input = typeof envelope.payload === 'object' && envelope.payload !== null
          ? (envelope.payload as { workerFingerprint?: unknown; requestId?: unknown }) : undefined;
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
        let request: InferenceRequest;
        try {
          // A content reference names the store it lives in: on a page log, the log
          request = validRequest(jsonCopy(input, INFERENCE_LIMITS.wireBytes), {
            applicationId: session.logId ?? session.applicationId,
            workerFingerprint: matchedWorkerFingerprint, maxEvidenceBytes,
          });
        } catch { continue; }
        const responseBase: ReplyBase = {
          recipientFingerprint: await deviceFingerprint(callerDevice), requestId: request.requestId,
          candidateId: request.candidateId, sha256: request.sha256, contentId: request.reference.id,
        };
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
        const record: InferenceRecord = { fingerprint, owner: new AbortController(), response: null };
        records.set(key, record); admitted++;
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
