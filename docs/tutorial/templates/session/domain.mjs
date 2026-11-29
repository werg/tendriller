// One page per agentic session. The session topic (chronolog:sqlite) holds what the agent
// publishes and what people decide; chat and remote control reuse the agent request pipe.
import { defineApplication } from '@chronolog/peer-session/browser';
import { agentRequestCommands, agentRequestQueries } from '../../shared/helpers/agent-requests.mjs';
import { deriveSessionView, sessionCommands, sessionImports, sessionQueries, sessionTopics } from '../../shared/helpers/session-companion.mjs';

export const imports = sessionImports;
export const topics = sessionTopics;
export { deriveSessionView };

export const definition = defineApplication({
  id: 'session-companion',
  version: '1',
  commands: { ...sessionCommands, ...agentRequestCommands },
  queries: { ...sessionQueries, ...agentRequestQueries },
});
