import { defineApplication } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
import { callCommands, callQueries, callImports, callBindings, CALL_REDUCER_SOURCE } from '@tendriller/kit/helpers/call-domain';

const pipe = agentPipe();
export const reducerSource = CALL_REDUCER_SOURCE;
export const imports = Object.freeze({ ...callImports, ...pipe.imports });
export const topics = Object.freeze({ ...callBindings, ...pipe.topics });

export const definition = defineApplication({
  id: 'tendriller.call-room', version: '3',
  commands: { ...callCommands, ...pipe.commands },
  queries: { ...callQueries, ...pipe.queries },
});
