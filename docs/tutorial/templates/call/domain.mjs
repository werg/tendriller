import { defineApplication, defineQuery } from '@chronolog/peer-session/browser';
import { agentRequestCommands, agentRequestQueries, agentRequestTopics } from '../../shared/helpers/agent-requests.mjs';
import { callCommands, callQueries, callTopics } from '../../shared/helpers/call-domain.mjs';
import { RETAINED_FEED_REDUCER_SOURCE, retainedFeedQuery, feedResourceRoots, forkResourcesInput } from '../../shared/helpers/retained-feed.mjs';

export const reducerSource = RETAINED_FEED_REDUCER_SOURCE;

export const imports = Object.freeze({ 'app/call': reducerSource });
export const topics = Object.freeze(
  Object.fromEntries(
    [...callTopics, ...agentRequestTopics].map(name => [
      name,
      Object.freeze({ module: 'app/call', config: Object.freeze({ eventTopic: name }) }),
    ]),
  ),
);

export const definition = defineApplication({
  id: 'tendriller.call-room',
  version: '2',
  commands: {
    ...callCommands,
    ...agentRequestCommands,
  },
  queries: {
    ...Object.fromEntries(Object.entries(callQueries).map(([name, query]) => [name, retainedFeedQuery(query, callTopics)])),
    ...Object.fromEntries(Object.entries(agentRequestQueries).map(([name, query]) => [name, retainedFeedQuery(query, agentRequestTopics)])),
    forkResources: defineQuery({ description: 'Resources referenced by retained messages in the selected topics.', input: forkResourcesInput,
      read: (view, input) => feedResourceRoots(view, input.topics) }),
  },
});
