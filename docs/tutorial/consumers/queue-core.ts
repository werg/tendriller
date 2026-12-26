// Shared message extraction, 64-hex PrincipalId validation, answered-reply tracking, and
// shared bridge contract types for conversation bridge consumers (`codex-queue.ts` and
// `antigravity-bridge.ts`).

import { sameAuthor } from '../shared/helpers/agent-requests.ts';
import type { AgentPresenceSession, MessageRef } from '../shared/helpers/agent-requests.ts';
import type { ConsumerExtensions, ConsumerSession, RetainedEvent } from '../shared/helpers/agent-consumer.ts';

export interface MessageEventPayload {
  channel?: unknown;
  to?: unknown;
  hopCount?: unknown;
  expectReply?: unknown;
}

export interface ExtractedQueueMessage {
  author: string;
  operationId: string;
  channel: 'chat' | 'agents';
  to: string[];
  hopCount: number;
  expectReply: boolean;
}

export interface AnsweredFeedItem {
  readonly author?: string;
  readonly inReplyTo?: MessageRef | null;
}

export interface AnsweredFeedLike {
  readonly messages: readonly AnsweredFeedItem[];
  readonly activity: readonly AnsweredFeedItem[];
}

export interface PageRef {
  id: string;
  slug: string;
}

export type BaseBridgeSession = ConsumerSession & AgentPresenceSession & {
  readonly identity: { readonly publicKey: string };
  extensions?: ConsumerExtensions | null;
  describe?: () => unknown;
  query(name: string, input: null): unknown;
};

export interface Attached<S = BaseBridgeSession> {
  session: S;
  detach(): unknown;
}

export type Roster = (context: { signal?: AbortSignal }) => unknown;

export interface BridgePage<S = BaseBridgeSession> extends PageRef {
  attach(context: { signal?: AbortSignal }): Promise<Attached<S>>;
  roster: Roster;
}

export interface Checkpoint {
  read(): unknown;
  save(value: unknown): unknown;
}

export type OnState = (event: Record<string, unknown>) => unknown;
export type AdmissionGate = (operation: () => Promise<void>) => unknown;

export interface BroadcastSource {
  read(context: { signal: AbortSignal }): unknown;
  subscribe?(listener: () => void): unknown;
}

export interface MessageReference {
  pageId: string;
  page: string;
  messageAuthor: string;
  messageOperationId: string;
  channel: string;
}

export interface RequestSupport {
  page: string;
  pageId: string;
  supported: boolean;
  missing: string[];
  docs?: string;
  next?: string;
}

export interface ThrownErrorLike {
  code?: unknown;
  message?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  rpcCode?: unknown;
  rpcData?: unknown;
  rpcMessage?: unknown;
}

/** Accepts a Chronolog 0.4+ 64-hex PrincipalId or a legacy 3,904-hex ML-DSA-65 public key. */
export const DEVICE_ID_RE = /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/u;

/** Extract the payload of an `agent/message` retained event. */
export const payloadOf = (event: { readonly payload?: unknown }): MessageEventPayload | null | undefined =>
  event.payload as MessageEventPayload | null | undefined;

/** Channel of an `agent/message` event (`chat` or `agents`). */
export const channelOf = (event: { readonly payload?: unknown }): 'chat' | 'agents' =>
  payloadOf(event)?.channel === 'agents' ? 'agents' : 'chat';

/** Convert a retained `agent/message` event into the shape `shouldAgentRespond` expects. */
export const messageOf = (event: Pick<RetainedEvent, 'author' | 'operationId' | 'payload'>): ExtractedQueueMessage => {
  const payload = payloadOf(event);
  return {
    author: event.author,
    operationId: event.operationId,
    channel: channelOf(event),
    to: Array.isArray(payload?.to) ? (payload.to as string[]) : [],
    hopCount: Number.isSafeInteger(payload?.hopCount) ? (payload?.hopCount as number) : 0,
    expectReply: payload?.expectReply !== false,
  };
};

/**
 * Set of `JSON.stringify([inReplyTo.author, inReplyTo.operationId])` keys already answered by
 * this agent (matching both 64-hex PrincipalIds and 3,904-hex signing keys via `sameAuthor`).
 */
export const answeredBy = (feed: AnsweredFeedLike, self: string): Set<string> => new Set(
  [...(feed.messages ?? []), ...(feed.activity ?? [])].flatMap(item =>
    sameAuthor(item.author, self) && item.inReplyTo
      ? [JSON.stringify([item.inReplyTo.author, item.inReplyTo.operationId])]
      : [],
  ),
);
