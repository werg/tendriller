import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplicationSession, MemoryBytesStore, openApplicationDevice } from '@chronolog/peer-session';
import { createPageGenesis, installPrivateReducers } from '../../session/admission.mjs';

test('private initialization does not report success when its signed seal is rejected',async () => {
  const device = await openApplicationDevice({store:new MemoryBytesStore(),create:true});
  const created = await createPageGenesis({identity:device.identity,wrapKey:device.wrapKey.publicKey,hostKey:'f'.repeat(3904),
    privateLog:true,privateReducers:true,
    imports:{'app/private':`export default {reduce(state){return {ok:true,state};}};`},
    topics:{journal:{module:'app/private'}},
    seals:{paths:[{topic:'journal',path:['entries'],mode:'invalid'}]},
  });
  const session = await createApplicationSession({device,genesis:created.genesisBytes,casNodes:created.casNodes,
    epochKeys:new Map([[0,created.epoch0Key]])});
  try {
    await assert.rejects(installPrivateReducers(session,created.privateReducerSeed),{code:'PRIVATE_REDUCERS_SEAL_FAILED'});
  } finally { await session.close(); }
});
