// One page per agentic session. The session topic (chronolog:sqlite) holds what the agent
// publishes and what people decide; chat and remote control reuse the agent request pipe.
import { defineApplication } from '@chronolog/peer-session/browser';
import { createSessionReader, deriveSessionView, sessionCommands, sessionImports, sessionQueries, sessionTopics } from '@tendriller/kit/helpers/session-companion';

export const imports = sessionImports;
export const topics = sessionTopics;
export { createSessionReader, deriveSessionView };

export const definition = defineApplication({
  id: 'session-companion',
  version: '1',
  commands: sessionCommands,
  queries: sessionQueries,
});
