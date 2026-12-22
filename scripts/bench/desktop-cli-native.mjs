// Drive the checkout's actual CLI job in an in-memory TTY. Leave the client
// untouched, including its batching, prompts and generated operation IDs.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { recoveryStore } from '../../tools/cli/lib/terminal-pending.mjs';
import { savedAndExited } from './desktop-replicas.mjs';

const elapsed = start => Math.round(performance.now()-start);

export async function cliNano({s,win,run,measure,scope,timeoutMs}) {
  const { commandJob } = await import('../../tools/cli/lib/terminal-job.mjs');
  const file = 'cli-' + crypto.randomUUID().slice(0,8) + '.txt', path = '/shared/' + file;
  const marker = 'sample' + run, text = marker + '\n';
  const input = Object.assign(new PassThrough(), {isTTY:true,setRawMode(mode){Object.assign(this,{isRaw:mode});}});
  let screen = '';
  const out = Object.assign(new EventEmitter(), {isTTY:true,columns:100,rows:24,write(bytes){screen+=bytes;return true;}});
  const controller = new AbortController();
  const ready = Promise.withResolvers();
  let stages = [];
  let pid, sample, start = performance.now();
  async function stage(name, details, fn) {
    const begin = performance.now();
    const row = {name,...details,atMs:elapsed(start)};
    stages.push(row);
    try { return await fn(); }
    finally { row.durationMs = elapsed(begin); }
  }
  const identity = spec => ({callerId:spec.operationId,operationId:scope(spec.operationId),
    commands:spec.updates.map(u=>u.topic+'.'+u.command)});
  // a partial session: the members a command job reads
  const session = {
    extensions:s.extensions,
    interests:s.interests,
    grants:s.grants?.bind(s),
    onChange:s.onChange?.bind(s),
    query:(topic,args)=>stage('query',{topic,query:args.query},()=>s.query(topic,args)),
    simulate:spec=>stage('simulate',identity(spec),()=>s.simulate(spec)),
    async submit(spec) {
      const details=identity(spec);
      if (spec.updates[0].command==='exec') pid=spec.updates[0].input.pid;
      const op=await stage('submit',details,()=>s.submit(spec));
      if (sample) Object.assign(sample,{callerId:details.callerId,operationId:details.operationId,submitMs:elapsed(start)});
      return {async materialized(){
        const result=await stage('materialized',details,()=>op.materialized());
        if (sample) Object.assign(sample,{materializedMs:elapsed(start),factId:result.opId});
        return result;
      }};
    },
  };
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  // The shell can accept typeahead once the exact submission is recoverable.
  // Time that separately, and still require the local exit and the file.
  const recovery = recoveryStore(s);
  let pending;
  function onPending(request) {
    if (!recovery) return false;
    const record = recovery.record(request);
    pending = {record,done:request.done};
    request.done.catch(()=>{});
    return true;
  }
  const job=commandJob({session:/** @type {import('../../tools/cli/lib/terminal-job.mjs').JobOptions['session']} */(/** @type {unknown} */(session)),win,onPending,argv:['nano',file],cwd:'/mnt/shared',
    // a stand-in terminal: the streams' members the job reads
    input:/** @type {NodeJS.ReadStream} */(/** @type {unknown} */(input)),out:/** @type {NodeJS.WriteStream} */(/** @type {unknown} */(out)),
    signal:controller.signal,onReady:ready.resolve});
  try {
    await Promise.race([ready.promise,job.then(()=>{throw Error('CLI exited before Nano was ready');})]);
    assert.ok(pid);
    assert.match(screen,/GNU nano/);
    const launchMs=elapsed(start), launchStages=stages;
    function press(key,expected) {
      const before=performance.now();
      screen='';
      input.write(key);
      assert.ok(screen.includes(expected),'Missing local CLI feedback for '+expected);
      return performance.now()-before;
    }
    await measure({name:'cli-nano-save-exit',
      prepare(row) {
        start=performance.now();
        stages=[];
        Object.assign(row,{pid,path,launchMs,launchStages,inputStages:stages});
        row.echoMs=press(marker,marker);
        row.promptMs=press('\x18','Save modified buffer?');
        row.destinationMs=press('y','Write to File: '+file);
      },
      wait:(group,_,clock)=>group.waitSaved(pid,path,text,clock),
      async exercise(row,clock) {
        start=clock;
        sample=row;
        row.stages=stages=[];
        input.write('\r');
        const result=await job;
        if (result.pending) {
          row.handoffMs=elapsed(start);
          await pending.done;
          pending.record.remove();
        }
        row.cliExitMs=elapsed(start);
        controller.signal.throwIfAborted();
        assert.equal(result.exitCode,0);
        assert.ok(row.materializedMs!==undefined,'CLI did not submit a save');
        assert.ok(await savedAndExited(s,pid,path,text),'Writer missing saved file or exit');
      },
    });
  } finally {
    clearTimeout(timer);
    controller.abort();
    input.destroy();
    await job.catch(()=>{});
  }
}
