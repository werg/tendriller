import { AGENT_PIPE_REDUCER_SOURCE, agentRequestCommands, agentRequestQueries, agentProgramQueries } from './agent-requests.mjs';
import { RETAINED_FEED_IMPORTS } from './retained-feed.mjs';

/**
 * One topic owns messages, receipts and the complete agent-feed projection.
 * Spread imports, topics, commands and queries into the application definition. `domain` puts
 * the conversation in a named data domain (the desktop's `os`), else the page's default.
 * Emitted event channels retain their distinct meanings for delivery adapters.
 * @param {{ module?: string, topic?: string, domain?: any }} [options]
 */
export function agentPipe({ module = 'app/agent-pipe', topic = 'agent/message', domain } = {}) {
  return Object.freeze({
    imports: Object.freeze({ ...RETAINED_FEED_IMPORTS, [module]: AGENT_PIPE_REDUCER_SOURCE }),
    topics: Object.freeze({ [topic]: Object.freeze({ module, ...(domain ? { domain } : {}), config: Object.freeze({ agentTopic: topic }) }) }),
    commands: Object.freeze(Object.fromEntries(Object.entries(agentRequestCommands).map(([name, command]) => [name, Object.freeze({ ...command, topic })]))),
    queries: Object.freeze({
      ...Object.fromEntries(Object.entries(agentRequestQueries).map(([name, query]) => [name, Object.freeze({ ...query, topic })])),
      forkResources: Object.freeze({ ...agentProgramQueries.forkResources, topic }),
    }),
  });
}
