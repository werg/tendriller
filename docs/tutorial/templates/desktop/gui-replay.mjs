import { replayableProcess } from '@tendriller/kit/helpers/interaction';
import { guiCommand } from '@tendriller/kit/helpers/gui-runtime';
import { createAppFrame } from './app-frame.mjs';

const boundary = (cost=1) => ({rest:true,effects:[],cost});
/** @typedef {import('./app-frame.mjs').FrameApp & { build: string, runtime?: string }} ReplayApp */

// A hidden frame of the same app build. It restores a checkpoint, applies
// commands and reports the app's own observation after each one.
export function frameProcess(/** @type {ReplayApp} */ app,/** @type {string} */ path,/** @type {HTMLElement} */ stage) {
  return replayableProcess({
    build:app.build,surface:'Application observation',
    discover:()=>app.runtime==='puzzle' ? [['menu','undo'],['menu','redo']] : [],
    async open(/** @type {{ signal?: AbortSignal }} */ {signal: given}) {
      const signal=/** @type {AbortSignal} the runner always passes one */ (given);
      const holder=document.createElement('div');
      holder.style.cssText='position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
      holder.style.width=Math.max(320,stage.clientWidth)+'px';
      holder.style.height=Math.max(300,stage.clientHeight)+'px';
      document.body.append(holder);
      const ready=Promise.withResolvers();
      /** @type {ReturnType<typeof createAppFrame> | undefined} */
      let view;
      /** @type {string | undefined} */
      let observed;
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
      const mounted=view;
      return {
        async restore(/** @type {Uint8Array} */ bytes){ observed=(await mounted.request('restore',bytes)).observed;return boundary(); },
        async apply(/** @type {unknown[]} */ cmd){ observed=(await mounted.request('perform',null,null,cmd)).observed;return boundary(); },
        observe:()=>/** @type {string} the runner observes after a restore */ (observed),
        checkpoint:async()=> /** @type {Uint8Array} a save answers with bytes */ ((await mounted.request('save')).bytes),
        close(){signal.removeEventListener('abort',stop);mounted.destroy();holder.remove()},
      };
    },
  });
}

// Run only the local interpreter command, once, on a fresh copy of the
// accepted tip. The caller still verifies a save/restore before submitting.
/**
 * @param {ReplayApp} app
 * @param {HTMLElement} stage
 * @param {{ path: string, action?: { observed?: string } | null }} head
 * @param {Uint8Array} bytes
 * @param {import('./app-saves.mjs').SaveAction | null | undefined} action
 * @param {AbortSignal} signal
 */
export async function replayAtHead(app,stage,head,bytes,action,signal){
  const cmd=action?.kind==='input' && guiCommand(action.command);
  if(!cmd || !action.observed || !head.action?.observed)throw Error('Missing replayable input or observation.');
  const result=await frameProcess(app,head.path,stage).experiment({
    checkpoint:{build:app.build,state:bytes},expected:[head.action.observed],
    actions:[cmd],signal,capture:true,
  });
  return {bytes:result.forward.state,observed:result.forward.trace[1]};
}
