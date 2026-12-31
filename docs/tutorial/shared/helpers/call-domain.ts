import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { pinApplicationInterface } from './pinned-interface.ts';
import { RETAINED_FEED_IMPORTS, retainedFeedInput } from './retained-feed.ts';
import type { RetainedEvent } from './retained-feed.ts';
import callProgram from './programs/call-source.ts';

/** A bounded string schema, as the application schema language states it (`type` stays the literal). */
const str = (minLength: number, maxLength: number): { readonly type: 'string'; readonly minLength: number; readonly maxLength: number } =>
  ({ type: 'string', minLength, maxLength });

export const callTopics = Object.freeze(['call']);
export const callEventTopics = Object.freeze(['call/utterance', 'call/note']);

export const callSignalTopics = Object.freeze({
  interim: 'call/transcript.interim',
  final: 'call/transcript.final',
  frameRequest: 'call/frame.request',
  frameReply: 'call/frame.reply',
  // "Send me your tracks again": a receiver whose tracks from that sender never started.
  mediaResend: 'call/media.resend',
  // Post-quantum ML-KEM-768 sealed SFU E2EE media epoch keys (media/sfu-e2ee.ts).
  sfuE2eeKey: 'call/sfu.e2ee.key',
  // Request a sender to re-seal its current SFU E2EE epoch key after a late join or missed signal.
  sfuE2eeWant: 'call/sfu.e2ee.want',
});

const callTranscriptAppendInput = {
  type: 'object',
  properties: {
    callId: str(1, 64),
    utteranceId: str(1, 128),
    seq: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    text: str(1, 4000),
    startedAtMs: { type: 'integer', minimum: 0 },
    endedAtMs: { type: 'integer', minimum: 0 },
    language: str(2, 16),
  },
  required: ['callId', 'utteranceId', 'seq', 'text', 'startedAtMs', 'endedAtMs'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const callNoteAddInput = {
  type: 'object',
  properties: {
    callId: str(1, 64),
    kind: { type: 'string', enum: ['note', 'decision', 'action'] },
    text: str(1, 4000),
    refUtteranceId: str(1, 128),
  },
  required: ['callId', 'kind', 'text'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

export const callCommands = Object.freeze({
  callTranscriptAppend: defineCommand({
    description: 'Persist a speaker-attributed meeting transcript utterance (opt-in transcript saving).',
    input: callTranscriptAppendInput,
    topic: 'call', command: 'callTranscriptAppend',
  }),
  callNoteAdd: defineCommand({
    description: 'Add a shared meeting note, decision, or action item.',
    input: callNoteAddInput,
    topic: 'call', command: 'callNoteAdd',
  }),
});

/** One transcript utterance; `seq` orders one author's within a millisecond. */
export interface Utterance {
  utteranceId: string;
  startedAtMs: number;
  author?: string;
  seq?: number | null;
}

export interface PersistedUtterance {
  utteranceId: string;
  callId: string;
  author: string;
  seq: number;
  text: string;
  startedAtMs: number;
  endedAtMs: number;
  language?: string;
  operationId: string;
  persisted: true;
}

export interface CallNote {
  id: string;
  callId: string;
  author: string;
  kind: 'note' | 'decision' | 'action';
  text: string;
  refUtteranceId?: string;
  atMs: number;
}

export interface CallState {
  utterances: PersistedUtterance[];
  notes: CallNote[];
}

export interface CallFeedPage {
  events: RetainedEvent[];
  cursor: string;
  hasMore: boolean;
}

export function compareUtterances(a: Utterance, b: Utterance): number {
  if (a.startedAtMs !== b.startedAtMs) return a.startedAtMs - b.startedAtMs;
  if (a.author !== b.author) return (a.author as string) < (b.author as string) ? -1 : 1;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

/**
 * Merge durable utterances with ephemeral live utterances, deduplicating by utteranceId.
 */
export function mergeUtterances<T extends Utterance>(
  durable: readonly T[] = [],
  live: readonly T[] = [],
): (T & { persisted: boolean })[] {
  const byId = new Map<string, T & { persisted: boolean }>();
  for (const item of durable) byId.set(item.utteranceId, { ...item, persisted: true });
  for (const item of live) {
    if (!byId.has(item.utteranceId)) byId.set(item.utteranceId, { ...item, persisted: false });
  }
  return [...byId.values()].sort(compareUtterances);
}

/**
 * Read one coherent materialized snapshot of persisted utterances and shared notes. Each carries its
 * author's key; label it with the page's member names (`helpers/member-names.mjs`).
 */
export function readCallState(
  view: { query: (topic: string, request: { query: string; arguments: unknown }) => unknown },
  input: { callId?: string; sinceMs?: number; limit?: number } | null = null,
): unknown {
  return view.query('call', { query: 'callState', arguments: input ?? {} });
}

const callQueryInput = {
  type: 'object',
  properties: {
    callId: str(1, 64),
    sinceMs: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 2000 },
  },
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

export const callQueries = Object.freeze({
  callState: defineQuery<typeof callQueryInput, CallState>({
    description: 'Read the persisted per-person transcript and meeting notes, each by author key (speakers are named by the page\'s members).',
    input: callQueryInput,
    topic: 'call', query: 'callState',
  }),
  callTranscript: defineQuery<typeof callQueryInput, PersistedUtterance[]>({
    description: 'Read ordered per-person transcript utterances for a call (usable by browsers, native agents, and hosted MCP).',
    input: callQueryInput,
    topic: 'call', query: 'callTranscript',
  }),
});

export const CALL_REDUCER_SOURCE = pinApplicationInterface(callProgram, {
  topic: 'call', commands: callCommands, queries: {
    ...callQueries,
    feed: defineQuery<typeof retainedFeedInput, CallFeedPage>({ topic: 'call', query: 'feed', description: 'Read an ordered page from the retained call feed.', input: retainedFeedInput }),
  },
});
export const callImports = Object.freeze({ ...RETAINED_FEED_IMPORTS, 'app/call': CALL_REDUCER_SOURCE });
export const callBindings = Object.freeze({ call: Object.freeze({ module: 'app/call' }) });
