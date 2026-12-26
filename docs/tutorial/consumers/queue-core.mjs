// Shared message extraction, 64-hex PrincipalId validation, and answered-reply tracking for
// conversation bridge consumers (`codex-queue.mjs` and `antigravity-bridge.mjs`).

import { sameAuthor } from '../shared/helpers/agent-requests.mjs';

/** Accepts a Chronolog 0.4+ 64-hex PrincipalId or a legacy 3,904-hex ML-DSA-65 public key. */
export const DEVICE_ID_RE = /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/u;

/**
 * Extract the payload of an `agent/message` retained event.
 * @param {{ readonly payload?: unknown }} event
 */
export const payloadOf = event =>
  /** @type {{ channel?: unknown, to?: unknown, hopCount?: unknown, expectReply?: unknown } | null | undefined} */ (event.payload);

/**
 * Channel of an `agent/message` event (`chat` or `agents`).
 * @param {{ readonly payload?: unknown }} event
 * @returns {'chat' | 'agents'}
 */
export const channelOf = event => (payloadOf(event)?.channel === 'agents' ? 'agents' : 'chat');

/**
 * Convert a retained `agent/message` event into the shape `shouldAgentRespond` expects.
 * @param {{ readonly author: string, readonly operationId: string, readonly payload?: unknown }} event
 */
export const messageOf = event => {
  const payload = payloadOf(event);
  return {
    author: event.author,
    operationId: event.operationId,
    channel: channelOf(event),
    to: /** @type {string[]} */ (Array.isArray(payload?.to) ? payload.to : []),
    hopCount: Number.isSafeInteger(payload?.hopCount) ? /** @type {number} */ (payload?.hopCount) : 0,
    expectReply: payload?.expectReply !== false,
  };
};

/**
 * Set of `JSON.stringify([inReplyTo.author, inReplyTo.operationId])` keys already answered by
 * this agent (matching both 64-hex PrincipalIds and 3,904-hex signing keys via `sameAuthor`).
 * @param {{ readonly messages: readonly { readonly author?: string, readonly inReplyTo?: { readonly author: string, readonly operationId: string } | null }[], readonly activity: readonly { readonly author?: string, readonly inReplyTo?: { readonly author: string, readonly operationId: string } | null }[] }} feed
 * @param {string} self
 * @returns {Set<string>}
 */
export const answeredBy = (feed, self) => new Set(
  [...(feed.messages ?? []), ...(feed.activity ?? [])].flatMap(item =>
    sameAuthor(item.author, self) && item.inReplyTo
      ? [JSON.stringify([item.inReplyTo.author, item.inReplyTo.operationId])]
      : [],
  ),
);
