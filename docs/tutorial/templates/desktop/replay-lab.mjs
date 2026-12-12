import { joinTrials, interactionLearner } from '@tendriller/kit/helpers/interaction';
import { fingerprint } from './app-saves.mjs';

// Stable public codes. No free text, pointer positions or command arguments
// travel in an observation. Results always describe one declared projection.
const names = ['Checkpoint','Slide','Pointer','Key','Menu','Control','Rotation 1','Rotation 2',
  'Rotation 3','Rotation 4','Pose','Dungeon turn','Text','Project','Sprite','Model','Vector',
  'Terminal input','Resize','Message','Cell','Stroke','Tick','Seat input','Request','Receipt',
  'Signal','Continuation','Drive','Database','Settings','Other'];
export const boundary = (cost=1) => ({rest:true,effects:[],cost});
export const digestValue = value => fingerprint(new TextEncoder().encode(JSON.stringify(value)));
export function actionClass(app,action) {
  const cmd = action?.command;
  if (app.id==='qt' && cmd) {
    const n = cmd.length===1 && /^Set rotation ([1-4]) /.exec(cmd[0]);
    return n ? Number(n[1])+5 : 10;
  }
  if (action?.kind==='input') return new Map([['slide',1],['click',2],['key',3],['menu',4],['turns',11]]).get(cmd?.[0]) ?? 5;
  return ({art:14,cad:15,vector:16})[app.id] ?? (action?.reconcile==='text'?12:13);
}
const mask = {matched:1,different:2,replayed:4,blocked:8};
const meaning = bits => ['Orders agreed','Orders differed','Replay matched','Order blocked']
  .filter((_,i)=>bits & (1<<i)).join(' · ');
const rowFor = (pair,outcome) => joinTrials([[...pair,mask[outcome]]])[0];

export function replayLab({session,processStorage,canWrite,procOf}) {
  const windows = new Map(), memory = new Map();
  const keyOf = (win,build) => JSON.stringify(['trials/v1',session.identity.publicKey,!!win.isLocal,build]);
  const local = key => {
    try { return joinTrials(memory.get(key)??[],JSON.parse(processStorage?.storage.getItem(key)??'[]')); }
    catch { return memory.get(key)??[]; }
  };
  async function room(win,build) {
    if (win.isLocal || !build) return [];
    const view=await session.readView();
    try { return joinTrials(await view.query('wm',{query:'trials',arguments:{build}})); }
    finally { view.release(); }
  }
  function windowLab(win) {
    if(windows.has(win.id))return windows.get(win.id);
    let status='Waiting for a replayable interaction.', latest, stopped=false, render=()=>{};
    const note = text => {status=text;render()};
    const lane=interactionLearner({
      limit:2,
      async inspect(job,signal) {
        const {build,pair}=job;
        const key=keyOf(win,build);
        const shared=await room(win,build).catch(()=>[]);
        const previous=joinTrials(local(key),shared);
        const [a,b]=rowFor(pair,'matched');
        if(!job.force && previous.some(([x,y,m])=>x===a && y===b && (m&3)===3))return;
        signal.throwIfAborted();
        note('Checking isolated copies…');
        const result=await latestTasks.get(job.type)(job,signal);
        signal.throwIfAborted();
        if(!result)return;
        const row=rowFor(pair,result.outcome);
        const rows=joinTrials(local(key),[row]);
        memory.set(key,rows);
        try { processStorage?.storage.setItem(key,JSON.stringify(rows)); } catch {}
        note(result.surface+' · '+meaning(row[2])+(result.divergence? ' after '+result.divergence+' follow-up actions':''));
        return { row, novel:!win.isLocal && job.point && canWrite() &&
          !shared.some(([x,y,m])=>x===a && y===b && (m&row[2])) };
      },
      async publish({build,point},{row},signal) {
        const args={id:win.id,build,point,row};
        const operationId='trial.'+await digestValue(args);
        signal.throwIfAborted();
        const op=await session.submit({domain:'os',operationId,
          updates:[{topic:'wm',command:'recordTrial',input:{command:'recordTrial',arguments:args}}]});
        const receipt=await op.finalized();
        if(receipt.outcome!=='accepted')throw Error('Observation stayed on this device.');
        if(!stopped)render();
      },
      onError:error=>note('Check incomplete · '+error.message),
    });
    const latestTasks=new Map();
    const api={
      submit(job,run) {
        if(stopped)return;
        latestTasks.set(job.type,run);
        latest={...job,key:JSON.stringify([job.build,job.type,job.pair])};
        lane.observe(latest);
      },
      note,refresh:()=>render(),flush:()=>lane.flush(),
      close(){ stopped=true;lane.close();windows.delete(win.id);latest=null;latestTasks.clear();dialog?.remove(); },
      open(){
        if(win.pkg){ document.querySelector('[data-win-id="'+CSS.escape(win.id)+'"] [data-pkg="evidence"]')?.click();return; }
        dialog?.remove();
        dialog=document.createElement('dialog');
        dialog.className='process-evidence';
        dialog.innerHTML='<header><strong>Evidence</strong><button type="button" aria-label="Close evidence">×</button></header><h2></h2><p></p><section></section><footer>These are observations of individual runs. The signed checkpoint remains authoritative.</footer>';
        dialog.querySelector('button').onclick=()=>dialog.close();
        const opened=dialog;
        dialog.onclose=()=>{if(dialog===opened)render=()=>{};opened.remove()};
        dialog.querySelector('h2').textContent=win.title||win.appName||win.kind;
        document.body.append(dialog);
        dialog.showModal();
        let version=0;
        render=async()=>{
          const ticket=++version, target=dialog;
          const proc=procOf(win);
          const build=latest?.build??win.build??proc?.descriptorRef;
          const scope=proc ? 'Step '+proc.step+' · '+proc.status+' · '+(proc.stepHistory?.length??0)+' retained steps. ' : '';
          target.querySelector('p').textContent=scope+status;
          const shared=await room(win,build).catch(()=>[]);
          if(stopped||ticket!==version||target!==dialog)return;
          const rows=joinTrials(shared,local(keyOf(win,build)));
          const list=target.querySelector('section');
          list.replaceChildren();
          const item=(text,detail)=>{
            const line=document.createElement('div'), label=document.createElement('strong');
            label.textContent=text;line.append(label,document.createTextNode(detail));list.append(line);
          };
          if(proc?.httpRequest||proc?.frame?.request)item('Effect pending','External requests are never dispatched during a replay.');
          if(proc?.checkpointRoot)item('Checkpoint',proc.checkpointRoot.slice(-16));
          if(!rows.length)item('No comparisons yet','Make two edits at rest. Unsupported actions keep their independent snapshots.');
          for(const [a,b,m] of rows)item(names[a]+' × '+names[b],meaning(m)+' · '+(shared.some(([x,y])=>a===x&&b===y)?'room':'device'));
          if(latest){
            const retry=document.createElement('button');
            retry.textContent='Run again';
            retry.onclick=()=>lane.observe({...latest,id:crypto.randomUUID(),force:true});
            list.append(retry);
          }
        };
        void render();
      },
    };
    let dialog;
    windows.set(win.id,api);
    return api;
  }
  return windowLab;
}
