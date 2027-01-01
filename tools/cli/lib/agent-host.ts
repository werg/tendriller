// Which coding agent runs this process, from the variables each one sets for what it starts.

export type AgentHost = 'claude-code' | 'codex' | 'antigravity';

/** The coding agent whose shell or hook this is; null for a terminal or an agent not known here. */
export function agentHost(env: Record<string, string | undefined> = process.env): AgentHost | null {
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE) return 'claude-code';
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX) return 'codex';
  if (env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS) return 'antigravity';
  return null;
}
