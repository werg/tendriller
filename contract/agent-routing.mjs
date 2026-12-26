// Single shared message-addressing rule used by both the server's MCP Events webhook scanner
// (`server/src/mcp-events.ts`) and client/agent helpers (`docs/tutorial/shared/helpers/agent-requests.mjs`).
// Always compares principals via canonical 64-hex PrincipalIds (`samePrincipal`).

import { principalIdOf, samePrincipal } from './principal.mjs';

/**
 * @typedef {{
 *   readonly principalId?: string | null,
 *   readonly publicKey?: string | null,
 *   readonly handle?: string | null,
 *   readonly primary?: boolean,
 *   readonly rooms?: readonly string[] | null,
 *   readonly maxHops?: number,
 * }} AgentListener
 */

/**
 * Whether a command (`agentMessage` or `agentDecide`) is addressed to `listener`.
 * @param {string} command
 * @param {unknown} input
 * @param {AgentListener} listener
 * @returns {boolean}
 */
export function isAddressedToAgent(command, input, listener) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const payload = /** @type {Record<string, unknown>} */ (input);
  const selfPid = principalIdOf(listener.principalId ?? listener.publicKey);
  const selfHandle = typeof listener.handle === 'string' && listener.handle.trim()
    ? listener.handle.trim().replace(/^@+/u, '').toLowerCase()
    : null;

  if (command === 'agentDecide') {
    return selfPid !== null && samePrincipal(payload.messageAuthor, selfPid);
  }
  if (command !== 'agentMessage') return false;
  if (payload.ask) return false;
  if (payload.expectReply === false) return false;
  const maxHops = typeof listener.maxHops === 'number' ? listener.maxHops : 5;
  const hopCount = typeof payload.hopCount === 'number' ? payload.hopCount : 0;
  if (hopCount >= maxHops) return false;

  const to = Array.isArray(payload.to) ? payload.to : [];
  const toHandles = Array.isArray(payload.toHandles)
    ? payload.toHandles.map(h => String(h).toLowerCase())
    : [];

  if (to.includes('*') || toHandles.includes('*')) return true;

  const keyed = selfPid !== null && to.some(entry => samePrincipal(entry, selfPid));
  if (toHandles.length > 0) {
    if (selfHandle) return toHandles.includes(selfHandle) && (!to.length || keyed);
    return keyed;
  }
  if (to.length > 0) return keyed;

  if (payload.channel === 'agents') return false;
  if (Array.isArray(listener.rooms) && listener.rooms.length > 0) {
    const msgRoom = typeof payload.room === 'string' && payload.room ? payload.room : 'main';
    if (!listener.rooms.includes(msgRoom)) return false;
  }
  return Boolean(listener.primary);
}
