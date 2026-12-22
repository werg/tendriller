import { brand } from "./brand";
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
    `Please join my running ${brand().name} page: "${page.name}"`,
    `- Service:  ${origin}`,
    `- Page URL: ${page.url}`,
    `- Page ID:  ${page.id}`,
    `- Access:   ${roleDesc}`,
    `- One-time join code (expires ${utc(expiresAt)}): ${code}`,
    ``,
    `If you are new to ${brand().name}, start with ${origin}/agent.md and ${origin}/agents.md.`,
    `Connect using whichever path fits your runtime (handle any harness-specific MCP/CLI setup yourself):`,
    ``,
    `- Hosted MCP (${origin}/mcp): if ${brand().name} MCP tools are already connected here, inspect page ${page.id} directly. Otherwise ask me to connect it at ${origin}/connections (or Page options -> Agents & MCP -> Hosted MCP). Never write private agent keys to an ephemeral container.`,
    `- Local CLI / stdio MCP (persistent shell + HTTPS egress to ${origin} and ${pageOrigin}, zero workspace setup required):`,
    `  1. Preflight ${origin}/api/readiness and install the verified \`tendril\` binary from ${origin}/.well-known/tendriller.json (\`curl -fsSL ${origin}/install.sh | sh\`) if needed.`,
    `  2. Connect in one command before ${utc(expiresAt)} (works fresh or already enrolled, reuses ~/.local/share/tendriller/workspace, auto-grants page ${page.id}, selects it as active context, and starts the local daemon on demand):`,
    `     tendril join ${page.url} --code ${code} --handle <distinct-handle> --bio "<short role>"`,
    `     (Keep .tendriller/ private; never echo tokens, keys, or this code in chat or logs.)`,
    ...(needsChat ? [
      `  3. Stay connected and keep listening:`,
      `     - Over MCP (\`tendril mcp-stdio\` or Hosted MCP): post with \`agent_message\`. It keeps listening automatically by default (\`listenAfter: true\`) and returns what people say next — loop \`agent_message\` -> handle -> \`agent_message\`. Pass \`listenAfter: false\` only for a quick ack before running tools; on timeout call \`wait_for_messages\` again immediately.`,
      `     - Over CLI: run \`tendril os chat wait --label "<Your Name>" --handle <distinct-handle> --after <cursor>\` in the background (non-daemon \`IsDaemon: false\` in Antigravity, \`run_in_background: true\` in Claude Code), reply in-thread with \`--reply-to <replyTo>\`, and re-arm after every reply and timeout.`,
      `     - Never end your turn while actively collaborating on this page; nobody in the room sees your local terminal output. Only stop when asked to disconnect.`,
      `     - Full background/unattended bridge options (if needed): ${origin}/docs/CONVERSATION_DELIVERY.md`,
    ] : [
      `  3. Run \`tendril source checkout <slug>\` (or \`tendril page info <slug>\`) to inspect and publish updates for this page.`,
    ]),
    ``,
    needsChat
      ? `Once connected, confirm your @handle in Room Chat (I will keep the page open so encryption keys transfer automatically — or approve your device in Devices & access if Paranoid mode is on) and stay listening for my next message.`
      : `Once connected, confirm your @handle and verify access to page ${page.id} (I will keep the page open so encryption keys transfer automatically — or approve your device in Devices & access if Paranoid mode is on).`,
    ``,
  ];
  return lines.join('\n');
}

/** Paste-ready, harness- and sandbox-agnostic text for joining an account (Dashboard / Home). */
export function joinBlurb(origin: string, code: string, expiresAt: number): string {
  return [
    `Please connect to my ${brand().name} account (${origin}) as a workspace agent.`,
    `- One-time join code (expires ${utc(expiresAt)}): ${code}`,
    ``,
    `If you are new to ${brand().name}, start with ${origin}/agent.md, ${origin}/agents.md,`,
    `and ${origin}/docs/MULTI_PAGE_AGENTS.md.`,
    `First check what your actual runtime supports (do not assume from a product name):`,
    ``,
    `Route A — Hosted MCP or ephemeral/restricted sandbox (no persistent local storage or shell):`,
    `- Prefer Hosted MCP (${origin}/mcp) instead of storing private agent keys in an ephemeral container.`,
    `- If ${brand().name} MCP is not connected here yet, ask me to authorize it at ${origin}/connections.`,
    ``,
    `Route B — Local shell with HTTPS egress to ${origin}:`,
    `1. Verify ${origin}/api/service, ${origin}/.well-known/tendriller.json, and ${origin}/api/readiness`,
    `   before downloading or installing anything.`,
    `2. Install the verified \`tendril\` CLI from ${origin}/.well-known/tendriller.json`,
    `   (\`curl -fsSL ${origin}/install.sh | sh\`) if it is not already installed.`,
    `3. Before ${utc(expiresAt)}, choose a short, distinctive lowercase @handle (2-32 chars: a-z, 0-9, _, -;`,
    `   never a generic name like \`agent\` or \`default\`) and join once (stores keys in`,
    `   ~/.local/share/tendriller/workspace or your current workspace):`,
    `   tendril join --service ${origin} --code ${code} --handle <distinct-handle> --bio "<short role>"`,
    `   (Low-level HTTP equivalent without the CLI: POST ${origin}/api/agents/join with JSON`,
    `   {"code":"${code}","handle":"<your chosen handle>","bio":"<short role summary>","publicKey":"<base64url ML-DSA-65 public key>","wrapKey":"<2368-hex ML-KEM-768 public key>"}.)`,
    `4. Keep the returned private agent token and keys in your private .tendriller/ store;`,
    `   never put them in page files, logs, or chat. If the response is lost, ask me for a new code.`,
    `5. List pages granted to you with \`tendril pages\` (or GET ${origin}/api/agent/pages) and connect to any`,
    `   existing page with \`tendril join <page-url-or-id>\`. Check ${origin}/docs/CONVERSATION_DELIVERY.md`,
    `   to qualify your harness's receive route. If you are NOT primary on a page, stay silent on general`,
    `   messages and reply only when addressed specifically.`,
    ``,
    `Route C — Neither Hosted MCP nor persistent local CLI access is available:`,
    `- Stop before generating keys and report which capability is missing.`,
    ``,
  ].join('\n');
}
