import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { signSettlementStatement } from '@chronolog/peer-session/settlement';
import { createSessionEffects, effectReleaseProgram, effectPayloadDigest } from '../effects.mjs';

export { MemoryBytesStore };
const program = [
  "import { defineReducer } from 'chronolog/reducer';",
  'export default defineReducer({initialState:null,',
  "commands:{pay:{input:{type:'object',properties:{amount:{type:'integer'}},required:['amount']},",
  "run(state,args,tx,ctx){return{state:{id:ctx.effectId('payment'),topic:'payment',payload:args},",
  "events:[{slot:'payment',topic:'payment',payload:args}]};}}},",
  "queries:{intention:{input:{type:'object',properties:{effectId:{type:'string'}},required:['effectId']},run(state,input){return state?.id===input.effectId?state:null;}}}});",
].join('\n');

export async function certifiedEffect(t) {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const effectsProgram = effectReleaseProgram({format:'chronolog-effect-program/v1',source:{topic:'payment',query:'intention'},
    capability:'administrator',destinations:['provider']});
  const genesis = await createLogGenesis({ privateLog:false,executionEnvironment:'on-log',
    creator:{publicKey:device.identity.publicKey,administrator:true,writer:true},
    consensus:{partition:'log',members:[device.identity.publicKey],threshold:1},
    imports:{'app/payment':program,...effectsProgram.imports},
    topics:{payment:{module:'app/payment'},...effectsProgram.topics},seals:effectsProgram.seals,
  });
  const session = await createApplicationSession({device,genesis:genesis.genesisBytes,casNodes:genesis.casNodes});
  t.after(async()=>{await session.close();await device.close();});
  const operation = await session.command('payment:pay',{amount:17},{operationId:'original-payment',authorTimestampMs:10n});
  const outcome = await operation.materialized();
  if(outcome.outcome!=='accepted')throw Error(JSON.stringify(outcome));
  const event = session.readEvents({topics:['payment']}).events.at(-1);
  const effects = createSessionEffects(session);
  const releaseOp = await effects.request({effectId:event.id,payloadDigest:effectPayloadDigest(event.payload),destination:'provider'}, {authorTimestampMs:20n});
  if((await releaseOp.materialized()).outcome!=='accepted')throw Error('Release request rejected');
  const prepared = await session.admission.prepareSettlement({throughMs:20});
  if(prepared.kind!=='prepared')throw Error(JSON.stringify(prepared));
  const signature = await signSettlementStatement(prepared.statement,device.identity.privateKey);
  await session.admission.submitEvidence([{kind:'settlement',payload:prepared.statement,data:{commit:{signatures:[signature]},readiness:null}}]);
  const result = await effects.release(event.id);
  if(result.kind!=='released')throw Error(JSON.stringify(result));
  return {owner:effects.owner,release:result.release,session,
    source:{genesis:genesis.genesisBytes,casNodes:genesis.casNodes,facts:await session.exportFacts()}};
}
export function receiptFor(release,result={sent:true}) {
  return {format:'chronolog-effect-receipt/v1',releaseId:release.id,effectId:release.record.effectId,
    payloadDigest:release.record.payloadDigest,result};
}
export const uncooperativeContract=Object.freeze({format:'chronolog-effect-sink/v1',id:'provider',destination:'provider',deduplication:'none'});
