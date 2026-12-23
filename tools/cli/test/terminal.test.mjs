import test from 'node:test';
import { present } from '../../../scripts/test/helpers/present.mjs';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { parseArgs } from '../lib/args.mjs';
import { terminalCommand, runLine } from '../lib/terminal.mjs';
import { displayBytes } from '../lib/terminal-job.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

/** @typedef {import('../lib/terminal-job.mjs').TerminalSession} TerminalSession */
/** @typedef {import('../lib/terminal-delivery.mjs').DeliveryOperation} DeliveryOperation */
/** @typedef {import('../lib/terminal-delivery.mjs').ReceiptReader} ReceiptReader */

function fixture() {
  const submitted=[], lookedUp=[];
  let cwd='/mnt/shared';
  const session={
    receiptPrefix:'scoped.',
    scopeOperationId(id){ return this.receiptPrefix+id; },
    async sync(){},
    async submit(spec) {
      submitted.push(spec);
      return {materialized:async()=>({outcome:/** @type {const} */ ('accepted')})};
    },
    async query(topic,q) {
      if(topic==='wm')return {value:{list:[submitted[0].updates[0].input.arguments].map(w=>({...w,order:7}))}};
      assert.equal(topic,'os/desktop');
      lookedUp.push(q.operationId);
      const command=submitted.at(-1).updates[0].input.command;
      if(command.cmd==='cd ..')cwd='/mnt';
      return {operationId:q.operationId,result:{cwd,exitCode:command.argv?.[0]==='false'?1:0,stdout:cwd+'\n',stderr:''}};
    },
  };
  return {session:/** @type {TerminalSession} */ (fake(session)),submitted,lookedUp};
}

/** What these fakes read of a simulated or submitted operation. @typedef {{ updates?: readonly { topic: string, command?: unknown, input: { command?: unknown, pid?: unknown, permissions?: { deliver?: unknown }, arguments: { pid?: unknown, topic?: unknown } } }[] }} Spec */
test('exec keeps literal argv, stdin, scoped receipts, and guest exit status without opening a window',async()=>{
  const {session,submitted,lookedUp}=fixture();
  const {args,flags}=parseArgs(['exec','--stdin','--json','--operation','run1','--','false','--help','$(x)','']);
  let output='';
  const status=await terminalCommand(session,'exec',args,flags,{input:fake(Readable.from(['data'])),out:fake({write:s=>{output+=s;return true;}})});
  assert.equal(status,1);
  assert.equal(JSON.parse(output).operationId,'run1');
  assert.deepEqual(lookedUp,['scoped.run1']);
  assert.deepEqual(submitted[0].updates.map(u=>u.topic),['os/desktop']);
  assert.deepEqual(submitted[0].updates[0].input.writes,['mail','sudo']);
  assert.deepEqual(submitted[0].updates[0].input.command,{argv:['false','--help','$(x)',''],cwd:'/mnt/shared',stdinBase64:'ZGF0YQ=='});
});

test('shell journals each command in the same window and preserves cwd until closing its exact instance',async()=>{
  const {session,submitted}=fixture();
  await terminalCommand(session,'shell',[],{},{input:fake(Readable.from(['cd ..\npwd\n'])),out:fake({write:()=>true})});
  const [open,first,second,close]=submitted;
  const {id}=open.updates[0].input.arguments;
  assert.equal(first.updates.at(-1).input.arguments.stream,'sh:7:'+id+':');
  assert.deepEqual(first.updates.at(-1),second.updates.at(-1));
  assert.equal(second.updates[0].input.command.cwd,'/mnt');
  assert.deepEqual(close.updates[0].input.arguments,{id,order:7});
});

test('wrong receipt never prints another command or repeats the operation',async()=>{
  const {session,submitted}=fixture();
  session.query=async()=>({operationId:'someone-else',result:{exitCode:0}});
  await assert.rejects(runLine(session,{cmd:'echo x',cwd:'/mnt/shared',operationId:'unique'}),(/** @type {Error & { operation: { operationId: string } }} */ e)=>e.operation.operationId==='unique'&&/Unexpected/.test(e.message));
  assert.equal(submitted.length,1);
});

test('Nano formatting survives without leaking unsupported terminal controls or their suffixes',()=>{
  assert.equal(displayBytes('\x1b[22;0;0t\x1b(B\x1b[4l\x1b[2J\x1b[Hhi\x1b]0;title\x07'),'\x1b[4l\x1b[2J\x1b[Hhi');
});

test('interactive and piped exec stop parsing flags at the guest program', () => {
  const interactive = parseArgs(['exec', '-it', 'nano', '--help']);
  assert.equal(interactive.flags.tty, true);
  assert.deepEqual(interactive.args, ['nano', '--help']);
  for (const pair of [['-i','-t'], ['-t','-i']]) {
    assert.deepEqual(parseArgs(['exec', ...pair, 'nano', '--help']), interactive);
  }
  const piped = parseArgs(['exec', '-i', 'cat', '-t']);
  assert.equal(piped.flags.stdin, true);
  assert.deepEqual(piped.args, ['cat', '-t']);
});

test('closing a running terminal refuses before writing and preserves a reattach path', async () => {
  const {session, submitted} = fixture();
  session.query = async topic => (topic === 'wm'
    ? {list:[{kind:'terminal', id:'editor', order:8, pid:'nano'}]}
    : {status:'waiting'});
  await assert.rejects(terminalCommand(session, 'shell', [], {close:'editor'}), /shell --attach editor/);
  assert.deepEqual(submitted, []);
});

test('a pipeline requesting a real TTY fails before opening a window', async () => {
  const {session, submitted} = fixture();
  await assert.rejects(terminalCommand(session, 'exec', ['bc'], {tty:true},
    {input:fake(Readable.from([]))}), /exec --stdin/);
  assert.deepEqual(submitted, []);
});

import { deliveryTracker, observeReceipt, receiptState } from '../lib/terminal-delivery.mjs';
import { contextCommand, desktopTarget, lifecycle } from '../lib/desktop-project.mjs';
import { copyFile, shellEditor } from '../lib/terminal-files.mjs';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

async function tempHome(t) {
  const dir=ownedTempDir('desktop-cli-test-');
  const prev=process.env.TENDRIL_DESKTOP_HOME;
  process.env.TENDRIL_DESKTOP_HOME=dir;
  t.after(async()=>{
    if (prev===undefined) delete process.env.TENDRIL_DESKTOP_HOME;
    else process.env.TENDRIL_DESKTOP_HOME=prev;
    await rm(dir,{recursive:true,force:true});
  });
  return dir;
}

test('sync and materialization do not imply publication or observer visibility', async()=>{
  const tracker=deliveryTracker({wait:'synced'});
  /** @type {DeliveryOperation} */
  const op=fake({materialized:async()=>({outcome:/** @type {const} */ ('accepted')}),inspect:async()=>({pending:{queued:true}})});
  await tracker.materialized(op);
  tracker.synced();
  const result=await tracker.finish(op);
  assert.equal(result.local,'accepted');
  assert.equal(result.observed,false);
  assert.equal(result.publication,'pending');
  assert.equal(receiptState({finalized:true}).publication,'finalized');
  assert.equal(receiptState({excluded:true,finalized:true}).publication,'excluded');
});

test('observer must match the scoped operation, fact identity and complete result', async()=>{
  const expected={operationId:'scoped.r',opId:'one',factId:'fact',result:{exitCode:0,stdout:'ok'}};
  const tracker=deliveryTracker({wait:'observed',reader:fake({query:async (_topic,q)=>{
    assert.deepEqual(q,{query:'result',operationId:'scoped.r'});
    return expected;
  }})});
  const result=await tracker.finish(fake({}),expected);
  assert.equal(result.observed,true);
  for(const patch of [{factId:'different'},{opId:'different'},{operationId:'r'},{result:{exitCode:0,stdout:'old'}}])
    await assert.rejects(observeReceipt(fake({query:async()=>({...expected,...patch})}),expected),/differs/);
  await assert.rejects(observeReceipt(fake({query:async()=>null}),expected,AbortSignal.abort()),/abort/i);
});

test('explicit context, project and page selection cannot silently cross targets', async t=>{
  await tempHome(t);
  await contextCommand(['add','local'],{workspace:'/tmp/example',page:'desktop'});
  await contextCommand(['use','local'],{});
  const flags={context:'local'};
  await desktopTarget(flags);
  assert.equal(flags.workspace,'/tmp/example');
  assert.equal(flags.page,'desktop');
  await assert.rejects(desktopTarget({context:'local',url:'https://example.test/'}),/explicit/);
  await assert.rejects(contextCommand(['remove','local'],{}),/active/);
  await assert.rejects(contextCommand(['add','bad'],{url:'https://example.test/?x=1'}),/HTTPS/);
  await assert.rejects(lifecycle('down','../private',{}),/name/);
  assert.equal((await lifecycle('down','empty',{})).running,false);
});

test('binary copy preserves arbitrary bytes and refuses an existing destination',async t=>{
  const dir=await tempHome(t), path=join(dir,'copy');
  const bytes=Buffer.from([0,255,1,128]);
  /** @type {TerminalSession} */
  const s=fake({query:async()=>({base64:bytes.toString('base64')})});
  await copyFile(s,[':/mnt/shared/a',path],{});
  assert.deepEqual(await readFile(path),bytes);
  await writeFile(path,'changed');
  await assert.rejects(copyFile(s,[':/mnt/shared/a',path],{}),{code:'EEXIST'});
  assert.equal(await readFile(path,'utf8'),'changed');
  await assert.rejects(copyFile(s,[path,':/mnt/../a'],{}),/absolute/);
});

test('history follows the application, ignores leading spaces and can be disabled',async t=>{
  await tempHome(t);
  const editor=(applicationId,history)=>shellEditor(fake({applicationId,query:async()=>['nano']}),{history},()=>'/mnt/shared');
  const a=await editor('a');
  await a.record('pwd');
  await a.record(' private');
  assert.deepEqual((await editor('a')).options().history,['pwd']);
  assert.deepEqual((await editor('b')).options().history,[]);
  assert.deepEqual((await editor('a','off')).options().history,[]);
  a.options().completer('nan',(_,value)=>assert.deepEqual(value,[['nano'],'nan']));
});

test('local output skips the sync barrier only on a persistent writer', async()=>{
  for (const wait of ['local','synced']) {
    const {session}=fixture();
    let syncs=0;
    session.caughtUp=async()=>{syncs++;};
    const result=await runLine(session,{argv:['pwd'],cwd:'/mnt/shared'},undefined,{wait});
    assert.equal(result.delivery.local,'accepted');
    assert.equal(syncs,wait==='local'?0:1);
    assert.equal(result.delivery.observed,false);
  }
});

test('a project stop request matches only the intended host across the JSON file boundary', async t=>{
  const {stopRequested}=await import('../lib/desktop-project.mjs');
  const dir=await tempHome(t);
  assert.equal(await stopRequested(dir,123),false);
  await writeFile(join(dir,'stop'),'123\n');
  assert.equal(await stopRequested(dir,123),true);
  assert.equal(await stopRequested(dir,124),false);
});

test('retry and operation reject a fresh URL guest before attaching or resubmitting',async t=>{
  const {main}=await import('../lib/cli.mjs');
  await tempHome(t);
  await contextCommand(['add','visitor'],{url:'https://example.test/desktop/'});
  for (const command of ['retry','operation']) {
    await assert.rejects(main([command,'existing','--context','visitor']),/original workspace/);
  }
});

import { commandJob } from '../lib/terminal-job.mjs';
import { EventEmitter } from 'node:events';

test('interactive display previews pure input before materialization, suppresses effects and restores refused input',async()=>{
  for (const mode of ['pure','effect','refused']) {
    const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
    let screen='', accepted=false, before;
    const out=Object.assign(new EventEmitter(),{isTTY:true,write:s=>{screen+=s;return true;}});
    const p={pid:'p',status:'waiting',incarnation:'a',stdout:'start'};
    const procTopic='proc-tree/root';
    const session={
      query:async topic=>{assert.equal(topic,procTopic);return accepted?{...p,stdout:'startnext',status:'exited',exitCode:0}:p;},
      simulate:async(/** @type {object} */ spec)=>({outcomes:present(/** @type {Spec} */ (spec).updates).map(()=>({outcome:/** @type {const} */ ('accepted')})),states:{[procTopic]:{
        procs:{p:{...p,stdout:'startnext',checkpointRoot:'new'}},
        driveOutput:mode==='effect'?{commands:[{}]}:null,
      }}}),
      submit:async spec=>{
        assert.equal(spec.updates[0].topic,procTopic);
        if(mode==='effect') assert.equal(spec.updates.at(-1).input.arguments.topic,procTopic);
        before=screen;
        assert.equal(spec.updates.length,mode==='effect'?2:1);
        return {materialized:async()=>{accepted=mode!=='refused';return {outcome:/** @type {'accepted' | 'rejected'} */ (accepted?'accepted':'rejected')};}};
      },
    };
    const job=commandJob(fake({session,win:{pid:'p',procTopic},input,out,onReady:()=>input.emit('data','x')}));
    if (mode==='refused') {
      await assert.rejects(job,/refused/);
      assert.ok(screen.lastIndexOf('start')>screen.indexOf('next'));
    } else {
      assert.equal((await job).exitCode,0);
      assert.equal(screen.match(/next/g)?.length,1);
    }
    assert.equal(before,mode==='effect'?'start':'startnext');
  }
});

test('following a job catches a change during its read and releases its subscription',async()=>{
  let listener, reads=0, text='';
  /** @type {TerminalSession} */
  const session=fake({
    onChange:fn=>{listener=fn;return ()=>{listener=null;};},
    query:async()=>{
      if (++reads===1) {
        assert.equal(typeof listener,'function');
        listener({changedTopics:['procs']});
        return {status:'waiting',stdout:'a'};
      }
      return {status:'exited',stdout:'ab'};
    },
  });
  await terminalCommand(session,'logs',['p'],{follow:true},{out:fake({write:s=>{text+=s;return true;}})});
  assert.equal(text,'ab');
  assert.equal(listener,null);
});

/** A process that prints on: from the point where its record keeps only the end of its output, with the whole length. @param {number} count */
function longPrinter(count) {
  const kept=400, lines=(/** @type {number} */ n)=>Array.from({length:n},(_,i)=>`line ${i}\r\n`).join('');
  let step=0;
  return {all:lines(count*9), next(){
    step=Math.min(step+1,count);
    const all=lines(step*9), cut=all.length>kept;
    return {pid:'p',step,incarnation:1,status:step===count?'exited':'waiting',waitReason:'timer',exitCode:0,
      stdout:all.slice(-kept),...(cut?{stdoutBytes:all.length}:{})};
  }};
}
test('a job and its log print a long output once, also when the record keeps only its end',async()=>{
  const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
  let screen='', job=longPrinter(12);
  const out=Object.assign(new EventEmitter(),{isTTY:true,write:s=>{screen+=s;return true;}});
  const session=()=>{
    let moved;
    return /** @type {TerminalSession} */ (fake({onChange:fn=>{moved=fn;return ()=>{moved=null;};},
      query:async topic=>{setImmediate(()=>moved?.({changedTopics:[topic]}));return job.next();}}));
  };
  await commandJob(fake({session:session(),win:{pid:'p'},input,out}));
  assert.equal(screen.slice(0,job.all.length),job.all);
  assert.ok(!screen.slice(job.all.length).includes('line'));

  // Joined late, the log says that the start is gone, and then goes on
  job=longPrinter(12);
  for(let i=0;i<9;i++) job.next();
  let text='';
  await terminalCommand(session(),'logs',['p'],{follow:true},{out:fake({write:s=>{text+=s;return true;}})});
  assert.ok(text.startsWith('… earlier output not kept'));
  assert.equal(text.split('not kept').length,2);
  assert.ok(text.endsWith(job.all.slice(-500)));

  job=longPrinter(12);
  for(let i=0;i<9;i++) job.next();
  const frames=[];
  await terminalCommand(session(),'logs',['p'],{follow:true,json:true},{out:fake({write:s=>{frames.push(JSON.parse(String(s)));return true;}})});
  assert.deepEqual(frames.map(f=>f.missing??false),[true,false,false]);
  assert.ok(job.all.endsWith(frames.map(f=>f.stdout).join('')));
});

test('publication follows signer status and rejects a refusal even without excluded',async()=>{
  assert.equal(receiptState({status:'provisional',pending:null}).publication,'pending');
  assert.equal(receiptState({status:'accepted'}).publication,'accepted');
  let reads=0;
  /** @type {DeliveryOperation} */
  const op=fake({inspect:async()=>({status:++reads===1?'provisional':'accepted'})});
  const result=await deliveryTracker({wait:'accepted'}).finish(op);
  assert.equal(result.publication,'accepted');
  assert.equal(reads,2);
  await assert.rejects(deliveryTracker({wait:'synced'}).finish(fake({inspect:async()=>({status:'refused',excluded:false})})),/refused/);
  await assert.rejects(deliveryTracker({wait:'finalized'}).finish(fake({
    finalized:async()=>({outcome:/** @type {const} */ ('rejected'),rejectionCode:'late'}),
  })),/late/);
});

test('benchmark requires an explicit running local project even with a selected remote context',async t=>{
  const {main}=await import('../lib/cli.mjs');
  await tempHome(t);
  await contextCommand(['add','visitor'],{url:'https://example.test/desktop/'});
  await contextCommand(['use','visitor'],{});
  await assert.rejects(main(['bench']),/Invalid arguments/);
  await assert.rejects(main(['bench','visitor']),/tendril up visitor/);
  await assert.rejects(main(['bench','demo','--url','https://example.test/']),/does not accept/);
  await assert.rejects(main(['exec','--wait','retained','pwd']),/Use --wait local, synced, accepted, finalized or observed/);
  for (const args of [['command','post','{}'],['command-batch','[]'],['retry','one']])
    await assert.rejects(main([...args,'--wait','retained']),/Use --wait materialized or finalized/);
});

test('observer reads during writer sync while preserving both checks and separate setup costs',async()=>{
  const {session}=fixture();
  const barrier=Promise.withResolvers();
  session.caughtUp=()=>barrier.promise;
  const query=session.query;
  session.query=async (...args)=>({...(/** @type {object} */ (await query(...args))),opId:'a',factId:'b'});
  /** @type {ReceiptReader} */
  const reader=fake({query:async(/** @type {string} */ topic,/** @type {unknown} */ input)=>{barrier.resolve();return session.query(topic,/** @type {Record<string, unknown>} */ (input));}});
  const result=await runLine(session,{argv:['pwd'],cwd:'/mnt/shared'},undefined,
    {reader,wait:'observed',attachMs:7,readerSetupMs:11});
  assert.equal(result.delivery.observed,true);
  assert.ok(Number.isInteger(result.delivery.syncMs));
  assert.equal(result.delivery.attachMs,7);
  assert.equal(result.delivery.readerSetupMs,11);
});

test('observed shell reuses a reader and prints each local result before its receipt is observed',async()=>{
  const {session}=fixture();
  const original=session.query;
  session.query=async(topic,q)=>{
    const row=await original(topic,q);
    return topic==='os/desktop'?{.../** @type {object} */ (row),factId:'f',opId:'o'}:row;
  };
  let output='',progress='',seen=0;
  /** @type {ReceiptReader} */
  const reader=fake({query:async(/** @type {string} */ topic,/** @type {unknown} */ input)=>{
    assert.equal(output.trim().split('\n').filter(Boolean).length,++seen);
    return session.query(topic,/** @type {Record<string, unknown>} */ (input));
  }});
  await terminalCommand(session,'shell',[],{wait:'observed',timings:true},{
    input:fake(Readable.from(['pwd\npwd\n'])),out:fake({write:s=>{output+=s;return true;}}),err:fake({write:s=>{progress+=s;return true;}}),reader,
  });
  assert.equal(seen,2);
  assert.equal(output,'/mnt/shared\n/mnt/shared\n');
  assert.equal(progress.match(/independent reader matched/g)?.length,2);
});

test('cooked REPL echoes and edits locally until Enter, with no simulation or submission while typing',async()=>{
  for (const detach of [false,true]) {
    const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
    let screen='',sent=false;
    const out=Object.assign(new EventEmitter(),{isTTY:true,write:s=>{screen+=s;return true;}});
    const p={pid:'p',status:'waiting',waitReason:'stdin',tty:{echo:true},incarnation:1,step:1,stdout:'>>> ',lastInput:'base'};
    const calls=[];
    const session={
      query:async()=>sent?{...p,stdout:'>>> 4+2\r\n6\r\n',status:'exited',exitCode:0}:p,
      simulate:async spec=>{calls.push(spec.updates[0].input.arguments);return {outcomes:[{outcome:/** @type {const} */ ('accepted')}]};},
      submit:async()=>({materialized:async()=>{sent=true;return {outcome:/** @type {const} */ ('accepted')};}}),
    };
    const ready=Promise.withResolvers();
    const job=commandJob(fake({session,win:{pid:'p'},input,out,onReady:ready.resolve}));
    await ready.promise;
    for(const key of ['4','+3\x7f','2']){
      input.emit('data',key);
      await new Promise(resolve=>setImmediate(resolve));
    }
    const before=screen;
    input.emit('data',detach?'\x1d':'\r');
    await job;
    assert.equal(before,'>>> 4+2');
    assert.equal(calls.length,detach?0:1);
    if(!detach){
      assert.equal(calls[0].data,'4+2\r');
      assert.equal(calls[0].inputAfter,'base');
      assert.equal(screen.match(/4\+2/g)?.length,1);
    }
  }
});

test('a cooked line follows its original prompt through simulation and publication without a capability query',async()=>{
  for (const mode of ['accepted','moved']) {
    const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
    const out=Object.assign(new EventEmitter(),{isTTY:true,write(){return true;}});
    const proc={pid:'p',status:'waiting',waitReason:'stdin',tty:{echo:true},incarnation:3,step:5,
      stdout:'>>> ',lastInput:'base',stateRoot:'a'.repeat(64)};
    let done=false, probes=0, preview, publication;
    const session={
      query:async(_,q)=>{
        if(q.query==='describe'){ probes++; throw Error('unexpected probe'); }
        return done?{...proc,status:'exited',exitCode:0}:proc;
      },
      simulate:async spec=>{preview=spec;return {outcomes:[{outcome:/** @type {const} */ ('accepted')}]};},
      submit:async spec=>{
        publication=spec;
        return {materialized:async()=>{done=true;return mode==='moved'
          ?{outcome:/** @type {const} */ ('rejected'),rejectionCode:'proc:state_moved'}:{outcome:/** @type {const} */ ('accepted')};}};
      },
    };
    const ready=Promise.withResolvers();
    const job=commandJob(fake({session,win:{pid:'p'},input,out,onReady:ready.resolve}));
    await ready.promise;
    input.emit('data','42');
    await new Promise(resolve=>setImmediate(resolve));
    input.emit('data','\r');
    if(mode==='moved') await assert.rejects(job,/shared prompt changed/i);
    else assert.equal((await job).exitCode,0);
    const args=publication.updates[0].input.arguments;
    assert.deepEqual(args.expectedProcess,{stateRoot:proc.stateRoot,incarnation:3});
    assert.equal(args.inputAfter,'base');
    assert.equal(probes,0);
    assert.deepEqual(preview.updates,publication.updates);
    assert.equal(preview.operationId,publication.operationId);
  }
});

test('shared CLI launches Python without a describe round trip, and keeps the files its start writes',async()=>{
  const session={
    simulate:async(/** @type {Spec} */ spec)=>({outcomes:present(spec.updates).map(()=>({outcome:'accepted'})),states:{[present(spec.updates)[1].topic]:{procs:{},driveOutput:{commands:[{command:'writeFile'}]}}}}),
    extensions:{call:async()=>({guests:{who:'anyone',topics:null}})},
    query:async(_topic,q)=>{assert.equal(q.query,'get');return null;},
    submit:async(/** @type {object} */ spec)=>{
      const updates=present(/** @type {Spec} */ (spec).updates);
      assert.deepEqual(updates.map(u=>u.command),['exec','applyFrom','openWindow','applyFrom']);
      assert.deepEqual([updates[3].topic,updates[3].input.arguments],['vfs',{topic:updates[1].topic}]);
      assert.deepEqual(updates[1].input.arguments,{topic:'os/desktop',useTemplate:true});
      assert.equal(updates[0].input.pid,updates[2].input.arguments.pid);
      assert.equal(updates[0].input.permissions.deliver,'anyone');
      return {materialized:async()=>({outcome:/** @type {const} */ ('accepted')})};
    },
  };
  await commandJob(fake({session,win:{id:'terminal',title:'Python'},argv:['python'],cwd:'/mnt/shared',input:{},out:{}}));
});

test('raw editor echoes during publication, batches edits and drops queued input on refusal',async()=>{
  for (const refused of [false,true]) {
    const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
    let screen='';
    const out=Object.assign(new EventEmitter(),{isTTY:true,columns:80,rows:24,write:s=>{screen+=s;return true;}});
    let proc={pid:'p',argv:['nano'],status:'waiting',waitReason:'stdin',tty:{raw:true,echo:false,cols:80,rows:24},
      incarnation:1,step:1,lastInput:'base',stateRoot:'a'.repeat(64),
      stdout:'\x1b[?1049h\x1b[H GNU nano 9.3\x1b[24;1H^X Exit\x1b[2;1H'};
    const ready=Promise.withResolvers(),pending=Promise.withResolvers(),release=Promise.withResolvers(),calls=[];
    const session={
      query:async()=>proc,
      simulate:async()=>({outcomes:[{outcome:/** @type {const} */ ('accepted')}]}),
      submit:async spec=>({materialized:async()=>{
        calls.push(spec.updates[0].input.arguments);
        pending.resolve();
        await release.promise;
        if(refused)return {outcome:/** @type {const} */ ('rejected'),rejectionCode:'proc:state_moved'};
        proc={...proc,step:proc.step+1,stdout:proc.stdout+calls.at(-1).data,lastInput:'next',
          status:calls.length===1?'waiting':'exited',exitCode:0};
        return {outcome:/** @type {const} */ ('accepted')};
      }}),
    };
    const job=commandJob(fake({session,win:{pid:'p'},input,out,onReady:ready.resolve}));
    await ready.promise;
    input.emit('data','a');
    input.emit('data','b');
    const before=screen;
    await pending.promise;
    input.emit('data','c');
    const during=screen;
    input.emit('data','\r');
    release.resolve();
    if(refused) await assert.rejects(job,/shared prompt changed/i);
    else await job;
    assert.ok(before.endsWith('b'));
    assert.ok(during.endsWith('c'));
    assert.deepEqual(calls.map(c=>c.data),refused?['ab']:['ab','c\r']);
    assert.equal(calls[0].expectedProcess.stateRoot,proc.stateRoot);
    if(!refused) assert.equal(calls[1].inputAfter,'next');
  }
});

/** A process that reads 40 KB a step of what it was given, and takes at most 48 KB before that. */
function slowReader() {
  let read='', inbox='', step=1, computing=0;
  const taken=/** @type {number[]} */ ([]), root='cas:sha256-'+'c'.repeat(64);
  const proc=()=>({pid:'p',argv:['reader'],status:read.endsWith('END')?'exited':inbox||computing?'yielded':'waiting',waitReason:'stdin',exitCode:0,tty:{raw:true,echo:false,cols:80,rows:24},
    incarnation:1,step,checkpointRoot:root+step,stateRoot:'state'+step,stdout:'',inbox:inbox?[{kind:'stdin',data:inbox}]:[],lastInput:'in'+taken.length,
    pendingContinuation:{incarnation:1,checkpointRoot:root+step,stepId:'s'+step}});
  const refusal=(/** @type {any} */ {command,input})=>command==='deliver' && inbox.length+input.arguments.data.length>48*1024?'proc:inbox_full':null;
  const session={
    query:async()=>proc(),
    simulate:async(/** @type {any} */ {updates})=>({outcomes:updates.map(refusal).map((/** @type {string | null} */ reason)=>reason?{outcome:'rejected',reason}:{outcome:'accepted'})}),
    submit:async(/** @type {any} */ {updates})=>({materialized:async()=>{
      const [{command,input}]=updates;
      if (command==='deliver') { taken.push(input.arguments.data.length); inbox+=input.arguments.data; }
      else { read+=inbox.slice(0,40*1024); inbox=inbox.slice(40*1024); if (computing) computing--; }
      step++;
      return {outcome:/** @type {const} */ ('accepted'),outcomes:updates.map(()=>({outcome:'accepted'}))};
    }}),
  };
  return {session,taken,get read(){return read;},get step(){return step;},compute(/** @type {number} */ steps){computing=steps;}};
}
const terminalPair=()=>{
  const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
  const seen={screen:''};
  const out=Object.assign(new EventEmitter(),{isTTY:true,columns:80,rows:24,write:(/** @type {string | Uint8Array} */ s)=>{seen.screen+=String(s);return true;}});
  return {input,out,seen};
};

test('a paste of any length arrives whole and in order, with what is typed meanwhile behind it',async()=>{
  const {input,out}=terminalPair(), reader=slowReader();
  const paste=Array.from({length:20_000},(_,i)=>`line ${i}\n`).join('');
  await commandJob(fake({session:fake(reader.session),win:{pid:'p'},input:fake(input),out:fake(out),onReady:()=>{
    input.emit('data',paste);
    setTimeout(()=>input.emit('data','typed '),20);
    setTimeout(()=>input.emit('data','END'),40);
  }}));
  assert.equal(reader.read,paste+'typed END');
  assert.ok(reader.taken.length>4 && Math.max(...reader.taken)<=48*1024);
});

test('a program that computes without any output pauses, and Enter keeps it running',async()=>{
  const {input,out,seen}=terminalPair(), reader=slowReader(), pause=/without any output\. So far it took (\d+) steps/gu;
  reader.compute(25);
  const at=/** @type {number[]} */ ([]);
  const write=out.write;
  out.write=s=>{ if (/without any output/u.test(String(s))) { at.push(reader.step); setTimeout(()=>input.emit('data','\r'),30); } return write(s); };
  const job=commandJob(fake({session:fake(reader.session),win:{pid:'p'},input:fake(input),out:fake(out),silentSteps:10}));
  while (reader.step<26) await new Promise(resolve=>setTimeout(resolve,5));
  input.emit('data','END');
  assert.equal((await job).exitCode,0);
  assert.deepEqual(at,[11,21],'it stood still each time until told to go on');
  assert.deepEqual([...seen.screen.matchAll(pause)].map(m=>m[1]),['10','20'],'what it took so far, not since the last answer');
  assert.equal(reader.read,'END','the Enter that answers is not input');
});

test('Nano offers local exit and destination choices, cancellation sends no answer',async()=>{
  const input=Object.assign(new EventEmitter(),{isTTY:true,setRawMode(){return this;},pause(){return this;},resume(){return this;}});
  let screen='';
  const out=Object.assign(new EventEmitter(),{isTTY:true,columns:80,rows:24,write:s=>{screen+=s;return true;}});
  const proc={pid:'p',argv:['nano'],status:'waiting',waitReason:'stdin',tty:{raw:true,echo:false},
    stdout:'\x1b[?1049h\x1b[H GNU nano 9.3   notes.txt  Modified\x1b[24;1H^X Exit\x1b[2;1H'};
  const ready=Promise.withResolvers();
  const job=commandJob(fake({session:{query:async()=>proc},win:{pid:'p'},input,out,onReady:ready.resolve}));
  await ready.promise;
  input.emit('data','\x18');
  const question=screen;
  input.emit('data','y');
  const destination=screen;
  input.emit('data','\x03');
  input.emit('data','\x1d');
  await job;
  assert.match(question,/Save modified buffer\?/);
  assert.match(destination,/Write to File: notes.txt/);
});

import { recoveryStore } from '../lib/terminal-pending.mjs';
import { PassThrough } from 'node:stream';
import { stat } from 'node:fs/promises';

function pendingShell(/** @type {{ flags?: Record<string, string | boolean>, cmd?: string, job?: typeof commandJob, signal?: AbortSignal }} */ {flags={},cmd='shell',job,signal}={}) {
  const {session,submitted}=fixture();
  session.applicationId='test-application';
  const query=session.query;
  session.query=async(topic,q)=>(q.query==='jobs'?['nano']:query(topic,q));
  const input=Object.assign(new PassThrough(),{isTTY:true,setRawMode(){return this;}});
  const ready=Promise.withResolvers(), pending=Promise.withResolvers(), completion=Promise.withResolvers();
  let output='',errors='';
  const out=Object.assign(new EventEmitter(),{isTTY:true,columns:80,write(bytes) {
    output+=bytes;
    if (output.includes('$ ')) ready.resolve();
    if (output.includes('[pending]')) pending.resolve();
    return true;
  }});
  const err={write(bytes){errors+=bytes;return true;}};
  const submission={operationId:'term.save1',updates:[{command:'interact',input:{arguments:{steps:[{data:'draft\x18y\r'}]}}}]};
  const run=terminalCommand(session,cmd,cmd==='shell'?[]:['nano'],flags,{input: fake(input),out: fake(out),err: fake(err),signal,
    job:job??(async({onPending,win})=>{
      const accepted=onPending({win,pid:'p',submission,operationId:submission.operationId,done:completion.promise});
      assert.equal(accepted,true);
      return {pending:true,exitCode:0};
    })});
  const send=async()=>{await Promise.race([ready.promise,run]);input.write('nano hello.txt\r');};
  return {input,session,submission,submitted,run,completion,output:()=>output,errors:()=>errors,send,
    start:async()=>{await send();await Promise.race([pending.promise,run]);}};
}

test('guarded exit hands off a durable scoped record and fences follow-up commands until local confirmation',async t=>{
  await tempHome(t);
  const h=pendingShell();
  await h.start();
  const store=recoveryStore(h.session);
  const [record]=await store.list();
  assert.match(h.errors(),/Pending term.save1/);
  const saved=JSON.parse(await readFile(record.file,'utf8'));
  assert.equal(saved.scopedId,'scoped.term.save1');
  assert.equal(saved.pid,'p');
  assert.deepEqual(saved.submission,h.submission);
  if (process.platform!=='win32') assert.equal((await stat(record.file)).mode&0o777,0o600);
  h.input.write('pwd\rexit\r');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.submitted.length,1);
  h.completion.resolve();
  assert.equal(await h.run,0);
  assert.match(h.errors(),/confirmed locally.*publication unconfirmed/);
  assert.deepEqual(h.submitted.map(s=>s.updates[0].command),['openWindow','run','closeWindow']);
  assert.deepEqual(await store.list(),[]);
});

test('refused foreground operation closes input, keeps the window and original request and never replays',async t=>{
  await tempHome(t);
  const h=pendingShell({flags:{project:'fixture'}});
  await h.start();
  h.input.write('rm hello.txt\r');
  h.completion.reject(Error('proc:state_moved'));
  await assert.rejects(h.run,(/** @type {Error & { operation: { operationId: string } }} */ e)=>e.operation.operationId==='term.save1' &&
    /proc:state_moved.*inspect --project fixture --operation term.save1.*shell --project fixture --attach cli-/.test(e.message));
  assert.equal(h.submitted.length,1);
  const [record]=await recoveryStore(h.session).list();
  assert.deepEqual(JSON.parse(await readFile(record.file,'utf8')).submission,h.submission);
  assert.deepEqual(await recoveryStore({...h.session,scopeOperationId:id=>'other.'+id}).list(),[]);
  const next=pendingShell();
  next.input.end('exit\r');
  await next.run;
  assert.match(next.errors(),/Unconfirmed foreground operation.*term.save1/);
  assert.deepEqual(next.submitted.map(s=>s.updates[0].command),['openWindow','closeWindow']);
});

test('direct interactive exec, disabled history and explicit wait retain foreground ownership',async t=>{
  await tempHome(t);
  for (const flags of [{tty:true},{wait:'local'},{history:'off'}]) {
    const h=pendingShell({flags,cmd:flags.tty?'exec':'shell',job:async({onPending})=>{
      assert.equal(onPending,undefined);
      return {detached:true};
    }});
    if (!flags.tty) await h.send();
    assert.equal(await h.run,0);
    assert.deepEqual(await recoveryStore(h.session).list(),[]);
  }
});

test('confirmed foreground exit preserves a partially typed shell command and editing cursor',async t=>{
  await tempHome(t);
  const prevTerm = process.env.TERM;
  if (!prevTerm || prevTerm === 'dumb') {
    process.env.TERM = 'xterm-256color';
    t.after(() => { if (prevTerm === undefined) delete process.env.TERM; else process.env.TERM = prevTerm; });
  }
  const h=pendingShell();
  await h.start();
  h.input.write('pd\x1b[D');
  h.completion.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(h.output(),/confirmed locally.*publication unconfirmed/);
  h.input.write('w\rexit\r');
  assert.equal(await h.run,0);
  assert.equal(h.submitted[1].updates[0].input.command.cmd,'pwd');
});

test('shell EOF waits, while an interrupted handoff retains the record and window',async t=>{
  await tempHome(t);
  const controller=new AbortController();
  const h=pendingShell({signal:controller.signal});
  await h.start();
  h.input.end();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.submitted.length,1);
  controller.abort(Error('connection interrupted'));
  await assert.rejects(h.run,/connection interrupted.*inspect.*term.save1/);
  h.completion.resolve();
  assert.equal((await recoveryStore(h.session).list()).length,1);
  assert.equal(h.submitted.length,1);
});

test('Ctrl-C cancels a held shell command without abandoning its foreground operation',async t=>{
  await tempHome(t);
  const h=pendingShell();
  await h.start();
  h.input.write('rm hello.txt\r\x03');
  h.completion.resolve();
  assert.equal(await h.run,0);
  assert.match(h.errors(),/Queued commands cancelled/);
  assert.deepEqual(h.submitted.map(s=>s.updates[0].command),['openWindow','closeWindow']);
});

test('actual CLI Nano save stores guarded input before submitting and waits for a verified exit',async t=>{
  await tempHome(t);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  const h=pendingShell({job:options=>commandJob({...options,onReady(){options.onReady();started.resolve();}})});
  const {session}=h;
  const query=session.query, submit=session.submit;
  session.simulate=async spec=>({outcomes:/** @type {readonly unknown[]} */ (spec.updates).map(()=>({outcome:'accepted'})),states:{}});
  const base={argv:['nano','hello.txt'],incarnation:1,step:1,status:'waiting',waitReason:'stdin',
    stateRoot:'a'.repeat(64),fileGuard:{path:'/shared/hello.txt'},tty:{raw:true,echo:false,cols:80,rows:24},
    stdout:'\x1b[?1049h\x1b[H GNU nano 9.3   hello.txt\x1b[24;1H^X Exit\x1b[2;1H'};
  let exited=false, saved;
  session.grants=()=>[];
  session.query=async(topic,q)=>(!topic.startsWith('proc-tree/term-')?query(topic,q):
    exited?{...base,status:'exited',exitCode:0}:base);
  session.submit=async spec=>{
    if (/** @type {{ command: string }} */ (/** @type {object} */ (spec.updates[0])).command!=='interact') return submit(spec);
    const [record]=await recoveryStore(session).list();
    saved=JSON.parse(await readFile(record.file,'utf8'));
    assert.equal(saved.operationId,spec.operationId);
    assert.deepEqual(saved.submission,JSON.parse(JSON.stringify(spec)));
    await release.promise;
    exited=true;
    return submit(spec);
  };
  await h.send();
  await Promise.race([h.run,started.promise]);
  h.input.write('edit');
  h.input.write('\x18y\r');
  assert.match(h.output(),/Saving and closing/);
  await Promise.race([h.run,new Promise(resolve=>setImmediate(resolve))]);
  assert.match(h.errors(),/Pending term\./);
  h.input.write('pwd\rexit\r');
  release.resolve();
  assert.equal(await h.run,0);
  assert.deepEqual(h.submitted.map(s=>s.updates[0].command),['openWindow','exec','interact','run','closeWindow']);
  assert.equal(saved.submission.updates[0].input.arguments.steps.map(step=>step.data).join(''),'edit\x18y\r');
  assert.deepEqual(await recoveryStore(session).list(),[]);
});

test('unavailable private storage declines the handoff so the foreground job keeps ownership',async t=>{
  const dir=await tempHome(t);
  await writeFile(join(dir,'pending'),'occupied');
  const h=pendingShell({job:async({onPending,win})=>{
    const submission={operationId:'term.fallback',updates:[]};
    assert.equal(onPending({operationId:submission.operationId,submission,win,pid:'p',done:Promise.resolve()}),false);
    return {detached:true};
  }});
  await h.send();
  assert.equal(await h.run,0);
  assert.doesNotMatch(h.output(),/\[pending\]/);
  assert.equal(await readFile(join(dir,'pending'),'utf8'),'occupied');
});

test('ps qualifies duplicate PIDs and logs reads exactly the named tree', async () => {
  const calls=[];
  // a partial session: what `ps` and `logs` read
  const session={readView:async()=>({...session,release(){},topics:['proc-tree/a','proc-tree/b']}),query:async(topic,q)=>{
    calls.push(topic);
    if(topic==='wm') return {list:['a','a','b'].map((root,i)=>({
      id:'win-'+i,kind:'terminal',pid:'child',procTopic:'proc-tree/'+root,
    }))};
    if(q.query==='tree') return [{pid:'child',status:'waiting'}];
    assert.equal(q.arguments.pid,'child');
    return {pid:'child',status:'exited',stdout:topic,fuelUsed:'12',halt:{maxFuel:500}};
  }};
  let text='';
  const out={write:s=>{text+=s;return true;}};
  await terminalCommand(/** @type {TerminalSession} */ (/** @type {unknown} */ (session)),'ps',[],{json:true},{out: fake(out)});
  assert.deepEqual(JSON.parse(text).processes.map(p=>p.pid),['a/child','b/child']);
  assert.equal(calls.filter(t=>t==='proc-tree/a').length,1);
  text='';
  await terminalCommand(/** @type {TerminalSession} */ (/** @type {unknown} */ (session)),'logs',['b/child'],{},{out: fake(out)});
  assert.equal(text,'proc-tree/b');
  // A process record keeps its fuel limit in its halt policy
  text='';
  await terminalCommand(/** @type {TerminalSession} */ (/** @type {unknown} */ (session)),'inspect',['b/child'],{},{out: fake(out)});
  assert.deepEqual([JSON.parse(text).fuelUsed,JSON.parse(text).maxFuel],['12',500]);
  await assert.rejects(terminalCommand(/** @type {TerminalSession} */ (/** @type {unknown} */ (session)),'logs',['a/b/child'],{},{out: fake(out)}),/ROOT\/PID/);
});
