import { defineApplication } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
import { deriveHubView, projectHubCommands, projectHubImports, projectHubQueries, projectHubTopics } from '@tendriller/kit/helpers/project-hub';

const pipe = agentPipe({ module: 'app/hub-events' });
export const imports = projectHubImports;
export const topics = projectHubTopics;
export { deriveHubView };
export { hubAgentAliases } from '@tendriller/kit/helpers/project-hub';

export const definition = defineApplication({
  id: 'project-hub',
  version: '1',
  commands: { ...projectHubCommands, ...pipe.commands },
  queries: { ...projectHubQueries, ...pipe.queries },
});
