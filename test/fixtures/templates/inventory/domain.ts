import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
import { sqlProposals } from '@tendriller/kit/helpers/proposals';
import type { LogReadView } from '@chronolog/peer-session';
import { INVENTORY_REDUCER_SOURCE, inventoryCommands, inventoryQueries } from './program.ts';

const pipe = agentPipe();
const review = sqlProposals({ sqlTopic: 'inventory', module: 'app/inventory', programModule: 'app/inventory-core' });
export const imports = Object.freeze({ ...pipe.imports, ...review.imports, 'app/inventory-core': INVENTORY_REDUCER_SOURCE });
export const topics = Object.freeze({
  ...review.topics,
  ...pipe.topics,
});

export const deriveInventory = (view: LogReadView) => view.query('inventory', { query: 'inventory', arguments: null });

export const definition = defineApplication({
  id: 'shared-inventory', version: '4',
  commands: {
    ...pipe.commands,
    ...Object.fromEntries(Object.entries(inventoryCommands).map(([command, contract]) => [command,
      defineCommand({ ...(contract as unknown as Parameters<typeof defineCommand>[0]), topic: 'inventory', command }),
    ])),
  },
  queries: {
    ...pipe.queries,
    ...Object.fromEntries(Object.entries(inventoryQueries).map(([query, contract]) => [query,
      defineQuery({ ...(contract as unknown as Parameters<typeof defineQuery>[0]), topic: 'inventory', query }),
    ])),
  },
});
