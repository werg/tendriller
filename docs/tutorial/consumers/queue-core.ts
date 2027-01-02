// Shared message extraction, 64-hex PrincipalId validation, answered-reply tracking, and
// shared bridge contract types for conversation bridge consumers (`codex-queue.ts` and
// `antigravity-bridge.ts`).

import { sameAuthor, shouldAgentRespond } from '@tendriller/kit/helpers/agent-requests';
import type { AgentMessage, AgentPresenceSession, AgentRoster, MessageRef } from '@tendriller/kit/helpers/agent-requests';
import type { ConsumerExtensions, ConsumerSession, RetainedEvent } from '@tendriller/kit/helpers/agent-consumer';

export interface MessageEventPayload {
  channel?: unknown;
  to?: unknown;
  toHandles?: unknown;
  room?: unknown;
  ask?: unknown;
  hopCount?: unknown;
  expectReply?: unknown;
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

/** The id of a message's author: its Chronolog principal id. */
export const AUTHOR_ID_RE = /^[a-f0-9]{64}$/u;
/** The signing key a page session gives as its identity. */
export const SIGNING_KEY_RE = /^[a-f0-9]{3904}$/u;

/** Extract the payload of an `agent/message` retained event. */
export const payloadOf = (event: { readonly payload?: unknown }): MessageEventPayload | null | undefined =>
  event.payload as MessageEventPayload | null | undefined;

/** Channel of an `agent/message` event (`chat` or `agents`). */
export const channelOf = (event: { readonly payload?: unknown }): 'chat' | 'agents' =>
  payloadOf(event)?.channel === 'agents' ? 'agents' : 'chat';

/** Room of an `agent/message` event; undefined is `main`. */
export const roomOf = (event: { readonly payload?: unknown }): string | undefined => {
  const room = payloadOf(event)?.room;
  return typeof room === 'string' && room && room !== 'main' ? room : undefined;
};

/**
 * Whether the agent with this key should answer a retained `agent/message` event under the page
 * roster (`shouldAgentRespond`). Its handle comes from the roster, so that a message to another
 * handle on the same key is left to that one; where several have the key, only keys decide.
 */
export function shouldAnswerEvent(
  event: Pick<RetainedEvent, 'author' | 'operationId' | 'payload'>,
  { selfPublicKey, roster }: { readonly selfPublicKey: string; readonly roster: AgentRoster | null },
): boolean {
  const payload = payloadOf(event), room = roomOf(event);
  const own = (roster?.agents ?? []).filter(agent => sameAuthor(agent.public_key ?? agent.publicKey, selfPublicKey));
  const message: Partial<AgentMessage> = {
    author: event.author,
    operationId: event.operationId,
    channel: channelOf(event),
    to: Array.isArray(payload?.to) ? (payload.to as string[]) : [],
    toHandles: Array.isArray(payload?.toHandles) ? (payload.toHandles as string[]) : [],
    ...(room ? { room } : {}),
    ...(payload?.ask ? { ask: payload.ask as AgentMessage['ask'] } : {}),
    hopCount: Number.isSafeInteger(payload?.hopCount) ? (payload?.hopCount as number) : 0,
    expectReply: payload?.expectReply !== false,
  };
  const handle = own.length === 1 ? own[0]?.handle : undefined;
  return shouldAgentRespond(message, { selfPublicKey, roster, ...(handle ? { selfHandle: handle } : {}) });
}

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
