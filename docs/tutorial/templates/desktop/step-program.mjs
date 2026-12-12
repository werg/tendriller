import { intervening } from './rebase.mjs';
import { interactionLearner } from '@tendriller/kit/helpers/interaction';
import { executionPolicySource } from '@tendriller/kit/helpers/execution-provider';
import { derivedCommandSource, submitDerivedCommand } from '@tendriller/kit/helpers/derived-command';
export function validStep(previous,args) {
  if(!Array.isArray(args)||args.length!==3||!args.every(Number.isInteger))return false;
  const [action,x,y]=args;
  if(!previous)return action===0 && x===0 && y===0;
  const {width,height,buttons}=previous.action.display;
  return action===-1 ? x>=0 && y>=0 && x<width && y<height :
    action>0 && action<=buttons.length && x===0 && y===0;
}
export const stepValidation = `const validStep=(${validStep.toString()});`;
export const stepSource = derivedCommandSource(`
const provider=(${executionPolicySource})('wm:');
${stepValidation}
function prepare(tx,ctx){
  const input=tx.payload?.arguments;
  if(tx.payload?.command!=='run' || !input || tx.updates.length!==2 || tx.updateIndex!==0 ||
     tx.updates[1].topic!=='wm' || tx.updates[1].input?.command!=='commitStep')
    return {code:'run:missing_consumer'};
  const w=ctx.topic('wm')?.windows?.[input.id];
  if(!w?.execution || input.build!==w.build)return {code:'wm:gui_missing'};
  const grant=ctx.config.grants[w.build];
  if(!grant)return {code:'run:not_granted'};
  const previous=w.points.at(-1),args=input.args;
  if(input.base!==(previous?.id??null))return {code:'wm:gui_stale'};
  if(!provider.accepts(w.execution,input,tx.author,args))return {code:'wm:stale_provider'};
  if(!validStep(previous,args))return {code:'wm:invalid_request'};
  const probe=input.probe;
  const start=probe && w.points.findIndex(p=>p.id===probe.base);
  if(probe!==undefined && (!previous || w.execution.runner || !probe ||
      typeof probe.digest!=='string' || !/^[0-9a-f]{64}$/.test(probe.digest) ||
      start<0 || start>=w.points.length-1 ||
      w.points.slice(start+1).some((p,i)=>!p.action?.command || p.parent!==w.points[start+i].id ||
        p.execution?.descriptor!==grant.descriptor || p.execution.epoch!==input.epoch)))
    return {code:'run:invalid_probe'};
  const display=grant.metadata;
  const size=display.stateBytes+display.width*display.height*4;
  let prior='';
  if(previous){
    if(!previous.execution?.root || previous.execution.descriptor!==grant.descriptor)
      return {code:'run:invalid_predecessor'};
    const file=open(previous.execution.root,{readOnly:true});
    try {prior=file.readBase64(0,size)} finally {file.close()}
  }
  const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const [a,x,y]=args;
  const header=alphabet[(a&255)>>2]+alphabet[((a&3)<<4)|(x>>4)]+alphabet[((x&15)<<2)|(y>>6)]+alphabet[y&63];
  return {descriptor:grant.descriptor,expectedDigest:probe?.digest,inputs:{stdinBase64:header+prior},size,
    metadata:{id:w.id,build:w.build,base:input.base,client:input.client,epoch:input.epoch,
      request:input.request??null,args,display,...(probe && {rebasedFrom:probe.base})}};
}
`);
function commitStep(session, win, client, args, request, probe) {
  const {
    id,
    build,
    execution: { epoch },
  } = win;
  const base = win.points.at(-1)?.id ?? null;
  const argsIn = { id, build, epoch, client, base, args, ...(probe && { probe }), ...(request ? { request } : {}) };
  return submitDerivedCommand(session, {
    domain: 'os',
    operationId: 'step.' + (request || crypto.randomUUID()) + '.' + epoch + '.' + id,
    compute: { topic: 'runs', command: 'run', args: argsIn },
    consume: { topic: 'wm', command: 'commitStep', args: { id } },
  });
}

export async function readStep(session, branch, point) {
  const view = await session.readView();
  let encoded;
  try {
    encoded = await view.query('wm', { query: 'image', arguments: { id: branch.id, point: point.id } });
  } finally {
    view.release();
  }

  if (typeof encoded !== 'string') throw Error('Checkpoint unavailable.');
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, (c) => c.toString(16).padStart(2, '0')).join('') !== point.digest)
    throw Error('Derived checkpoint digest mismatch.');
  return bytes;
}

// Only a definitive stale refusal permits a new proposal. A lost response,
// pending provider or second race must not cause another execution.
export async function submitStep(session, win, client, args, {
  request,
  allowOrdered = () => false,
  compare = input => session.extensions.call('compute.compare', [input]),
  live = () => true,
} = {}) {
  const base = win.points.at(-1)?.id;
  try {
    await commitStep(session, win, client, args, request);
    return null;
  } catch (error) {
    if (request || error.refusal !== 'wm:gui_stale' || !base || !live() || win.execution.runner) throw error;
  }
  const { id, build, execution:{epoch} } = win;
  if (allowOrdered()) {
    // Use the ordinary signed step. A probe would falsely teach the room
    // that the orders commute. No speculation or extra engine runs required.
    let next;
    try {
      const view=await session.readView();
      try {next=(await view.query('wm',{query:'wm',arguments:{}})).windows[id]}
      finally {view.release()}
    } catch (error) {return {applied:false,unavailable:error.message}}
    const path=next && intervening(next.points,base);
    const descriptor=win.points.at(-1).execution?.descriptor;
    if (!live() || !allowOrdered() || !path || !descriptor || next.build!==build ||
        next.execution?.epoch!==epoch || next.execution.runner || next.execution.pending ||
        path.some(p=>p.execution?.epoch!==epoch || p.execution.descriptor!==descriptor) ||
        !validStep(next.points.at(-1),args))return {applied:false,unavailable:'The application or its execution grant changed.'};
    try {
      await commitStep(session,next,client,args);
      return {applied:true,ordered:true,total:path.length};
    } catch(error) {
      if(!error.refusal)throw error;
      return {applied:false,unavailable:error.refusal};
    }
  }
  let report;
  try { report = await compare({ id, build, base, epoch, args }); }
  catch (error) { return { applied:false, unavailable:error.message }; }
  if (!report.exact || !live()) return { ...report, applied:false };
  const next = { ...win, points:[{id:report.head}] };
  try {
    await commitStep(session, next, client, args, undefined, { base, digest:report.forward.exact });
  } catch (error) {
    if (!error.refusal) throw error;
    return { ...report, applied:false, unavailable:error.refusal };
  }
  return { ...report, applied:true };
}

// Both browser and headless providers drive this from their existing view
// subscription. Readers and other tabs never repeat the executor's work.
export function stepLearning({ session, client, author, compare, onError, live = () => true }) {
  async function share(id, result) {
    if (!result.novel || !live()) return false;
    const { build, descriptor, rows } = result.learned;
    const [, ,outcome,path] = rows[0];
    const args = { id, point:result.head, build, descriptor, outcome, path };
    const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(args)));
    const operationId = 'learn.' + Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
    if (!live() || closed) return false;
    const op = await session.submit({domain:'os',operationId,
      updates:[{topic:'wm',command:'learn',input:{command:'learn',arguments:args}}]});
    const receipt = await op.finalized();
    if (receipt.outcome !== 'accepted') throw Error(receipt.rejectionCode || 'Comparison refused.');
    return true;
  }
  let closed = false;
  const lane = interactionLearner({
    inspect:job => live() ? compare(job.input) : null,
    publish:(job,result) => share(job.input.id,result),
    onError,
  });
  return {
    update(win) {
      if (closed || !live() || win.points.length < 3) return;
      const [base,a,b] = win.points.slice(-3);
      if (b.execution?.client !== client || b.execution.author !== author ||
          b.action?.rebasedFrom || !a.action?.command || !b.action?.command ||
          a.parent !== base.id || b.parent !== a.id) return;
      const pair = [a.action.command[0],b.action.command[0]].sort((x,y)=>x-y);
      lane.observe({id:b.id,key:JSON.stringify([win.build,b.execution.descriptor,pair]),
        input:{id:win.id,build:win.build,base:base.id,head:b.id,epoch:win.execution.epoch,sample:true}});
    },
    share, flush:lane.flush,
    close() { closed = true; lane.close(); },
  };
}
