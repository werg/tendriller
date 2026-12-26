import { defineApplication } from '@chronolog/peer-session/browser';
import { deriveHubView, projectHubCommands, projectHubImports, projectHubQueries, projectHubTopics } from '@tendriller/kit/helpers/project-hub';

export const imports = projectHubImports;
export const topics = projectHubTopics;
export { deriveHubView };
export { hubAgentAliases } from '@tendriller/kit/helpers/project-hub';

export const definition = defineApplication({
  id: 'project-hub',
  version: '1',
  commands: projectHubCommands,
  queries: projectHubQueries,
});
