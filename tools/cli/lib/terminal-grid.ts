import { nanoExitController } from '../../../docs/tutorial/templates/desktop/nano-exit.ts';
import type { NanoTerminal } from '../../../docs/tutorial/templates/desktop/nano-exit.ts';
import { createPredictiveEcho, predictTerminalInput } from '../../../dist/kit/helpers/predictive-echo.mjs';
import { editorGrid, isNanoEditor } from '../../../docs/tutorial/templates/desktop/interaction-policy.ts';

// Keep a parsed copy of guest output. Only the real terminal receives
// provisional edits. Never feed native responses back into the guest.
export async function nativeGrid(
  appName: string,
  out: { write(data: string): unknown },
  size: () => { cols: number; rows: number },
  send: (data: string) => unknown,
  transact?: (action: string, name?: string) => boolean,
) {
  if (!isNanoEditor(appName)) return null;
  const { default: { Terminal } } = await import('@xterm/headless');
  const term = new Terminal({ ...size(), allowProposedApi: true, scrollback: 0 });
  const predictor = createPredictiveEcho();
  // The prompt occupies Nano's status row. Preserve the editing cursor
  // and restore the guest row before applying any further screen deltas.
  let message = '', visible = false;
  function status(text: string): void {
    out.write('\x1b7\x1b[' + (term.rows - 2) + ';1H\x1b[0m\x1b[2K' + text.slice(0, term.cols - 1) + '\x1b8');
  }
  function hide(): void {
    if (!visible) return;
    const b = term.buffer.active;
    status(b.getLine(b.baseY + term.rows - 3)?.translateToString(true) ?? '');
    visible = false;
  }
  function show(): void {
    if (!message) return;
    status(message);
    visible = true;
  }
  let closing = '';
  // The controller never focuses the terminal.
  const exit = nanoExitController(term as unknown as NanoTerminal, send, {
    transact(action: string, name?: string): boolean {
      if (!transact?.(action, name)) return false;
      closing = action === 'save' ? 'Saving and closing…' : 'Closing…';
      return true;
    },
    afterFrame: (callback: () => void) => callback(),
    hide() { hide(); message = ''; },
    show(text: string, ...choices: string[][]) {
      message = [text, ...choices.filter(([key]) => key !== 'edit').map(([, label]) => label)].join('  ');
      show();
    },
  });
  let offset = 0, painted = false, insertOnly = true;
  return {
    input(data: string) {
      const handled = exit.input(data);
      if (closing) { message = closing; show(); }
      return handled;
    },
    get choosing() { return exit.active; },
    reset: exit.reset,
    get painted() { return painted; },
    async frame(bytes: string | Uint8Array | undefined, reset?: boolean): Promise<void> {
      if (reset) term.reset();
      const { cols, rows } = size();
      if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
      if (bytes) await new Promise<void>(resolve => term.write(bytes, () => resolve()));
    },
    rendered() { exit.rendered(); show(); },
    predict(data: string): boolean {
      if (!editorGrid(appName, term)) return false;
      // Without `getLineTty` the answer is a cursor edit.
      const edit = predictTerminalInput(predictor, term, data, { offset }) as { displayBytes: string; delta: number } | null;
      if (!edit) return false;
      if (!painted) {
        const buf = term.buffer.active;
        insertOnly = !buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true, buf.cursorX);
      }
      insertOnly &&= edit.delta > 0 && !data.startsWith('\x1b');
      painted = true;
      offset += edit.delta;
      out.write(edit.displayBytes);
      return true;
    },
    restore(): boolean {
      hide();
      if (!painted) return false;
      predictor.reconcileStream('', '');
      if (insertOnly) out.write('\x1b[' + offset + 'D\x1b[K');
      painted = false;
      offset = 0;
      return !insertOnly;
    },
    dispose() { exit.reset(); term.dispose(); },
  };
}
