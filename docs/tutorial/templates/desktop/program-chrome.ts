// SPDX-License-Identifier: MIT
// What a terminal program shows outside its terminal on the Desktop: its title and progress beside
// the window's own name, its notifications among the Desktop's, and a mark on a window that rang
// while it was not in front.
import { toast } from './desktop-design.ts';

/**
 * The line beside the window's own name, in the window that holds `body`. A program's words never
 * stand alone: its name, which it does not choose, comes first.
 */
export function programTitle(body: Element): (name: string, title: string | null, percent: number | null) => void {
  const own = body.closest('.wm-window')?.querySelector('.wm-title');
  let line: HTMLSpanElement | null = null;
  return (name, title, percent) => {
    if (title === null && percent === null) { line?.remove(); line = null; return; }
    if (!own) return;
    if (!line) {
      line = own.ownerDocument.createElement('span');
      line.className = 'wm-program-title';
      own.after(line);
    }
    line.textContent = `${name}${title === null ? '' : `: ${title}`}${percent === null ? '' : ` · ${percent}%`}`;
    line.title = line.textContent;
  };
}

/** Say a program's notification, as plain text under its name; `show` brings its window forward. */
export function programNotice(name: string, { title, body }: { title: string; body: string }, others: number, show: () => unknown): void {
  const said = [title, body].filter(Boolean).join(' — ');
  toast(`${name}: ${said}${others ? ` (and ${others} more)` : ''}`, { tone: 'info', actions: [{ text: 'Show', onClick: () => show() }] });
}

/** Mark the window that holds `body` until it is in front, unless it is. */
export function wantAttention(body: Element): void {
  const el = body.closest<HTMLElement>('.wm-window');
  if (!el || (el.classList.contains('focused') && el.ownerDocument.hasFocus())) return;
  const doc = el.ownerDocument;
  const marked = [el, ...doc.querySelectorAll<HTMLElement>(`#window-tabs [data-tab-win-id="${CSS.escape(el.dataset.winId ?? '')}"]`)];
  for (const item of marked) item.dataset.attention = '';
  const seen = (): void => {
    if (!el.classList.contains('focused') || !doc.hasFocus()) return;
    for (const item of marked) delete item.dataset.attention;
    observer.disconnect();
    doc.defaultView?.removeEventListener('focus', seen);
    el.removeEventListener('pointerdown', seen);
  };
  const observer = new MutationObserver(seen);
  observer.observe(el, { attributes: true, attributeFilter: ['class'] });
  doc.defaultView?.addEventListener('focus', seen);
  el.addEventListener('pointerdown', seen);
}
