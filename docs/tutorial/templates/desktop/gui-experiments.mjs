import { replayableProcess } from '@tendriller/kit/helpers/interaction';
import { guiCommand } from '@tendriller/kit/helpers/gui-runtime';
import { guiSameCheckpoint, reconcileGuiCheckpoint } from '@tendriller/kit/helpers/gui-reconcile';
import { createAppFrame } from './app-frame.mjs';
import { actionClass, boundary } from './replay-lab.mjs';
import { fingerprint } from './app-saves.mjs';

export function frameProcess(app,path,stage) {
  return replayableProcess({
    build:app.build,surface:'Application observation',
    discover:()=>app.runtime==='puzzle' ? [['menu','undo'],['menu','redo']] : [],
    async open({signal}) {
      const holder=document.createElement('div');
      holder.style.cssText='position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
      holder.style.width=Math.max(320,stage.clientWidth)+'px';
      holder.style.height=Math.max(300,stage.clientHeight)+'px';
      document.body.append(holder);
      const ready=Promise.withResolvers();
      let view, observed;
      const stop=()=>{ ready.reject(Error('Replay frame interrupted.'));view?.destroy();holder.remove(); };
      try {
        signal.throwIfAborted();
        view=createAppFrame(holder,app,crypto.randomUUID(),path,{
          focus(){},changed(){},navigate(){},ready:ready.resolve,
        });
        view.frame.inert=true;
        view.frame.title='Checking '+app.title;
        view.frame.style.cssText='width:100%;height:100%;border:0';
        signal.addEventListener('abort',stop,{once:true});
        await ready.promise;
        if(view.path!==path)throw Error('Replay route changed.');
      } catch(error) { view?.destroy();holder.remove();throw error; }
      return {
        async restore(bytes){ observed=(await view.request('restore',bytes)).observed;return boundary(); },
        async apply(cmd){ observed=(await view.request('perform',null,null,cmd)).observed;return boundary(); },
        observe:()=>observed,
        checkpoint:async()=> (await view.request('save')).bytes,
        close(){signal.removeEventListener('abort',stop);view.destroy();holder.remove()},
      };
    },
  });
}

// A transition is the change between its two immutable documents. Applying
// the second transition first requires transporting that edit to the old base.
// Overlap is a blocked permutation, never a successful comparison.
export function documentProcess(build,validate) {
  return replayableProcess({build,surface:'Document and pixels',open:async()=>{
    let state;
    return {
      restore(bytes){state=bytes;return boundary()},
      observe:()=>fingerprint(state),
      async apply({from,to}){
        if(await guiSameCheckpoint(state,from)) state=to;
        else {
          const result=await reconcileGuiCheckpoint(from,to,state);
          if(!result.bytes)throw Object.assign(Error('Overlapping edits.'),{blocked:true});
          state=result.bytes;
        }
        await validate(state);
        return boundary();
      },
      checkpoint:()=>state,close(){},
    };
  }});
}

export function inspectGuiPair({lab,app,branch,saves,stage,validate}) {
  if(!lab || branch.entries.length<3)return;
  const b=branch.entries.at(-1),a=branch.entries.find(p=>p.id===b.parent);
  const base=a && branch.entries.find(p=>p.id===a.parent);
  if(!base || a.path!==b.path || base.path!==b.path)return;
  const pair=[a,b].map(p=>actionClass(app,p.action));
  const cmds=[a,b].map(p=>p.action?.kind==='input' && guiCommand(p.action.command));
  const expected=[base,a,b].map(p=>p.action?.observed);
  const interactive=cmds.every(Boolean) && expected.every(Boolean);
  if(!interactive && !(app.project==='json'||a.action?.reconcile && b.action?.reconcile))return;
  const job={id:b.id,point:b.id,build:app.build,pair,type:'gui',branch:{...branch,entries:[base,a,b]}};
  lab.submit(job,async ({branch,build},lifetime)=>{
    const [base,a,b]=branch.entries;
    const signal=AbortSignal.any([lifetime,AbortSignal.timeout(60000)]);
    const checkpoint={build,state:await saves.load(branch,base,app)};
    const commands=[a,b].map(p=>p.action?.kind==='input' && guiCommand(p.action.command));
    const observations=branch.entries.map(p=>p.action?.observed);
    if(commands.every(Boolean) && observations.every(Boolean)){
      try {
        return await frameProcess(app,b.path,stage).experiment({checkpoint,actions:commands,swap:true,expected:observations,signal});
      } catch(error) {
        if(/cannot slide|needs a decision|unavailable at this position/i.test(error.message))
          return {surface:'Application command',outcome:'blocked'};
        throw error;
      }
    }
    const [middle,end]=await Promise.all([a,b].map(p=>saves.load(branch,p,app)));
    try {
      const result=await documentProcess(build,bytes=>validate(bytes,b.path)).experiment({
        checkpoint,actions:[{from:checkpoint.state,to:middle},{from:middle,to:end}],swap:true,capture:true,signal,
        expected:branch.entries.map(p=>p.digest),
      });
      if(await guiSameCheckpoint(result.forward.state,result.reverse.state))result.outcome='matched';
      return result;
    } catch(error) {
      if(error.blocked)return {surface:'Document and pixels',outcome:'blocked'};
      throw error;
    }
  });
}

// Run only the local interpreter command, once, on a fresh copy of the
// accepted tip. The caller still verifies a save/restore before submitting.
export async function replayAtHead(app,stage,head,bytes,action,signal){
  const cmd=action?.kind==='input' && guiCommand(action.command);
  if(!cmd || !action.observed || !head.action?.observed)throw Error('Missing replayable input or observation.');
  const result=await frameProcess(app,head.path,stage).experiment({
    checkpoint:{build:app.build,state:bytes},expected:[head.action.observed],
    actions:[cmd],signal,capture:true,
  });
  return {bytes:result.forward.state,observed:result.forward.trace[1]};
}
