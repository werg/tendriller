// Optional application convention, not a Tendriller or Chronolog protocol.
import type { PageSession } from '@tendriller/core/page-session';

export const TOPICS = Object.freeze({
  sample: 'sensing-reference/location',
  reply: 'sensing-reference/reply',
  request: 'sensing-reference/request',
  stop: 'sensing-reference/stop',
});

export const MAX_AGE_MS = 5000;
export const MAX_FUTURE_MS = 1000;
export const MAX_ACCURACY_M = 100;

export type ObservationSource = 'simulated' | 'location';

export interface Fix {
  source: ObservationSource;
  sampledAtMs: number;
  latitude: number;
  longitude: number;
  accuracyM: number;
}

export interface Sample {
  recipient: string;
  streamId: string;
  sequence: number;
  requestId: string | null;
  fix: Fix;
}

export interface Stop {
  recipient: string;
  streamId: string;
}

export interface Reply {
  recipient: string;
  streamId: string;
  sequence: number;
  requestId: string | null;
  sampledAtMs: number;
  status: 'accepted' | 'stale';
}

export interface ObservationRequest {
  recipient: string;
  requestId: string;
  source: ObservationSource;
  expiresAtMs: number;
}

export interface RetentionInput {
  text: string;
  streamId: string;
  sequence: number;
  requestId: string | null;
  fix: Fix;
}

/** The page session, as far as observing uses it. */
export type ObservationSession = Pick<PageSession, 'applicationId' | 'identity' | 'signal' | 'status' | 'onStatus' | 'signals'>;

export const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value);

export const deviceId = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/u.test(value);

/**
 * An object with the expected keys, each field read as the type the caller's next checks require.
 * No inline casts below: esbuild keeps them in the pinned reducer program's bytes.
 */
interface Candidate {
  source: string;
  sampledAtMs: number;
  latitude: number;
  longitude: number;
  accuracyM: number;
  text: string;
  streamId: string;
  sequence: number;
  requestId: string | null;
  status: string;
  expiresAtMs: number;
  recipient: string;
  fix: unknown;
}

const exactKeys = (value: unknown, expected: readonly string[]): value is Candidate => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === [...expected].sort().join(',');

export function validFix(value: unknown): value is Fix {
  return exactKeys(value, ['source', 'sampledAtMs', 'latitude', 'longitude', 'accuracyM'])
    && ['simulated', 'location'].includes(value.source)
    && Number.isSafeInteger(value.sampledAtMs) && value.sampledAtMs > 0
    && Number.isFinite(value.latitude) && Math.abs(value.latitude) <= 90
    && Number.isFinite(value.longitude) && Math.abs(value.longitude) <= 180
    && Number.isFinite(value.accuracyM) && value.accuracyM >= 0 && value.accuracyM <= MAX_ACCURACY_M;
}

export function validSample(value: unknown): value is Sample {
  return exactKeys(value, ['recipient', 'streamId', 'sequence', 'requestId', 'fix'])
    && deviceId(value.recipient)
    && id(value.streamId)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && (value.requestId === null || id(value.requestId))
    && validFix(value.fix);
}

export function validStop(value: unknown): value is Stop {
  return exactKeys(value, ['recipient', 'streamId'])
    && deviceId(value.recipient)
    && id(value.streamId);
}

export function validReply(value: unknown): value is Reply {
  return exactKeys(value, ['recipient', 'streamId', 'sequence', 'requestId', 'sampledAtMs', 'status'])
    && deviceId(value.recipient)
    && id(value.streamId)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && (value.requestId === null || id(value.requestId))
    && Number.isSafeInteger(value.sampledAtMs) && value.sampledAtMs > 0
    && ['accepted', 'stale'].includes(value.status);
}

export function fresh(fix: unknown, now = Date.now(), maxAgeMs = MAX_AGE_MS): boolean {
  return validFix(fix) && now - fix.sampledAtMs <= maxAgeMs && fix.sampledAtMs - now <= MAX_FUTURE_MS;
}

export function validRequest(value: unknown, now = Date.now()): value is ObservationRequest {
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
 */
export function connected(session: Pick<ObservationSession, 'status'>): boolean {
  return session.status?.online === true || (session.status?.connectedPeers ?? 0) > 0;
}

export function observeConnection(
  session: Pick<ObservationSession, 'onStatus'>,
  callback: Parameters<ObservationSession['onStatus']>[0],
) {
  return session.onStatus(callback);
}

export function validRetentionInput(value: unknown): value is RetentionInput {
  return exactKeys(value, ['text', 'streamId', 'sequence', 'requestId', 'fix'])
    && typeof value.text === 'string' && value.text.trim().length > 0 && value.text.length <= 2000
    && id(value.streamId)
    && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && (value.requestId === null || id(value.requestId))
    && validFix(value.fix);
}

export function retentionInput(sample: unknown, text: unknown): RetentionInput {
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
export function streamIdentity(envelope: { readonly authorId?: unknown; readonly payload?: unknown } | null | undefined): string | null {
  const payload = typeof envelope?.payload === 'object' && envelope.payload !== null ? (envelope.payload as { streamId?: unknown }) : undefined;
  const streamId = payload?.streamId;
  if (!deviceId(envelope?.authorId) || !id(streamId)) return null;
  return JSON.stringify([envelope.authorId, streamId]);
}
