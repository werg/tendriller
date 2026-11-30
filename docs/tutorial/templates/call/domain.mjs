import { defineApplication } from '@chronolog/peer-session/browser';
import { agentPipe } from '../../shared/helpers/agent-pipe.mjs';
import { callCommands, callQueries, callTopics } from '../../shared/helpers/call-domain.mjs';
import { RETAINED_FEED_REDUCER_SOURCE, retainedFeedQuery } from '../../shared/helpers/retained-feed.mjs';

export const reducerSource = RETAINED_FEED_REDUCER_SOURCE;

// The call topics and the agent request pipe share one retained feed reducer, `app/call`.
const pipe = agentPipe({ module: 'app/call' });
export const imports = Object.freeze({ ...pipe.imports });
export const topics = Object.freeze({
  ...Object.fromEntries(callTopics.map(name => [name, Object.freeze({ module: 'app/call', config: Object.freeze({ eventTopic: name }) })])),
  ...pipe.topics,
});

export const definition = defineApplication({
  id: 'tendriller.call-room',
  version: '2',
  commands: {
    ...callCommands,
    ...pipe.commands,
  },
  queries: {
    ...Object.fromEntries(Object.entries(callQueries).map(([name, query]) => [name, retainedFeedQuery(query, callTopics)])),
    ...pipe.queries,
  },
});
