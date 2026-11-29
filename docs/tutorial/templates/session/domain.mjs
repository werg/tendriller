// One page per agentic session. The session topic (chronolog:sqlite) holds what the agent
// publishes and what people decide; chat and remote control reuse the agent request pipe.
import { defineApplication, defineQuery } from '@chronolog/peer-session/browser';
import { agentRequestCommands, agentRequestQueries, agentRequestTopics } from '../../shared/helpers/agent-requests.mjs';
import { deriveSessionView, sessionCommands, sessionImports, sessionQueries, sessionTopics } from '../../shared/helpers/session-companion.mjs';
import { retainedFeedQuery, feedResourceRoots, forkResourcesInput } from '../../shared/helpers/retained-feed.mjs';

export const imports = sessionImports;
export const topics = sessionTopics;
export { deriveSessionView };

export const definition = defineApplication({
  id: 'session-companion',
  version: '1',
  commands: { ...sessionCommands, ...agentRequestCommands },
  queries: { ...sessionQueries,
    ...Object.fromEntries(Object.entries(agentRequestQueries).map(([name, query]) => [name, retainedFeedQuery(query, agentRequestTopics)])),
    forkResources: defineQuery({ description: 'Resources referenced by retained messages in the selected topics.', input: forkResourcesInput,
      read: (view, input) => feedResourceRoots(view, input.topics) }),
  },
});
