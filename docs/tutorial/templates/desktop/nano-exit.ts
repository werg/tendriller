import { editorGrid } from './interaction-policy.ts';

// Keep choices local until the user acts. Check every answer against the
// parsed editor frame. A different menu or destination belongs to Nano.

/** What Nano's exit needs of the terminal widget's screen. */
export interface NanoTerminal {
  rows: number;
  buffer: {
    active: {
      baseY: number;
      cursorY: number;
      getLine(y: number): { translateToString(trim?: boolean): string } | undefined;
    };
  };
  focus: () => unknown;
  write: (data: string, callback: () => void) => unknown;
}

export type SendInput = (data: string) => unknown;

/** Saves or discards as one checked operation; answers whether it took it over. */
export type Transact = (action: 'save' | 'discard', name: string) => unknown;

export interface NanoExitControllerOptions {
  show: (text: string, ...choices: string[][]) => unknown;
  hide: () => unknown;
  afterFrame: (callback: () => void) => unknown;
  transact?: Transact;
}

export function nanoExit(host: HTMLElement, terminal: NanoTerminal, send: SendInput, transact?: Transact) {
  const panel = document.createElement('div');
  panel.className = 'nano-exit';
  panel.hidden = true;
  const title = document.createElement('strong');
  title.setAttribute('role', 'status');
  host.append(panel);
  function show(text: string, ...choices: string[][]) {
    title.textContent = text;
    panel.replaceChildren(title);
    for (const [key = '', label = ''] of choices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onpointerdown = event => event.preventDefault();
      button.onclick = () => { terminal.focus(); controller.input(key); };
      panel.append(button);
    }
    panel.hidden = false;
  }
  const controller = nanoExitController(terminal, send, {
    transact, show, hide: () => { panel.hidden = true; },
    afterFrame: (callback: () => void) => terminal.write('', () => { if (host.isConnected) callback(); }),
  });
  return { ...controller, destroy() { controller.reset(); panel.remove(); } };
}

export function nanoExitController(terminal: NanoTerminal, send: SendInput, { show, hide, afterFrame, transact }: NanoExitControllerOptions) {
  let typed = false, uncertain = false, phase = '', action = '', name = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = ['\x03', '^C · Cancel'];
  const row = (i: number) => {
    const b = terminal.buffer.active;
    return b.getLine(b.baseY + i)?.translateToString(true) ?? '';
  };
  const editor = () => editorGrid('nano', terminal, typed);
  // Only offer the shortcut for a fully visible, simple filename.
  const filename = () => /^\s*GNU nano\s+\S+\s+([\w./-]+)(?:\s+Modified)?\s*$/u.exec(row(0))?.[1] ?? '';
  function close() {
    clearTimeout(timer);
    phase = action = name = '';
    hide();
  }
  function reset() {
    close();
    typed = uncertain = false;
  }
  function input(data: string): boolean {
    // A terminal can deliver adjacent keypresses in one read. Split only a
    // complete, recognized choice sequence on the editor's normal screen.
    if (data.length > 1 && !action && (
      (!phase && /^\x18(?:[yY][\r\n]?|[nN])$/u.test(data) && !uncertain && editor() && filename()) ||
      (phase === 'choice' && name && /^[yY][\r\n]$/u.test(data))
    )) {
      for (const key of data) input(key);
      return true;
    }
    if (!phase) {
      if (data === '\x18' && !uncertain && editor()) {
        phase = 'choice';
        name = filename();
        show('Save modified buffer?', ['y', 'Y · Yes'], ['n', 'N · No'], cancel);
        return true;
      }
      if (/^[\x20-\x7e\r\n\t]+$/u.test(data)) typed = true;
      else if (!['\x1b[A', '\x1b[B', '\x1b[C', '\x1b[D', '\x7f', '\b'].includes(data)) uncertain = true;
      return false;
    }
    if (data === '\x03' || data === '\x1b') {
      // If Ctrl-X is in flight, cancel only at a verified Nano prompt.
      if (action) {
        action = 'cancel';
        show('Cancelling…');
      } else close();
      return true;
    }
    if (action) return true;
    if (phase === 'choice') {
      if (!/^[yYnN]$/u.test(data)) return true;
      if (name && data.toLowerCase() === 'y') {
        phase = 'destination';
        show('Write to File: ' + name, ['\r', 'Enter · Save'], ['edit', 'Edit name'], cancel);
        return true;
      }
      action = data.toLowerCase() === 'n' ? 'discard' : 'edit';
    } else {
      if (!['\r', '\n', 'edit'].includes(data)) return true;
      action = data === 'edit' ? 'edit' : 'save';
    }
    // The guest must reach each real prompt in this order or the entire
    // operation is refused. No unverified answer gets retried as plain input.
    if ((action === 'save' || action === 'discard') && transact?.(action, name)) {
      reset();
      uncertain = true;
      return true;
    }
    phase = 'confirm';
    show(action === 'save' ? 'Checking before saving…' :
      action === 'discard' ? 'Checking before discarding…' : 'Opening save prompt…', cancel);
    timer = setTimeout(reset, 15000);
    send('\x18');
    return true;
  }
  function finish(key: string) {
    reset();
    uncertain = true;
    send(key);
  }
  function rendered() {
    afterFrame(() => {
      if (!phase) {
        typed = uncertain = false;
        return;
      }
      if (name && filename() !== name) return reset();
      if (!action) {
        if (!editorGrid('nano', terminal, true)) reset();
        return;
      }
      const rows = terminal.rows, prompt = row(rows - 3);
      if (editorGrid('nano', terminal, true)) return;
      const question = /^Save modified buffer\?\s*$/u.test(prompt) &&
        /^\s*Y\s+Yes\b/u.test(row(rows - 2)) && /^\s*N\s+No\b/u.test(row(rows - 1));
      if (phase === 'confirm' && question) {
        if (action === 'cancel') return finish('\x03');
        if (action === 'discard') return finish('n');
        if (action === 'edit') return finish('y');
        phase = 'write';
        send('y');
        return;
      }
      if (phase === 'write') {
        if (question) return;
        const target = /^(?:Write to File|File Name to Write):\s+(\S+)\s*$/u.exec(prompt)?.[1];
        if (target === name) return finish(action === 'cancel' ? '\x03' : '\r');
      }
      close();
    });
  }
  return { input, rendered, reset, get active(): boolean { return Boolean(phase); } };
}

export interface EditorExitStep {
  data: string;
  expect: { status: string; lines?: string[]; tail?: string; write?: string };
}

// Describe the interaction, not the resulting file. Only the guest can
// choose the bytes, and the reducer checks the destination again at commit.
export function editorExit(
  proc: { fileGuard?: { path: string } | null; argv?: string[] } | null | undefined,
  action: string,
  name: string | null | undefined,
) {
  if (!proc?.fileGuard || !name || proc.argv?.[1] !== name || !['save', 'discard'].includes(action)) return null;
  const steps: EditorExitStep[] = [{ data: '\x18', expect: { status: 'stdin', lines: ['Save modified buffer?', 'Y Yes', 'N No'] } }];
  if (action === 'discard') steps.push({ data: 'n', expect: { status: 'exited' } });
  else steps.push({ data: 'y', expect: { status: 'stdin', tail: 'Write to File: ' + name } },
    { data: '\r', expect: { status: 'exited', write: proc.fileGuard.path } });
  return { opKind: 'interaction', steps, barrier: true, flushVfs: action === 'save' };
}
