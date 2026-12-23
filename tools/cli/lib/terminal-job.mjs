import { processTreeTopic } from '../../../dist/kit/wasm-os/src/jobs.mjs';
import { localLineEdit } from '../../../dist/kit/helpers/predictive-echo.mjs';
import { editorExit } from '../../../dist/kit/templates/desktop/nano-exit.mjs';
import { nativeGrid } from './terminal-grid.mjs';
import { buildProcUpdates, compactProvisionalOps } from '../../../dist/kit/helpers/provisional-proc.mjs';
import { topicWake } from './terminal-delivery.mjs';
import { guestsOf } from '../../../dist/kit/helpers/local-sandbox.mjs';
import { followOutput, outputLength } from '../../../dist/kit/wasm-os/src/run-output.mjs';
import { StringDecoder } from 'node:string_decoder';
import { preparedProcessWrites } from '@tendriller/core/process-writes';
import { processWake } from '../../../dist/kit/helpers/process-scheduler.mjs';
import { createSilenceWatch, silentWords } from '../../../dist/kit/helpers/silent-steps.mjs';
import { createTypedInput, isLongInput } from '../../../dist/kit/wasm-os/src/typed-input.mjs';
import { prepareProcessSubmission, procBasis, sameProcBasis, roomProcessPermissions, terminalJobUpdates } from '../../../dist/kit/helpers/proc-operation.mjs';

/**
 * A Desktop's session, opened here or reached through the owner. Queries and receipts answer their reducers' own shapes.
 * @typedef {{
 *   content?: import('@tendriller/core/native-owner').PageOwnerSession['content'], caughtUp?(): Promise<unknown>,
 *   applicationId?: string, grants?: NonNullable<Parameters<typeof guestsOf>[0]['grants']>, scopeOperationId?: (id: string) => string, onChange?: (notify: (change: unknown) => void) => () => void,
 *   query(topic: string, input: Record<string, unknown>): Promise<unknown>, sync(): Promise<void>,
 *   submit: (spec: Parameters<import('@tendriller/core/native-owner').PageOwnerSession['submit']>[0] & { domain?: string }) => ReturnType<import('@tendriller/core/native-owner').PageOwnerSession['submit']>,
 *   readView: import('@tendriller/core/native-owner').PageOwnerSession['readView'], operations: import('@tendriller/core/native-owner').PageOwnerSession['operations'],
 *   interests?: import('@tendriller/core/native-owner').PageOwnerSession['interests'],
 *   extensions: { call(name: string, args: unknown[]): Promise<unknown> },
 *   simulate(spec: Record<string, unknown>): ReturnType<NonNullable<Parameters<typeof prepareProcessSubmission>[0]['simulate']>> }} TerminalSession
 */
/**
 * A window of the Desktop's `wm` topic.
 * @typedef {{ id: string, order: number, kind?: string, title?: string, pid: string, procTopic?: string, appName?: string }} DesktopWindow
 */
/** A process as its tree's `get` and `tree` queries answer. @typedef {import('../../../dist/kit/wasm-os/src/shapes.mjs').ProcRecord} Process */
/**
 * A foreground operation whose outcome is still to come.
 * @typedef {{ operationId: string, done: Promise<unknown>, submission: { operationId: string }, pid: string, win: DesktopWindow }} PendingExit
 */
/**
 * @typedef {object} JobOptions
 * @property {TerminalSession} session
 * @property {DesktopWindow} win
 * @property {string[] | null} [argv] a new job's program; without it the window's job is rejoined
 * @property {string} cwd
 * @property {NodeJS.ReadStream} input
 * @property {NodeJS.WriteStream} out
 * @property {AbortSignal} [signal]
 * @property {() => void} [onReady]
 * @property {(request: PendingExit) => boolean} [onPending]
 * @property {number} [silentSteps] steps in a row of which nothing shows before the program pauses
 */
/** @typedef {import('../../../dist/kit/helpers/provisional-proc.mjs').ProvisionalOp} ProvisionalOp */

const update = (/** @type {string} */ topic,/** @type {string} */ command,/** @type {unknown} */ args) => ({topic,command,input:{command,arguments:args}});
const bounds = (/** @type {number | undefined} */ value,/** @type {number} */ min,/** @type {number} */ fallback) => Math.min(512,Math.max(min,value || fallback));
const finished = (/** @type {Process} */ proc) => ['exited','killed'].includes(proc.status);

// The remote process controls its display. Allow text, cursor movement,
// erasure and styling, never arbitrary host terminal control strings.
export function displayBytes(/** @type {string} */ text) {
  return text.replace(/\x1b\](?:[^\x07\x1b]*)(?:\x07|\x1b\\|$)|\x1b\([AB0]|\x1b\[[\d;]*t/gu,'')
    .replace(/\x1b\[(?:[0-9;]*[ABCDGHJKLMPSTXdfhlmrsu]|\?(?:1|7|12|25|47|1049|2004)[hl])|\x1b[78=>]|[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu,
    token=>token.length>1?token:'');
}

function jobError(/** @type {string} */ reason) {
  if (reason==='proc:file_changed') return Error('The file changed while editing. Save refused. Reattach and compare the file before continuing.');
  return Error(['proc:state_moved','proc:input_moved','proc:prompt_changed'].includes(reason)
    ? 'The shared prompt changed. Reattach and check the new prompt before retrying. ('+reason+')'
    : reason);
}

/**
 * @param {JobOptions} options
 * @returns {Promise<{ exitCode?: number, detached?: boolean, pending?: boolean }>}
 */
export async function commandJob({session,win,argv,cwd,input,out,signal,onReady,onPending,silentSteps}) {
  const pid=argv ? 'term-'+crypto.randomUUID().slice(0,12) : win.pid;
  const procTopic=argv ? processTreeTopic(pid) : win.procTopic ?? processTreeTopic(pid);
  const leaveInterest=await session.interests?.join?.(procTopic);
  try {
    return await runCommandJob({session,win,argv,cwd,input,out,signal,onReady,onPending,silentSteps,pid,procTopic});
  } finally {
    leaveInterest?.();
  }
}

/** @param {JobOptions & { pid: string, procTopic: string }} options */
async function runCommandJob({session,win,argv,cwd,input,out,signal,onReady,onPending,silentSteps,pid,procTopic}) {
  const get=()=>/** @type {Promise<Process | null>} */ (session.query(procTopic,{query:'get',arguments:{pid}}));
  const size=()=>({cols:bounds(out.columns,20,80),rows:bounds(out.rows,5,24)});
  let previous='', speculative=false;
  /** @type {ReturnType<typeof procBasis> | null | undefined} */
  let projection;
  /** @type {Awaited<ReturnType<typeof nativeGrid>>} */
  let grid;
  // The record holds all of a long output, then only its end: `follow` answers all that was read here
  /** @type {import('../../../dist/kit/wasm-os/src/run-output.mjs').FollowedOutput | null} */
  let seen=null;
  let gridText='';
  function follow(/** @type {Process | null | undefined} */ next) {
    seen=followOutput(seen,next);
    previous=previous.slice(seen.dropped);
    gridText=gridText.slice(seen.dropped);
    return seen.text;
  }
  function paint(/** @type {string} */ text) {
    if (text===previous) return;
    const append=text.startsWith(previous);
    if (speculative && !append) out.write('\x1b[2J\x1b[H');
    out.write(displayBytes(append?text.slice(previous.length):text));
    previous=text;
  }
  /** @param {readonly object[]} updates @param {Process | undefined} anchor */
  async function prepare(updates,anchor,guardInput=false) {
    signal?.throwIfAborted();
    try {
      return await prepareProcessSubmission({
        updates:/** @type {Parameters<typeof prepareProcessSubmission>[0]['updates']} built by the kit's helpers or `update` */ (updates),pid,topic:procTopic,proc:/** @type {Process} a running job has one */ (anchor),guardInput,operationId:'term.'+crypto.randomUUID(),authorTimeMs:Date.now(),
        simulate:(/** @type {Record<string, unknown>} */ spec)=>session.simulate({...spec,domain:'os'}),
      });
    } catch (error) {
      const { outcome, message } = /** @type {Error & { outcome?: string }} */ (error);
      if (outcome==='rejected') throw jobError(message);
      throw error;
    }
  }
  /** @param {readonly object[]} updates @param {boolean} [preview] @param {Process=} anchor */
  async function send(updates,preview=false,anchor) {
    signal?.throwIfAborted();
    let spec, frame;
    if (preview) {
      const {submission,preview:next,displayable}=await prepare(updates,anchor??/** @type {Process} */ (proc),Boolean(anchor));
      spec=submission;
      projection=next && procBasis(next);
      if (displayable && /** @type {{ command?: string }} */ (updates[0]).command==='deliver' && next?.checkpointRoot &&
          next.incarnation===proc?.incarnation && next.status==='waiting' &&
          typeof next.stdout==='string') {
        const {text,dropped}=followOutput(seen,next);
        if (!dropped && text.startsWith(previous)) frame=text;
      }
    } else {
      // A start can already write files, and end
      try {
        spec=await preparedProcessWrites({operationId:'term.'+crypto.randomUUID(),authorTimeMs:Date.now(),updates:/** @type {readonly { topic: string }[]} */ (updates)},
          {simulate:one=>session.simulate({...one,domain:'os'})});
      } catch (error) {
        const { outcome, message }=/** @type {Error & { outcome?: string }} */ (error);
        if (outcome==='rejected') throw jobError(message);
        throw error;
      }
    }
    signal?.throwIfAborted();
    if (frame && frame!==previous && !grid?.painted && !grid?.choosing) { paint(frame); speculative=true; }
    try {
      const op=await session.submit({...spec,updates:/** @type {import('@chronolog/peer-session').LogSubmission['updates']} the kit's updates */ (spec.updates),domain:'os',attest:true});
      const done=await op.materialized();
      if (done.outcome!=='accepted') throw jobError(done.rejectionCode ?? 'Job refused.');
      return {...done,savedFiles:spec.updates.length>updates.length};
    } catch (e) { throw Object.assign(/** @type {Error} */ (e),{operation:{operationId:spec.operationId}}); }
  }
  if (argv) {
    const guests=typeof session.grants==='function' ? guestsOf(session) : (/** @type {{ guests?: ReturnType<typeof guestsOf> }} */ (await session.extensions.call('admission.state',[]))).guests;
    const topic='os/desktop';
    await send(terminalJobUpdates({topic,procTopic,pid,argv,cwd,tty:size(),permissions:roomProcessPermissions(guests),win:/** @type {import('../../../dist/kit/helpers/proc-operation.mjs').JobWindow} */ (win),expectedPid:undefined}));
  }
  let proc=await get();
  if (!proc || !argv && finished(proc)) return {exitCode:0};
  if (!input.isTTY || !out.isTTY) throw Error('A running job requires an interactive terminal.');
  /** @type {ProvisionalOp[]} */
  let queued=[];
  let resized=false, detached=false, line='';
  /** @type {Process | undefined} */
  let basis;
  grid=await nativeGrid(/** @type {string} */ (proc.argv?.[0]??argv?.[0]??win.appName),out,size,key=>{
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
  let gridReady=false, deadline=0, burst=0, pendingEdit=false;
  async function renderGrid() {
    if (!grid || !proc) return;
    gridReady=false;
    const text=follow(proc);
    const append=text.startsWith(gridText);
    const replay=grid.restore();
    if (replay) { out.write('\x1b[2J\x1b[H'); previous=''; }
    paint(text);
    await grid.frame(displayBytes(append?text.slice(gridText.length):text),!append);
    gridText=text;
    gridReady=!finished(proc) && proc.status==='waiting' && proc.waitReason==='stdin';
    if (gridReady) grid.rendered();
    if (queued.length && deadline && !grid.predict(/** @type {string} keys, for stdin */ (queued[0].data))) deadline=0;
  }
  function beginDraft() {
    basis=/** @type {Process} */ (proc);
  }
  const samePrompt=()=>proc && sameProcBasis(procBasis(/** @type {Process} */ (basis)),procBasis(proc)) && proc.stdout===basis?.stdout && proc.tty?.echo && !proc.tty.raw &&
    proc.status==='waiting' && proc.waitReason==='stdin';
  const changes=topicWake(session,procTopic,signal);
  const decoder=new StringDecoder('utf8');
  const silence=createSilenceWatch({limit:silentSteps});
  // A process takes only so much input at once. A long text goes in pieces, one after the other, and
  // so does what the process had no room for. What is typed meanwhile stays behind it.
  /** @type {{ update: { opKind: 'stdin', data: string } | { opKind: 'signal', signal: string }, resolve: (value?: unknown) => void, reject: (error: unknown) => void } | null} */
  let piece=null;
  /** @type {unknown} */
  let inputError;
  const waitingPiece=()=>piece;
  const deliver=(/** @type {NonNullable<typeof piece>['update']} */ update)=>new Promise((resolve,reject)=>{piece={update,resolve,reject};changes.notify();});
  const typed=createTypedInput({
    send:data=>deliver({opKind:'stdin',data}),
    interrupt:()=>deliver({opKind:'signal',signal:'SIGINT'}),
    getProc:()=>proc,
    onStop:error=>{inputError=error;changes.notify();},
  });
  function receive(/** @type {string | Buffer} */ data) {
    const text=typeof data==='string'?data:decoder.write(data);
    if (text.includes('\x1d')) {
      if (queued.at(-1)?.opKind==='interaction') out.write('\r\nExit queued. Waiting for the preceding edit…\r\n');
      else detached=true;
    }
    else if (text && queued.at(-1)?.opKind!=='interaction') {
      const offerChoice=grid?.choosing || (gridReady && (!queued.length || deadline));
      if (!offerChoice || !/** @type {NonNullable<typeof grid>} */ (grid).input(text)) enqueue(text);
    }
    if (detached) changes.notify();
  }
  function enqueue(/** @type {string} */ text) {
    if (silence.paused(pid) && /^[\r\n]+$/u.test(text)) { silence.goOn(pid); changes.notify(); return; }
    if (typed.busy) { typed.type(text); return; }
    const now=Date.now();
    if (gridReady && !resized && (!queued.length || deadline) && /** @type {NonNullable<typeof grid>} */ (grid).predict(text)) {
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
        paint(follow(proc));
        speculative=false;
      }
      if (finished(proc)) return {exitCode:proc.exitCode??1};
      typed.changed();
      if (inputError) throw inputError;
      projection=undefined;
      const due=processWake(proc,Date.now());
      const paused=silence.paused(pid);
      const wake=due?.args && !silence.mayStep(pid,proc) ? null : due;
      if (silence.paused(pid) && !paused) {
        out.write(`\r\n${silentWords(silence.cost(pid))} Enter keeps it running, Ctrl-C stops it.\r\n`);
      }
      if (deadline>Date.now() && !resized && !wake?.args) {
        await changes.wait(deadline-Date.now());
        continue;
      }
      if (wake?.args || resized) gridReady=false;
      if (wake?.args) silence.stepped(pid,await send([update(procTopic,'step',wake.args)],true));
      else if (waitingPiece()) {
        const {update:op,resolve,reject}=/** @type {NonNullable<ReturnType<typeof waitingPiece>>} */ (waitingPiece());
        piece=null;
        try {
          await send(buildProcUpdates(pid,[op],{topic:procTopic}),true);
          resolve();
        } catch (error) { reject(error); }
      }
      else if (resized && !line && !queued.length) {
        resized=false;
        await send([update(procTopic,'resize',{pid,...size(),step:true})],true);
      } else if (queued.length) {
        const ops=queued;
        if (ops.at(-1)?.opKind==='interaction') {
          const {submission:prepared}=await prepare(buildProcUpdates(pid,ops,{topic:procTopic}),basis??proc);
          signal?.throwIfAborted();
          const operationId=/** @type {string} preparing gave it one */ (prepared.operationId);
          const submission={...prepared,operationId,domain:'os',attest:true};
          const done=Promise.resolve().then(async()=>{
            const op=await session.submit(submission);
            const receipt=await op.materialized();
            if (receipt.outcome!=='accepted') throw jobError(receipt.rejectionCode??'Save refused.');
            const exit=await get();
            if (!exit || exit.incarnation!==proc?.incarnation || exit.status!=='exited' || exit.exitCode!==0)
              throw jobError('The operation returned without a clean exit. Inspect the terminal before continuing.');
            return exit;
          }).catch(error=>{throw Object.assign(error,{operation:{operationId}});});
          if (onPending?.({operationId,done,submission,pid,win})===true) return {pending:true,exitCode:0};
          await done;
          return {exitCode:0};
        }
        const keys=/** @type {string} */ (ops[0].data);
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
        const text=/** @type {string} */ (ops[0].data);
        if (isLongInput(text)) { typed.type(text); continue; }
        try { await send(updates,true,anchor); }
        catch (error) {
          if (!['proc:inbox_full','proc:http_pending'].includes(/** @type {Error} */ (error).message)) throw error;
          typed.type(text);
        }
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
        if (grid.painted || pendingEdit || !gridReady || next.stdout!==proc.stdout || outputLength(next)!==outputLength(proc)) {
          proc=next;
          await renderGrid();
        }
      }
      pendingEdit=false;
      proc=next;
    }
    if (queued.at(-1)?.opKind==='interaction') throw Error('Disconnected before the exit could be sent. Check the editor before continuing.');
    if (typed.busy) out.write('\r\nThe rest of the text was not sent.\r\n');
    return {detached:true};
  } finally {
    changes.close();
    typed.drop();
    if (grid?.restore()) out.write('\x1b[2J\x1b[H'+displayBytes(follow(proc)));
    grid?.dispose();
    if (speculative) paint(follow(proc));
    signal?.removeEventListener('abort',detach);
    input.off('data',receive).off('end',detach);
    out.off('resize',resize);
    input.pause();
    input.setRawMode(Boolean(raw));
    out.write('\x1b[0m\x1b[?25h\x1b[?1l\x1b[?2004l\x1b[?1049l');
  }
}
