import { nanoExitController } from '../../../dist/kit/templates/desktop/nano-exit.mjs';
import { createPredictiveEcho, predictTerminalInput } from '../../../dist/kit/helpers/predictive-echo.mjs';
import { editorGrid, isNanoEditor } from '../../../dist/kit/templates/desktop/interaction-policy.mjs';

// Keep a parsed copy of guest output. Only the real terminal receives
// provisional edits. Never feed native responses back into the guest.
/**
 * @param {string} appName
 * @param {{ write(data: string): unknown }} out
 * @param {() => { cols: number, rows: number }} size
 * @param {(data: string) => unknown} send
 * @param {(action: string, name?: string) => boolean} [transact]
 */
export async function nativeGrid(appName, out, size, send, transact) {
  if (!isNanoEditor(appName)) return null;
  const {default:{Terminal}}=await import('@xterm/headless');
  const term=new Terminal({...size(),allowProposedApi:true,scrollback:0});
  const predictor=createPredictiveEcho();
  // The prompt occupies Nano's status row. Preserve the editing cursor
  // and restore the guest row before applying any further screen deltas.
  let message='', visible=false;
  function status(/** @type {string} */ text) {
    out.write('\x1b7\x1b['+(term.rows-2)+';1H\x1b[0m\x1b[2K'+text.slice(0,term.cols-1)+'\x1b8');
  }
  function hide() {
    if (!visible) return;
    const b=term.buffer.active;
    status(b.getLine(b.baseY+term.rows-3)?.translateToString(true)??'');
    visible=false;
  }
  function show() {
    if (!message) return;
    status(message);
    visible=true;
  }
  let closing = '';
  const exit=nanoExitController(/** @type {import('../../../dist/kit/templates/desktop/nano-exit.mjs').NanoTerminal} the controller never focuses it */ (/** @type {unknown} */ (term)),send,{
    transact(/** @type {string} */ action, /** @type {string=} */ name) {
      if (!transact?.(action,name)) return false;
      closing = action === 'save' ? 'Saving and closing…' : 'Closing…';
      return true;
    },
    afterFrame:(/** @type {() => void} */ callback)=>callback(),
    hide(){ hide(); message=''; },
    show(/** @type {string} */ text, /** @type {string[][]} */ ...choices) {
      message=[text,...choices.filter(([key])=>key!=='edit').map(([,label])=>label)].join('  ');
      show();
    },
  });
  let offset=0, painted=false, insertOnly=true;
  return {
    input(/** @type {string} */ data) {
      const handled = exit.input(data);
      if (closing) { message = closing; show(); }
      return handled;
    },
    get choosing(){return exit.active;},
    reset:exit.reset,
    get painted() { return painted; },
    async frame(/** @type {string | Uint8Array | undefined} */ bytes, /** @type {boolean=} */ reset) {
      if (reset) term.reset();
      const {cols,rows}=size();
      if (term.cols!==cols || term.rows!==rows) term.resize(cols,rows);
      if (bytes) await new Promise((/** @type {(value?: unknown) => void} */ resolve)=>term.write(bytes,()=>resolve()));
    },
    rendered() { exit.rendered(); show(); },
    predict(/** @type {string} */ data) {
      if (!editorGrid(appName,term)) return false;
      const edit=/** @type {{ displayBytes: string, delta: number } | null} without `getLineTty` the answer is a cursor edit */ (predictTerminalInput(predictor,term,data,{offset}));
      if (!edit) return false;
      if (!painted) {
        const buf=term.buffer.active;
        insertOnly=!buf.getLine(buf.baseY+buf.cursorY)?.translateToString(true,buf.cursorX);
      }
      insertOnly &&= edit.delta>0 && !data.startsWith('\x1b');
      painted=true;
      offset+=edit.delta;
      out.write(edit.displayBytes);
      return true;
    },
    restore() {
      hide();
      if (!painted) return false;
      predictor.reconcileStream('','');
      if (insertOnly) out.write('\x1b['+offset+'D\x1b[K');
      painted=false;
      offset=0;
      return !insertOnly;
    },
    dispose(){exit.reset();term.dispose();},
  };
}
