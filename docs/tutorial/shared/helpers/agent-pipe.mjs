import { defineQuery } from '@chronolog/peer-session/browser';
import { agentRequestCommands, agentRequestQueries, agentRequestTopics } from './agent-requests.mjs';
import { RETAINED_FEED_REDUCER_SOURCE, feedResourceRoots, forkResourcesInput, retainedFeedQuery } from './retained-feed.mjs';

/**
 * The agent request pipe the hosted Assistant (Page options -> Assistant) and every delivery bridge need,
 * as parts to spread into a domain:
 *
 *   const pipe = agentPipe();
 *   export const imports = { ...yourImports, ...pipe.imports };
 *   export const topics = { ...yourTopics, ...pipe.topics };   // binds agent/message and agent/receipt
 *   // definition: commands: { ...yours, ...pipe.commands }, queries: { ...yours, ...pipe.queries }
 *
 * The page needs all three: the `agentMessage` command (and `agentReceipt`), the `agentFeed` query, and the
 * `$reducers` bindings for the two topics (genesis pins only the app's own topics, so a page created without
 * them cannot take a message until `tendril reducers publish ... --bind agent/message=...` adds them).
 * The browser checks this before the person types and disables the Assistant with a hint when it is missing.
 *
 * - `module`: the `$reducers` import name for the retained feed reducer (reuse a name your domain already
 *   binds, such as `app/call`, to avoid a second copy of the same source).
 * - `forkRoots(view, input)`: extra content roots for `forkResources` (the app's own attachments).
 */
export function agentPipe({ module = 'app/agent-pipe', forkRoots } = {}) {
  const forkResources = defineQuery({
    description: 'Resources referenced by retained messages (and the app\'s own content) in the selected topics.',
    input: forkResourcesInput,
    read: async (view, input) => [...new Set([...await feedResourceRoots(view, input.topics), ...(forkRoots ? await forkRoots(view, input) : [])])].sort(),
  });
  return Object.freeze({
    imports: Object.freeze({ [module]: RETAINED_FEED_REDUCER_SOURCE }),
    topics: Object.freeze(Object.fromEntries(agentRequestTopics.map(name => [name, Object.freeze({ module, config: Object.freeze({ eventTopic: name }) })]))),
    commands: agentRequestCommands,
    queries: Object.freeze({
      ...Object.fromEntries(Object.entries(agentRequestQueries).map(([name, query]) => [name, retainedFeedQuery(query, agentRequestTopics)])),
      forkResources,
    }),
  });
}
