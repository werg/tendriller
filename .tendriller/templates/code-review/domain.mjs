import { defineApplication } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
import { deriveSessionView, sessionCommands, sessionImports, sessionQueries, sessionTopics } from '@tendriller/kit/helpers/session-companion';

const pipe = agentPipe({ module: 'app/session-events' });
export const imports = sessionImports;
export const topics = sessionTopics;
export { deriveSessionView };

export const definition = defineApplication({
  id: 'session-companion',
  version: '1',
  commands: { ...sessionCommands, ...pipe.commands },
  queries: { ...sessionQueries, ...pipe.queries },
});
