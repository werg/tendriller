// Scheduling hints for a staged interaction. A barrier submits the ordered draft, never
// an extra input. The preview still decides which drive effects the operation must include.
export function terminalInputPolicy({ appName, data, tty, prompt = '' }) {
  const name = appName?.split('/').pop();
  if (isNanoEditor(name)) {
    // Only the current prompt row from the rendered terminal belongs here. The transcript
    // can still contain an earlier question, even after cancellation. Unknown prompts,
    // combined keystrokes and clipped translations wait for explicit Done or process exit.
    const save = ['\r', '\n', '\r\n'].includes(data) && /^(?:File Name to Write|Write to File):[^\r\n]*$/u.test(prompt);
    const discard = (data === 'n' || data === 'N') && /^Save modified buffer\?[ \t]*$/u.test(prompt);
    return { barrier: save || discard, flushVfs: save };
  }
  // The canonical line discipline cannot deliver this partial line yet.
  // Only defer if the widget actually succeeded at echoing these bytes.
  if (tty?.echo === true && !tty.raw && tty.blockingStdin !== false && /^[\x20-\x7f]+$/u.test(data)) {
    return { barrier: false, flushVfs: false, deferPreview: true };
  }
  const submit = /[\r\n]/u.test(data);
  const interrupt = ['\x03', '\x04', '\x11', '\x1c'].includes(data);
  return { barrier: submit || interrupt, flushVfs: name === 'pi' && submit };
}

// A clean Ctrl-X exits without prompting. Decide from the current local preview, never
// from a stale screen, another participant's draft or a historical checkpoint.
export function terminalPreviewBarrier(proc) {
  return proc?.status === 'exited' || proc?.status === 'killed';
}

export function canvasInputPolicy(action) {
  return { barrier: action?.type === 'clear' };
}

export function viewInputPolicy(action) {
  return {
    barrier: action === 'reset' || action === 'export_csv',
    replaceKey: action === 'filter' || action === 'sort' ? 'view:' + action : undefined,
  };
}

// An editor's original file can change while its save prompt is still open.
// Other write targets (including Save As) are checked from the simulated writes.
export function draftPaths(proc) {
  const [name, ...args] = proc?.argv ?? [];
  if (!isNanoEditor(name)) return [];
  const paths = [];
  for (const arg of args) {
    if (!arg || arg.startsWith('-') || arg.startsWith('+')) continue;
    const path = arg.startsWith('/') ? arg : (proc.cwd || '/mnt') + '/' + arg;
    const parts = [];
    for (const part of path.split('/')) {
      if (part === '..') parts.pop();
      else if (part && part !== '.') parts.push(part);
    }
    if (parts.shift() === 'mnt' && parts.length) paths.push('/' + parts.join('/'));
  }
  return paths;
}

// An exit choice can open without executing the program. Other Nano
// screens (including search, help, write-out and an unmodified file)
// must still receive Ctrl-X as normal.
export function nanoEditor({header, prompt, footer, cursor, rows, typed}) {
  return rows >= 6 && cursor > 0 && cursor < rows - 3 &&
    /^\s*GNU nano\s+\d/u.test(header) && /\^X\s+Exit\b/u.test(footer) &&
    (!prompt.trim() || /^\s*\[.*\]\s*$/u.test(prompt)) &&
    (typed || /\sModified\s*$/u.test(header));
}

// A raw terminal can equally well be a password reader. Only opt in
// editors whose current screen identifies an editable text area.
export const isNanoEditor = name => ['nano','rnano'].includes(name?.split('/').pop());

export function editorGrid(appName,terminal,typed=true) {
  if (!isNanoEditor(appName)) return false;
  const buf=terminal?.buffer?.active;
  if (!buf) return false;
  const row=i=>buf.getLine(buf.baseY+i)?.translateToString(true)??'';
  const {rows}=terminal;
  return nanoEditor({header:row(0),prompt:row(rows-3),footer:row(rows-2)+' '+row(rows-1),
    cursor:buf.cursorY,rows,typed});
}
