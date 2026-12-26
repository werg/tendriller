import type { ApplicationCommand, ApplicationQuery } from '@chronolog/peer-session/browser';
import { AGENT_PIPE_REDUCER_SOURCE, agentRequestCommands, agentProgramQueries } from './agent-requests.ts';
import { RETAINED_FEED_IMPORTS } from './retained-feed.ts';

/**
 * The parts of an application definition the conversation topic adds.
 */
export interface AgentPipe {
  readonly imports: Readonly<Record<string, string>>;
  readonly topics: Readonly<Record<string, Readonly<{ module: string; domain?: string; config: Readonly<{ agentTopic: string }> }>>>;
  readonly commands: Readonly<Record<string, ApplicationCommand<unknown>>>;
  readonly queries: Readonly<Record<string, ApplicationQuery<unknown>>>;
}

export interface AgentPipeOptions {
  module?: string;
  topic?: string;
  domain?: string;
}

/**
 * One topic owns messages, receipts and the complete agent-feed projection.
 * Spread imports, topics, commands and queries into the application definition. `domain` puts
 * the conversation in a named data domain (the desktop's `os`), else the page's default.
 * Emitted event channels retain their distinct meanings for delivery adapters.
 */
export function agentPipe({ module = 'app/agent-pipe', topic = 'agent/message', domain }: AgentPipeOptions = {}): AgentPipe {
  return Object.freeze({
    imports: Object.freeze({ ...RETAINED_FEED_IMPORTS, [module]: AGENT_PIPE_REDUCER_SOURCE }),
    topics: Object.freeze({ [topic]: Object.freeze({ module, ...(domain ? { domain } : {}), config: Object.freeze({ agentTopic: topic }) }) }),
    commands: Object.freeze(Object.fromEntries(Object.entries(agentRequestCommands).map(([name, command]) => [name, Object.freeze({ ...command, topic })]))),
    // All of them, `feed` too: listeners read it, and a program that pins its interface refuses the rest
    queries: Object.freeze(Object.fromEntries(Object.entries(agentProgramQueries).map(([name, query]) => [name, Object.freeze({ ...query, topic })]))),
  });
}
