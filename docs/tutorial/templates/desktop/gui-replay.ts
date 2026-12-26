import { replayableProcess } from '@tendriller/kit/helpers/interaction';
import { guiCommand } from '@tendriller/kit/helpers/gui-runtime';
import { createAppFrame, type FrameApp } from './app-frame.ts';
import type { SaveAction } from './app-saves.ts';

const boundary = (cost = 1) => ({ rest: true, effects: [], cost });

export type ReplayApp = FrameApp & { build: string; runtime?: string };

// A hidden frame of the same app build. It restores a checkpoint, applies
// commands and reports the app's own observation after each one.
export function frameProcess(app: ReplayApp, path: string, stage: HTMLElement) {
  return replayableProcess({
    build: app.build, surface: 'Application observation',
    discover: () => app.runtime === 'puzzle' ? [['menu', 'undo'], ['menu', 'redo']] : [],
    async open({ signal: given }: { signal?: AbortSignal }) {
      // The runner always passes an AbortSignal
      const signal = given as AbortSignal;
      const holder = document.createElement('div');
      holder.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
      holder.style.width = Math.max(320, stage.clientWidth) + 'px';
      holder.style.height = Math.max(300, stage.clientHeight) + 'px';
      document.body.append(holder);
      const ready = Promise.withResolvers<void>();
      let view: ReturnType<typeof createAppFrame> | undefined;
      let observed: string | undefined;
      const stop = () => { ready.reject(Error('Replay frame interrupted.')); view?.destroy(); holder.remove(); };
      try {
        signal.throwIfAborted();
        view = createAppFrame(holder, app, crypto.randomUUID(), path, {
          focus() {}, changed() {}, navigate() {}, ready: () => { ready.resolve(); },
        });
        view.frame.inert = true;
        view.frame.title = 'Checking ' + app.title;
        view.frame.style.cssText = 'width:100%;height:100%;border:0';
        signal.addEventListener('abort', stop, { once: true });
        await ready.promise;
        if (view.path !== path) throw Error('Replay route changed.');
      } catch (error) { view?.destroy(); holder.remove(); throw error; }
      const mounted = view;
      return {
        async restore(bytes: Uint8Array) { observed = (await mounted.request('restore', bytes)).observed; return boundary(); },
        async apply(cmd: unknown[]) { observed = (await mounted.request('perform', null, null, cmd)).observed; return boundary(); },
        // The runner observes after a restore
        observe: () => observed as string,
        // A save answers with bytes
        checkpoint: async () => (await mounted.request('save')).bytes as Uint8Array,
        close() { signal.removeEventListener('abort', stop); mounted.destroy(); holder.remove(); },
      };
    },
  });
}

// Run only the local interpreter command, once, on a fresh copy of the
// accepted tip. The caller still verifies a save/restore before submitting.
export async function replayAtHead(
  app: ReplayApp,
  stage: HTMLElement,
  head: { path: string; action?: { observed?: string } | null },
  bytes: Uint8Array,
  action: SaveAction | null | undefined,
  signal: AbortSignal,
) {
  const cmd = action?.kind === 'input' && guiCommand(action.command);
  if (!cmd || !action.observed || !head.action?.observed) throw Error('Missing replayable input or observation.');
  const result = await frameProcess(app, head.path, stage).experiment({
    checkpoint: { build: app.build, state: bytes }, expected: [head.action.observed],
    actions: [cmd], signal, capture: true,
  });
  return { bytes: result.forward.state, observed: result.forward.trace[1] };
}
