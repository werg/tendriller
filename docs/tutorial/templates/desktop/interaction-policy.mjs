import { posixTerminalInputPolicy, terminalPreviewBarrier } from '@chronolog/wasm-os/proc-interactions';

export { terminalPreviewBarrier };

// Scheduling hints for a staged interaction. Delegates to upstream POSIX TTY discipline
// (`posixTerminalInputPolicy`) so every POSIX program automatically flushes VFS writes on submit
// and canonical cooked REPLs defer per-keystroke Wasm previews without app-specific hardcoding.
export function terminalInputPolicy({ appName, data, tty, prompt = '' }) {
  return posixTerminalInputPolicy({ data, tty, prompt, stagedEditor: isNanoEditor(appName) });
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
