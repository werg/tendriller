import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { pinApplicationInterface } from './pinned-interface.mjs';
import { RETAINED_FEED_IMPORTS, retainedFeedInput } from './retained-feed.mjs';
import callProgram from './programs/call-source.mjs';

/** A bounded string schema, as the application schema language states it (`type` stays the literal). @param {number} minLength @param {number} maxLength @returns {{ type: 'string', minLength: number, maxLength: number }} */
const str = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });

export const callTopics = Object.freeze(['call']);
export const callEventTopics = Object.freeze(['call/utterance', 'call/note']);

export const callSignalTopics = Object.freeze({
  interim: 'call/transcript.interim',
  final: 'call/transcript.final',
  frameRequest: 'call/frame.request',
  frameReply: 'call/frame.reply',
  // "Send me your tracks again": a receiver whose tracks from that sender never started.
  mediaResend: 'call/media.resend',
});

export const callCommands = Object.freeze({
  callTranscriptAppend: defineCommand({
    description: 'Persist a speaker-attributed meeting transcript utterance (opt-in transcript saving).',
    input: {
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
    },
    topic: 'call', command: 'callTranscriptAppend',
  }),
  callNoteAdd: defineCommand({
    description: 'Add a shared meeting note, decision, or action item.',
    input: {
      type: 'object',
      properties: {
        callId: str(1, 64),
        kind: { type: 'string', enum: ['note', 'decision', 'action'] },
        text: str(1, 4000),
        refUtteranceId: str(1, 128),
      },
      required: ['callId', 'kind', 'text'],
      additionalProperties: false,
    },
    topic: 'call', command: 'callNoteAdd',
  }),
});

/** One transcript utterance; `seq` orders one author's within a millisecond. */
/** @typedef {{ utteranceId: string, startedAtMs: number, author?: string, seq?: number | null }} Utterance */

/** @param {Utterance} a @param {Utterance} b */
export function compareUtterances(a, b) {
  if (a.startedAtMs !== b.startedAtMs) return a.startedAtMs - b.startedAtMs;
  if (a.author !== b.author) return /** @type {string} */ (a.author) < /** @type {string} */ (b.author) ? -1 : 1;
  return (a.seq ?? 0) - (b.seq ?? 0);
}

/**
 * Merge durable utterances with ephemeral live utterances, deduplicating by utteranceId.
 * @template {Utterance} T
 * @param {readonly T[]} [durable]
 * @param {readonly T[]} [live]
 * @returns {(T & { persisted: boolean })[]}
 */
export function mergeUtterances(durable = [], live = []) {
  /** @type {Map<string, T & { persisted: boolean }>} */
  const byId = new Map();
  for (const item of durable) byId.set(item.utteranceId, { ...item, persisted: true });
  for (const item of live) {
    if (!byId.has(item.utteranceId)) byId.set(item.utteranceId, { ...item, persisted: false });
  }
  return [...byId.values()].sort(compareUtterances);
}

/**
 * Read one coherent materialized snapshot of persisted utterances and shared notes. Each carries its
 * author's key; label it with the page's member names (`helpers/member-names.mjs`).
 * @param {{ query: (topic: string, request: { query: string, arguments: unknown }) => unknown }} view
 * @param {{ callId?: string, sinceMs?: number, limit?: number } | null} [input]
 */
export function readCallState(view, input = null) {
  return view.query('call', { query: 'callState', arguments: input ?? {} });
}

export const callQueries = Object.freeze({
  callState: defineQuery({
    description: 'Read the persisted per-person transcript and meeting notes, each by author key (speakers are named by the page\'s members).',
    input: {
      type: 'object',
      properties: {
        callId: str(1, 64),
        sinceMs: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
      },
      additionalProperties: false,
    },
    topic: 'call', query: 'callState',
  }),
  callTranscript: defineQuery({
    description: 'Read ordered per-person transcript utterances for a call (usable by browsers, native agents, and hosted MCP).',
    input: {
      type: 'object',
      properties: {
        callId: str(1, 64),
        sinceMs: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 2000 },
      },
      additionalProperties: false,
    },
    topic: 'call', query: 'callTranscript',
  }),
});

export const CALL_REDUCER_SOURCE = pinApplicationInterface(callProgram, {
  topic: 'call', commands: callCommands, queries: {
    ...callQueries,
    feed: defineQuery({ topic: 'call', query: 'feed', description: 'Read an ordered page from the retained call feed.', input: retainedFeedInput }),
  },
});
export const callImports = Object.freeze({ ...RETAINED_FEED_IMPORTS, 'app/call': CALL_REDUCER_SOURCE });
export const callBindings = Object.freeze({ call: Object.freeze({ module: 'app/call' }) });
