import { replayableProcess } from '@tendriller/kit/helpers/interaction';
import { boundary, digestValue } from './replay-lab.mjs';

const projection = proc => digestValue([proc.frame??null,(proc.stdout??'').slice(-8192)]);
const outbound = proc => !!(proc?.httpRequest || proc?.frame?.request);
export function classifyBatch(batch) {
  const update=batch[0], args=update.input.arguments;
  if(update.command==='resize')return 18;
  if(update.command==='signal')return 26;
  if(args.kind==='stdin')return 17;
  try {
    const data=JSON.parse(args.data);
    if(data?.cell || data?.type==='set')return 20;
    if(data?.points || data?.type==='stroke')return 21;
  } catch {}
  return 19;
}

// Recreate the same child on each simulation. Each prefix has exactly the
// original number of continuation quanta. No transient child is submitted.
export async function replayBatches({build,pid,base,batches,records,time,simulate,signal}) {
  if(!base.checkpointRoot || records.length!==batches.length || batches.length>2 ||
      batches.some(batch=>!batch.length || batch.length>32 || batch.some(u=>
        u.topic!=='procs' || !['deliver','resize'].includes(u.command) ||
        u.input.command!==u.command || u.input.arguments.pid!==pid)))
    throw Error('A retained, effect-free process input is required.');
  const childPid='trial-'+crypto.randomUUID();
  const operationId='inspect.'+crypto.randomUUID();
  const runtime=replayableProcess({build,surface:'Frame and terminal output',open:async()=>{
    let current, updates;
    return {
      restore(state){
        current=state;
        updates=[{topic:'procs',command:'fork',input:{command:'fork',arguments:{
          pid,childPid,fromStep:state.step,fromCheckpointRoot:state.checkpointRoot,
        }}}];
        return boundary();
      },
      observe:()=>projection(current),
      async apply(batch){
        for(const u of batch)updates.push({...u,input:{...u.input,arguments:{...u.input.arguments,pid:childPid}}});
        const result=await simulate({updates:structuredClone(updates),authorTimeMs:time,operationId});
        const state=result.states?.procs;
        current=state?.procs?.[childPid];
        if(!current?.checkpointRoot || result.outcomes?.length!==updates.length ||
          result.outcomes.some(o=>o.outcome!=='accepted'))throw Error('Historical process fork unavailable.');
        if(outbound(current) || state.driveOutput?.commands?.length || state.staged)
          throw Error('Process reached an effect boundary.');
        return boundary();
      },
      checkpoint:()=>current,close(){updates=null;current=null},
    };
  }});
  return runtime.experiment({checkpoint:{build,state:base},actions:batches,
    expected:await Promise.all([base,...records].map(projection)),swap:batches.length===2,signal});
}

// Only settled inputs qualify. Raw input stays in this client's bounded
// in-memory journal. A missed predecessor starts a fresh sequence.
export function processLearning({lab,read,simulate}) {
  const pending=new Map();
  let last;
  return {
    prepare(task) {
      if(!task.basis.checkpointRoot || !task.intent.projection?.checkpointRoot)return;
      if(pending.size>=8)pending.delete(pending.keys().next().value);
      pending.set(task.id,task);
    },
    async settled({id,status}) {
      const task=pending.get(id);
      pending.delete(id);
      if(!task || status!=='accepted')return;
      const {projection:after,submission,pid}=task.intent;
      const rows=submission.updates;
      if(rows.length>32 || rows.some(u=>u.topic!=='procs'||!['deliver','resize'].includes(u.command))){
        last=null;
        lab.note('At a write or signal boundary. The original signed operation is retained.');
        return;
      }
      const {proc}=await read();
      if(!proc?.descriptorRef || proc.incarnation!==task.basis.incarnation || outbound(proc))return;
      const retained=basis=>proc.stepHistory?.find(p=>p.checkpointRoot===basis.checkpointRoot && p.step===basis.step);
      const before=retained(task.basis), now=retained(after);
      if(!before || !now || now.step!==before.step+1)return;
      const adjacent=last && last.now.checkpointRoot===before.checkpointRoot && last.now.step===before.step;
      const batches=adjacent?[last.rows,rows]:[rows];
      const records=adjacent?[before,now]:[now];
      const pair=adjacent?batches.map(classifyBatch):[0,classifyBatch(rows)];
      const base=adjacent?last.before:before;
      last={before,now,rows};
      lab.submit({id,key:id,type:'process',point:now.checkpointRoot,build:proc.descriptorRef,pid,base,
        batches,records,pair,time:submission.authorTimeMs},(job,signal)=>replayBatches({...job,signal,simulate}));
    },
  };
}

// A shell read can be reproduced against the current sandbox. The result is
// explicitly scoped to that read, since a later filesystem revision can differ.
export function shellObservation({lab,simulate,topic,cmd,cwd,env,result}) {
  if(!result.accepted || !result.ephemeral){
    lab.note('Shared write or refusal · inspect the original receipt.');
    return;
  }
  const output=r=>[r.stdout??'',r.stderr??'',r.exitCode??0,r.cwd??cwd];
  lab.submit({type:'read',id:crypto.randomUUID(),build:'shell/'+topic,pair:[17,28],
    expected:output(result),args:{cmd,cwd,...(env?{env}:{})}},async(job,signal)=>{
    const runtime=replayableProcess({build:job.build,surface:'Shell output, directory and exit status',open:async()=>{
      let value;
      return {
        restore(){value=[];return boundary()},
        observe:()=>digestValue(value),
        async apply(command){
          const res=await simulate({operationId:'read.'+crypto.randomUUID(),updates:[
            {topic,command:'run',input:{command}},
            {topic:'vfs',command:'applyFrom',input:{command:'applyFrom',arguments:{topic}}},
          ]});
          const state=res.states?.[topic], replay=state?.results?.at(-1)?.result;
          if(!replay || !res.outcomes?.every(o=>o.outcome==='accepted') || state.driveOutput?.commands?.length)
            throw Error('Read unavailable or would write.');
          value=output(replay);
          return boundary();
        },
        checkpoint:()=>value,close(){value=null},
      };
    }});
    return runtime.experiment({checkpoint:{build:job.build,state:null},actions:[job.args],
      expected:[undefined,await digestValue(job.expected)],signal});
  });
}
