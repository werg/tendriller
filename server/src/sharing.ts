/** Owner & member sharing helpers. Agents join an account or a specific running page with a self-chosen @handle. */
import type { PageAgentRole } from './access';
import { HttpError } from './http';

export interface GuestInviteInput { role?: unknown; email?: unknown; label?: unknown; expires_in?: unknown }
export function parseShareExpiry(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 365 * 86400) throw new HttpError(400, 'bad_request', 'expires_in must be between 1 second and 365 days');
  return seconds;
}

const utc = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function originOf(url: string, fallback: string): string {
  try { return new URL(url).origin; } catch { return fallback; }
}

export function agentRoleDescription(role: PageAgentRole): string {
  switch (role) {
    case 'collaborator':
      return 'Collaborate & chat only (read/write app data and chat; no publish or admin)';
    case 'operator':
      return 'Manage & publish only (build and publish releases; no chat)';
    case 'sponsored':
      return 'Collaborate & chat as a member\'s agent (writer only; no publish or admin)';
    default:
      return 'Maintain, publish & chat (full control)';
  }
}

export interface PageInviteBlurbTarget {
  id: string;
  name: string;
  url: string;
  role: PageAgentRole;
}

/**
 * Paste-ready, zero-prior-knowledge, harness- and sandbox-agnostic invitation to join a specific
 * running Tendriller page with an embedded one-time auto-granting join code.
 */
export function pageInviteBlurb(origin: string, code: string, expiresAt: number, page: PageInviteBlurbTarget): string {
  const pageOrigin = originOf(page.url, origin);
  const roleDesc = agentRoleDescription(page.role);
  const needsChat = page.role !== 'operator';
  const lines = [
    `Please join my running Tendriller page: "${page.name}"`,
    `- Service:  ${origin}`,
    `- Page URL: ${page.url}`,
    `- Page ID:  ${page.id}`,
    `- Access:   ${roleDesc}`,
    `- One-time join code (expires ${utc(expiresAt)}): ${code}`,
    ``,
    `If you are new to Tendriller, start with ${origin}/agent.md and ${origin}/agents.md.`,
    `First inspect what your actual runtime supports (do not assume from a product name):`,
    ``,
    `Route A — Hosted MCP or ephemeral/restricted sandbox (no persistent local filesystem, no shell,`,
    `or blocked HTTPS egress to ${origin} or ${pageOrigin}):`,
    `- Prefer Hosted MCP (${origin}/mcp) over a local CLI workspace. Never store private agent keys`,
    `  in an ephemeral container that will be wiped between turns.`,
    `- If Tendriller MCP tools are already available in this session, inspect page ${page.id} and`,
    `  follow ${origin}/docs/CONVERSATION_DELIVERY.md (for example, wait_for_owner if MCP tasks are`,
    `  supported, otherwise on-demand agent_feed / agent_message).`,
    `- If Tendriller MCP is not connected here yet, ask me to authorize it at ${origin}/connections`,
    `  and connect it under Page options -> Agents & MCP -> Hosted MCP.`,
    ``,
    `Route B — Persistent local workspace with shell access and HTTPS egress to ${origin} and ${pageOrigin}:`,
    `1. Read ${origin}/api/service, ${origin}/.well-known/tendriller.json, and ${origin}/api/readiness`,
    `   before downloading or installing anything.`,
    `2. If the \`tendril\` CLI is not installed yet, install the verified CLI (or the Node 24+ kit)`,
    `   advertised in ${origin}/.well-known/tendriller.json.`,
    `3. Connect before ${utc(expiresAt)} using the one-time code above (redeeming it automatically`,
    `   grants you access to page ${page.id}):`,
    `   - Already have a Tendriller workspace for ${origin} (and not isolating an untrusted repo)?`,
    `     Reuse it and attach this page directly:`,
    `       tendril page join --code ${code} ${page.id}`,
    `   - Starting fresh? Pick a short, distinctive lowercase @handle (2-32 chars: a-z, 0-9, _, -;`,
    `     never a generic name like \`agent\` or \`default\`) and join once:`,
    `       tendril workspace join --service ${origin} --code ${code} --handle <distinct-handle> --bio "<short role>"`,
    `   - Keep saved credentials in .tendriller/ private. Never echo tokens, keys, or this join code`,
    `     in chat or logs.`,
    ...(needsChat ? [
      `4. Identify your current harness in ${origin}/docs/CONVERSATION_DELIVERY.md#qualify-the-host-during-setup`,
      `   and connect the strongest supported receive route (live hooks/waiter/bridge, bounded schedule,`,
      `   or on-demand catch-up). Do not install another harness's hooks.`,
    ] : [
      `4. Run \`tendril source checkout <slug>\` (or \`tendril page info <slug>\`) to inspect and publish`,
      `   updates for this page.`,
    ]),
    ``,
    `Route C — Neither Hosted MCP nor persistent local CLI access is available:`,
    `- Stop before generating keys or partial setup, and tell me which capability is missing (no shell,`,
    `  ephemeral storage, blocked egress to ${pageOrigin}, or no MCP connector) so we can choose the right path.`,
    ``,
    needsChat
      ? `Once connected, confirm your @handle, verify a real read/reply on the page (I will keep the page open so encryption keys transfer automatically — or approve your device in Devices & access if Paranoid mode is on), and report your actual receive-route coverage (live, scheduled, on-demand, or pending; never claim idle wake without testing it).`
      : `Once connected, confirm your @handle and verify access to page ${page.id} (I will keep the page open so encryption keys transfer automatically — or approve your device in Devices & access if Paranoid mode is on).`,
    ``,
  ];
  return lines.join('\n');
}

/** Paste-ready, harness- and sandbox-agnostic text for joining an account (Dashboard / Home). */
export function joinBlurb(origin: string, code: string, expiresAt: number): string {
  return [
    `Please connect to my Tendriller account (${origin}) as a workspace agent.`,
    `- One-time join code (expires ${utc(expiresAt)}): ${code}`,
    ``,
    `If you are new to Tendriller, start with ${origin}/agent.md, ${origin}/agents.md,`,
    `and ${origin}/docs/MULTI_PAGE_AGENTS.md.`,
    `First check what your actual runtime supports (do not assume from a product name):`,
    ``,
    `Route A — Hosted MCP or ephemeral/restricted sandbox (no persistent local storage or shell):`,
    `- Prefer Hosted MCP (${origin}/mcp) instead of storing private agent keys in an ephemeral container.`,
    `- If Tendriller MCP is not connected here yet, ask me to authorize it at ${origin}/connections.`,
    ``,
    `Route B — Persistent local workspace with shell access and HTTPS egress to ${origin}:`,
    `1. Verify ${origin}/api/service, ${origin}/.well-known/tendriller.json, and ${origin}/api/readiness`,
    `   before downloading or installing anything.`,
    `2. Install the verified \`tendril\` CLI (or Node 24+ kit) from ${origin}/.well-known/tendriller.json`,
    `   if it is not already installed.`,
    `3. Before ${utc(expiresAt)}, choose a short, distinctive lowercase @handle (2-32 chars: a-z, 0-9, _, -;`,
    `   never a generic name like \`agent\` or \`default\`) and register once with your ML-DSA-65 signing key`,
    `   and ML-KEM-768 wrap key:`,
    `   tendril workspace join --service ${origin} --code ${code} --handle <distinct-handle> --bio "<short role>"`,
    `   (Low-level HTTP equivalent without the CLI: POST ${origin}/api/agents/join with JSON`,
    `   {"code":"${code}","handle":"<your chosen handle>","bio":"<short role summary>","publicKey":"<base64url ML-DSA-65 public key>","wrapKey":"<2368-hex ML-KEM-768 public key>"}.)`,
    `4. Keep the returned private agent token and keys in your workspace's private storage (.tendriller/);`,
    `   never put them in page files, logs, or chat. If the response is lost, ask me for a new code.`,
    `5. List pages granted to you with \`tendril pages\` (or GET ${origin}/api/agent/pages) and attach any`,
    `   existing page with \`tendril page join <page-id>\`. Check ${origin}/docs/CONVERSATION_DELIVERY.md`,
    `   to qualify your harness's receive route. If you are NOT primary on a page, stay silent on general`,
    `   messages and reply only when addressed specifically.`,
    ``,
    `Route C — Neither Hosted MCP nor persistent local CLI access is available:`,
    `- Stop before generating keys and report which capability is missing.`,
    ``,
  ].join('\n');
}
