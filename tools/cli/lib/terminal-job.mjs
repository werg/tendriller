import { processTreeTopic } from '../../../dist/kit/wasm-os/src/jobs.mjs';
import { localLineEdit } from '../../../dist/kit/helpers/predictive-echo.mjs';
import { editorExit } from '../../../dist/kit/templates/desktop/nano-exit.mjs';
import { nativeGrid } from './terminal-grid.mjs';
import { buildProcUpdates, compactProvisionalOps } from '../../../dist/kit/helpers/provisional-proc.mjs';
import { topicWake } from './terminal-delivery.mjs';
import { guestsOf } from '../../../dist/kit/helpers/local-sandbox.mjs';
import { StringDecoder } from 'node:string_decoder';
import { processWake } from '../../../dist/kit/helpers/process-scheduler.mjs';
import { prepareProcessSubmission, procBasis, sameProcBasis, roomProcessPermissions, terminalJobUpdates } from '../../../dist/kit/helpers/proc-operation.mjs';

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
  if (reason==='proc:file_changed') return Error('The file changed while editing. Save refused. Reattach and compare the file before continuing.');
  return Error(['proc:state_moved','proc:input_moved','proc:prompt_changed'].includes(reason)
    ? 'The shared prompt changed. Reattach and check the new prompt before retrying. ('+reason+')'
    : reason);
}

export async function commandJob({session,win,argv,cwd,input,out,signal,onReady,onPending}) {
  const pid=argv ? 'term-'+crypto.randomUUID().slice(0,12) : win.pid;
  const procTopic=argv ? processTreeTopic(pid) : win.procTopic ?? processTreeTopic(pid);
  const leaveInterest=await session.interests?.join?.(procTopic);
  try {
    return await runCommandJob({session,win,argv,cwd,input,out,signal,onReady,onPending,pid,procTopic});
  } finally {
    leaveInterest?.();
  }
}

async function runCommandJob({session,win,argv,cwd,input,out,signal,onReady,onPending,pid,procTopic}) {
  const get=()=>session.query(procTopic,{query:'get',arguments:{pid}});
  const size=()=>({cols:bounds(out.columns,20,80),rows:bounds(out.rows,5,24)});
  let previous='', speculative=false, projection, grid;
  function paint(text) {
    if (text===previous) return;
    const append=text.startsWith(previous);
    if (speculative && !append) out.write('\x1b[2J\x1b[H');
    out.write(displayBytes(append?text.slice(previous.length):text));
    previous=text;
  }
  async function prepare(updates,anchor,guardInput=false) {
    signal?.throwIfAborted();
    try {
      return await prepareProcessSubmission({
        updates,pid,topic:procTopic,proc:anchor,guardInput,operationId:'term.'+crypto.randomUUID(),authorTimeMs:Date.now(),
        simulate:spec=>session.simulate({...spec,domain:'os'}),
      });
    } catch (error) {
      if (error.outcome==='rejected') throw jobError(error.message);
      throw error;
    }
  }
  async function send(updates,preview=false,anchor) {
    signal?.throwIfAborted();
    let spec, frame;
    if (preview) {
      const {submission,preview:next,displayable}=await prepare(updates,anchor??proc,Boolean(anchor));
      spec=submission;
      projection=next && procBasis(next);
      if (displayable && updates[0].command==='deliver' && next?.checkpointRoot &&
          next.incarnation===proc.incarnation && next.status==='waiting' &&
          typeof next.stdout==='string' && next.stdout.startsWith(previous)) frame=next.stdout;
    } else spec={operationId:'term.'+crypto.randomUUID(),authorTimeMs:Date.now(),updates};
    signal?.throwIfAborted();
    if (frame && frame!==previous && !grid?.painted && !grid?.choosing) { paint(frame); speculative=true; }
    try {
      const op=await session.submit({...spec,domain:'os',attest:true});
      const done=await op.materialized();
      if (done.outcome!=='accepted') throw jobError(done.rejectionCode ?? 'Job refused.');
    } catch (e) { throw Object.assign(e,{operation:{operationId:spec.operationId}}); }
  }
  if (argv) {
    const guests=typeof session.grants==='function' ? guestsOf(session) : (await session.extensions.call('admission.state',[])).guests;
    const topic='os/desktop';
    await send(terminalJobUpdates({topic,procTopic,pid,argv,cwd,tty:size(),permissions:roomProcessPermissions(guests),win,expectedPid:undefined}));
  }
  let proc=await get();
  if (!proc || !argv && finished(proc)) return {exitCode:0};
  if (!input.isTTY || !out.isTTY) throw Error('A running job requires an interactive terminal.');
  let queued=[], resized=false, detached=false, line='', basis;
  grid=await nativeGrid(proc.argv?.[0]??argv?.[0]??win.appName,out,size,key=>{
    if (!queued.length) beginDraft();
    enqueue(key);
  },(action,name)=>{
    const op=editorExit(proc,action,name);
    if (!op || queued.some(item=>item.opKind!=='stdin')) return false;
    if (!queued.length) beginDraft();
    queued.push(op);
    deadline=0;
    changes.notify();
    return true;
  });
  let gridReady=false, gridText='', deadline=0, burst=0, pendingEdit=false;
  async function renderGrid() {
    gridReady=false;
    const text=proc.stdout??'';
    const append=text.startsWith(gridText);
    const replay=grid.restore();
    if (replay) { out.write('\x1b[2J\x1b[H'); previous=''; }
    paint(text);
    await grid.frame(displayBytes(append?text.slice(gridText.length):text),!append);
    gridText=text;
    gridReady=!finished(proc) && proc.status==='waiting' && proc.waitReason==='stdin';
    if (gridReady) grid.rendered();
    if (queued.length && deadline && !grid.predict(queued[0].data)) deadline=0;
  }
  function beginDraft() {
    basis=proc;
  }
  const samePrompt=()=>proc && sameProcBasis(procBasis(basis),procBasis(proc)) && proc.stdout===basis.stdout && proc.tty?.echo && !proc.tty.raw &&
    proc.status==='waiting' && proc.waitReason==='stdin';
  const changes=topicWake(session,procTopic,signal);
  const decoder=new StringDecoder('utf8');
  function receive(data) {
    const text=typeof data==='string'?data:decoder.write(data);
    if (text.includes('\x1d')) {
      if (queued.at(-1)?.opKind==='interaction') out.write('\r\nExit queued. Waiting for the preceding edit…\r\n');
      else detached=true;
    }
    else if (text && queued.at(-1)?.opKind!=='interaction') {
      const offerChoice=grid?.choosing || (gridReady && (!queued.length || deadline));
      if (!offerChoice || !grid.input(text)) enqueue(text);
    }
    if (detached) changes.notify();
  }
  function enqueue(text) {
    const now=Date.now();
    if (gridReady && !resized && (!queued.length || deadline) && grid.predict(text)) {
      if (!queued.length) { beginDraft(); burst=now; }
      // Short pauses combine edits. Continuous typists still publish
      // periodically, and any unpredicted key immediately ends the burst.
      deadline=Math.min(now+160,burst+800);
    } else deadline=0;
    queued=compactProvisionalOps(queued,{opKind:'stdin',data:text});
    changes.notify();
  }
  function resize(){grid?.reset();resized=true;changes.notify();}
  function detach(){detached=true;changes.notify();}
  const raw=input.isRaw;
  input.setRawMode(true);
  input.on('data',receive).once('end',detach);
  out.on('resize',resize);
  signal?.addEventListener('abort',detach);
  input.resume();
  try {
    if (grid) await renderGrid();
    onReady?.();
    while (proc && !detached && !signal?.aborted) {
      if (grid && basis && queued.length && !sameProcBasis(procBasis(basis),procBasis(proc))) throw jobError('proc:state_moved');
      if (line && !samePrompt()) throw Error('The shared prompt changed. The unfinished line was not sent. Reattach to check the new prompt.');
      if (!line) {
        paint(proc.stdout??'');
        speculative=false;
      }
      if (finished(proc)) return {exitCode:proc.exitCode??1};
      projection=undefined;
      const wake=processWake(proc,Date.now());
      if (deadline>Date.now() && !resized && !wake?.args) {
        await changes.wait(deadline-Date.now());
        continue;
      }
      if (wake?.args || resized) gridReady=false;
      if (wake?.args) await send([update(procTopic,'step',wake.args)],true);
      else if (resized && !line && !queued.length) {
        resized=false;
        await send([update(procTopic,'resize',{pid,...size(),step:true})],true);
      } else if (queued.length) {
        const ops=queued;
        if (ops.at(-1).opKind==='interaction') {
          const {submission:prepared}=await prepare(buildProcUpdates(pid,ops,{topic:procTopic}),basis??proc);
          signal?.throwIfAborted();
          const {operationId}=prepared;
          const submission={...prepared,domain:'os',attest:true};
          const done=Promise.resolve().then(async()=>{
            const op=await session.submit(submission);
            const receipt=await op.materialized();
            if (receipt.outcome!=='accepted' || receipt.conflictRecorded) throw jobError(receipt.rejectionCode??'Save refused.');
            const exit=await get();
            if (exit?.incarnation!==proc.incarnation || exit.status!=='exited' || exit.exitCode!==0)
              throw jobError('The operation returned without a clean exit. Inspect the terminal before continuing.');
            return exit;
          }).catch(error=>{throw Object.assign(error,{operation:{operationId}});});
          if (onPending?.({operationId,done,submission,pid,win})===true) return {pending:true,exitCode:0};
          await done;
          return {exitCode:0};
        }
        const keys=ops[0].data;
        queued=[];
        // Only a blocking cooked line with echo enabled belongs to the local
        // editor. Forward raw apps, hidden input and control sequences intact.
        const edit=proc.status==='waiting' && proc.waitReason==='stdin' &&
          localLineEdit(proc.tty,keys,line.length);
        if (edit) {
          if (!line) beginDraft();
          if (edit.remove) {
            line=line.slice(0,-edit.remove);
            previous=previous.slice(0,-edit.remove);
            out.write('\b \b'.repeat(edit.remove));
          }
          line+=edit.append;
          previous+=edit.append;
          if (edit.append) out.write(edit.append);
          speculative=Boolean(line);
          continue;
        }
        if (line) ops[0].data=line+keys;
        pendingEdit=Boolean(grid && deadline);
        deadline=0;
        gridReady=pendingEdit;
        const anchor=line || grid && basis ? basis : proc;
        basis=undefined;
        const updates=buildProcUpdates(pid,ops,{topic:procTopic});
        if (detached) break;
        line='';
        await send(updates,true,anchor);
      } else {
        await changes.wait(wake?.at ? Math.max(1,Math.min(500,wake.at-Date.now())) : 500);
        if (queued.length || (resized && !line)) continue;
        if (detached) break;
      }
      const next=await get();
      if (grid && next) {
        // Never answer a question opened by another participant.
        if (grid.choosing && !(projection
          ? sameProcBasis(projection,procBasis(next))
          : sameProcBasis(procBasis(proc),procBasis(next)))) grid.reset();
        if (pendingEdit && queued.length) {
          if (projection && !sameProcBasis(projection,procBasis(next))) throw jobError('proc:state_moved');
          basis=next;
        }
        if (grid.painted || pendingEdit || !gridReady || next.stdout!==proc.stdout) {
          proc=next;
          await renderGrid();
        }
      }
      pendingEdit=false;
      proc=next;
    }
    if (queued.at(-1)?.opKind==='interaction') throw Error('Disconnected before the exit could be sent. Check the editor before continuing.');
    return {detached:true};
  } finally {
    changes.close();
    if (grid?.restore()) out.write('\x1b[2J\x1b[H'+displayBytes(proc?.stdout??''));
    grid?.dispose();
    if (speculative) paint(proc?.stdout??'');
    signal?.removeEventListener('abort',detach);
    input.off('data',receive).off('end',detach);
    out.off('resize',resize);
    input.pause();
    input.setRawMode(Boolean(raw));
    out.write('\x1b[0m\x1b[?25h\x1b[?1l\x1b[?2004l\x1b[?1049l');
  }
}
