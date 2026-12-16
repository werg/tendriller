import { topicWake } from './terminal-delivery.mjs';
import { guestsOf } from '../../../docs/tutorial/shared/helpers/local-sandbox.mjs';
import { StringDecoder } from 'node:string_decoder';
import { processWake } from '../../../docs/tutorial/shared/helpers/process-scheduler.mjs';
import { expectedProcess, roomProcessPermissions } from '../../../docs/tutorial/shared/helpers/proc-operation.mjs';

const update = (topic,command,args) => ({topic,command,input:{command,arguments:args}});
const bounds = (value,min,fallback) => Math.min(512,Math.max(min,value || fallback));
const finished = proc => ['exited','killed'].includes(proc.status);

// The remote process controls its display. Allow text, cursor movement,
// erasure and styling, never arbitrary host terminal control strings.
export function displayBytes(text) {
  return text.replace(/\x1b\](?:[^\x07\x1b]*)(?:\x07|\x1b\\|$)|\x1b\([AB0]|\x1b\[[\d;]*t/gu,'')
    .replace(/\x1b\[(?:[0-9;]*[ABCDGHJKLMPSTXdfhlmrsu]|\?(?:1|7|12|25|47|1049|2004)[hl])|\x1b[78=>]|[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu,
    token=>token.length>1?token:'');
}

function jobError(reason) {
  return Error(['proc:state_moved','proc:input_moved'].includes(reason)
    ? 'The shared prompt changed. Reattach and check the new prompt before retrying. ('+reason+')'
    : reason);
}

export async function commandJob({session,win,argv,cwd,input,out,signal,onReady}) {
  const pid=argv ? 'term-'+crypto.randomUUID().slice(0,12) : win.pid;
  const get=()=>session.query('procs',{query:'get',arguments:{pid}});
  const size=()=>({cols:bounds(out.columns,20,80),rows:bounds(out.rows,5,24)});
  let previous='', speculative=false;
  function paint(text) {
    if (text===previous) return;
    const append=text.startsWith(previous);
    if (speculative && !append) out.write('\x1b[2J\x1b[H');
    out.write(displayBytes(append?text.slice(previous.length):text));
    previous=text;
  }
  async function send(updates,preview=false) {
    signal?.throwIfAborted();
    const spec={domain:'os',operationId:'term.'+crypto.randomUUID(),authorTimeMs:Date.now(),updates};
    let frame;
    if (preview) {
      const result=await session.simulate(spec);
      if (result.outcomes?.length!==updates.length || result.outcomes.some(o=>o.outcome!=='accepted'))
        throw jobError(result.outcomes?.find(o=>o.reason)?.reason ?? 'Process input refused.');
      const state=result.states?.procs, next=state?.procs?.[pid];
      if (state?.driveOutput?.commands?.length)
        spec.updates=[...updates,update('vfs','applyFrom',{topic:'procs'})];
      else if (updates[0].command==='deliver' && next?.checkpointRoot && next.incarnation===proc.incarnation &&
          next.status==='waiting' && !state.staged && !next.httpRequest && !next.frame?.request &&
          typeof next.stdout==='string' && next.stdout.startsWith(previous)) frame=next.stdout;
    }
    signal?.throwIfAborted();
    if (frame && frame!==previous) { paint(frame); speculative=true; }
    try {
      const op=await session.submit({...spec,attest:true});
      const done=await op.materialized();
      if (done.outcome!=='accepted') throw jobError(done.rejectionCode ?? 'Job refused.');
    } catch (e) { throw Object.assign(e,{operation:{operationId:spec.operationId}}); }
  }
  if (argv) {
    const guests=typeof session.grants==='function' ? guestsOf(session) : (await session.extensions.call('admission.state',[])).guests;
    const topic='os/desktop';
    await send([{topic,command:'exec',input:{command:{argv,cwd},pid,tty:size(),permissions:roomProcessPermissions(guests)}},
      update('procs','applyFrom',{topic}),update('wm','openWindow',{id:win.id,title:win.title,kind:'terminal',pid,appName:argv[0].slice(0,64)})]);
  }
  let proc=await get();
  if (!proc || !argv && finished(proc)) return {exitCode:0};
  if (!input.isTTY || !out.isTTY) throw Error('A running job requires an interactive terminal.');
  let queued='', resized=false, detached=false, line='', basis;
  let guardSupport;
  function beginLine() {
    basis=proc;
    // Probe once while typing. Old bindings return no capability flag.
    guardSupport??=session.query('procs',{query:'describe',arguments:{}})
      .then(info=>info?.supportsExpectedProcess===true).catch(()=>false);
  }
  const samePrompt=()=>proc && proc.stateRoot===basis.stateRoot && proc.incarnation===basis.incarnation && proc.step===basis.step &&
    proc.lastInput===basis.lastInput && proc.stdout===basis.stdout && proc.tty?.echo && !proc.tty.raw &&
    proc.status==='waiting' && proc.waitReason==='stdin';
  const changes=topicWake(session,'procs',signal);
  const decoder=new StringDecoder('utf8');
  function receive(data) {
    const text=typeof data==='string'?data:decoder.write(data);
    if (text.includes('\x1d')) detached=true;
    else queued+=text;
    changes.notify();
  }
  function resize(){resized=true;changes.notify();}
  function detach(){detached=true;changes.notify();}
  const raw=input.isRaw;
  input.setRawMode(true);
  input.on('data',receive).once('end',detach);
  out.on('resize',resize);
  signal?.addEventListener('abort',detach);
  input.resume();
  onReady?.();
  try {
    while (proc && !detached && !signal?.aborted) {
      if (line && !samePrompt()) throw Error('The shared prompt changed. The unfinished line was not sent. Reattach to check the new prompt.');
      if (!line) {
        paint(proc.stdout??'');
        speculative=false;
      }
      if (finished(proc)) return {exitCode:proc.exitCode??1};
      const wake=processWake(proc,Date.now());
      if (wake?.args) await send([update('procs','step',wake.args)],true);
      else if (resized && !line) {
        resized=false;
        await send([update('procs','resize',{pid,...size(),step:true})],true);
      } else if (queued) {
        const keys=queued;
        queued='';
        // Only a blocking cooked line with echo enabled belongs to the local
        // editor. Forward raw apps, hidden input and control sequences intact.
        const cooked=proc.status==='waiting' && proc.waitReason==='stdin' && proc.tty?.echo &&
          !proc.tty.raw && proc.tty.blockingStdin!==false;
        if (cooked && /^[\x20-\x7f]+$/u.test(keys)) {
          // Append directly. Comparing the complete scrollback or scanning
          // the line on every character makes long sessions progressively slower.
          if (!keys.includes('\x7f')) {
            if (!line) beginLine();
            line+=keys;
            previous+=keys;
            out.write(keys);
            speculative=true;
            continue;
          }
          // A single host read may combine printable bytes with several
          // erase keys. Don't consume a deletion of an already shared byte.
          let edited=line;
          for (const key of keys) {
            if (key==='\x7f' && !edited) { edited=null; break; }
            edited=key==='\x7f'?edited.slice(0,-1):edited+key;
          }
          if (edited!==null) {
            if (!line) beginLine();
            let common=0;
            while (common<line.length && line[common]===edited[common]) common++;
            const remove=line.length-common;
            if (remove) {
              previous=previous.slice(0,-remove);
              out.write('\b \b'.repeat(remove));
            }
            paint(previous+edited.slice(common));
            line=edited;
            speculative=Boolean(line);
            continue;
          }
        }
        const data=line+keys;
        const guard={inputAfter:(line?basis:proc).lastInput??null};
        if (line && await guardSupport) guard.expectedProcess=expectedProcess(basis);
        if (detached) break;
        line='';
        await send([update('procs','deliver',{pid,kind:'stdin',data,step:true,...guard})],true);
      } else {
        await changes.wait(wake?.at ? Math.max(1,Math.min(500,wake.at-Date.now())) : 500);
        if (queued || (resized && !line)) continue;
        if (detached) break;
      }
      proc=await get();
    }
    return {detached:true};
  } finally {
    changes.close();
    if (speculative) paint(proc?.stdout??'');
    signal?.removeEventListener('abort',detach);
    input.off('data',receive).off('end',detach);
    out.off('resize',resize);
    input.pause();
    input.setRawMode(Boolean(raw));
    out.write('\x1b[0m\x1b[?25h\x1b[?1l\x1b[?2004l\x1b[?1049l');
  }
}
