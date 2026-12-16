import {nanoEditor} from './interaction-policy.mjs';

// Keep choices local until the user acts. Check every answer against the
// parsed editor frame. A different menu or destination belongs to Nano.
export function nanoExit(host, terminal, send) {
  let typed = false, uncertain = false, phase = '', action = '', name = '', timer;
  const panel = document.createElement('div');
  panel.className = 'nano-exit';
  panel.hidden = true;
  const title = document.createElement('strong');
  title.setAttribute('role','status');
  host.append(panel);
  const cancel = ['\x03','^C · Cancel'];
  function show(text, ...choices) {
    title.textContent = text;
    panel.replaceChildren(title);
    for (const [key,label] of choices) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.onpointerdown = event => event.preventDefault();
      button.onclick = () => { terminal.focus(); input(key); };
      panel.append(button);
    }
    panel.hidden = false;
  }
  const row = i => {
    const b = terminal.buffer.active;
    return b.getLine(b.baseY+i)?.translateToString(true) ?? '';
  };
  const editor = () => nanoEditor({
    header:row(0),prompt:row(terminal.rows-3),footer:row(terminal.rows-2)+' '+row(terminal.rows-1),
    cursor:terminal.buffer.active.cursorY,rows:terminal.rows,typed,
  });
  // Only offer the shortcut for a fully visible, simple filename.
  const filename = () => /^\s*GNU nano\s+\S+\s+([\w./-]+)(?:\s+Modified)?\s*$/u.exec(row(0))?.[1] ?? '';
  function close() {
    clearTimeout(timer);
    phase = action = name = '';
    panel.hidden = true;
  }
  function reset() {
    close();
    typed = uncertain = false;
  }
  function input(data) {
    if (!phase) {
      if (data === '\x18' && !uncertain && editor()) {
        phase = 'choice';
        name = filename();
        show('Save modified buffer?', ['y','Y · Yes'], ['n','N · No'], cancel);
        return true;
      }
      if (/^[\x20-\x7e\r\n\t]+$/u.test(data)) typed = true;
      else if (!['\x1b[A','\x1b[B','\x1b[C','\x1b[D','\x7f','\b'].includes(data)) uncertain = true;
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
        show('Write to File: '+name, ['\r','Enter · Save'], ['edit','Edit name'], cancel);
        return true;
      }
      action = data.toLowerCase() === 'n' ? 'discard' : 'edit';
    } else {
      if (!['\r','\n','edit'].includes(data)) return true;
      action = data === 'edit' ? 'edit' : 'save';
    }
    phase = 'confirm';
    show(action === 'save' ? 'Checking before saving…' :
      action === 'discard' ? 'Checking before discarding…' : 'Opening save prompt…', cancel);
    timer = setTimeout(reset,15000);
    send('\x18');
    return true;
  }
  function finish(key) {
    reset();
    uncertain = true;
    send(key);
  }
  function rendered() {
    terminal.write('', () => {
      if (!host.isConnected) return;
      typed = uncertain = false;
      if (!phase) return;
      if (name && filename() !== name) return close();
      if (!action) {
        if (!editor()) close();
        return;
      }
      const rows = terminal.rows, prompt = row(rows-3);
      if (editor()) return;
      const question = /^Save modified buffer\?\s*$/u.test(prompt) &&
        /^\s*Y\s+Yes\b/u.test(row(rows-2)) && /^\s*N\s+No\b/u.test(row(rows-1));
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
  return {input, rendered, reset, destroy(){ reset(); panel.remove(); }};
}
