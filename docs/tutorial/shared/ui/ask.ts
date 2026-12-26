// @tendriller/kit/ui/ask — hand a piece of the page (a card, a row, a selection) to the page's chat.
//
// `askAbout({ label, data })` opens the runtime chat (`window.tendril.chat`) with an "About: …" chip
// above the composer. The next message carries `{ context: { label, data } }` in its data, then the
// chip clears; agents read it as `message.context` (`pendingMessages`, `tendril session wait`).
// `askButton(context)` is the matching button; it hides itself on a page without the chat.
import { el, useStyle } from './foundation.ts';

const STYLE = `
.ds-ask{display:inline-flex;align-items:center;gap:.3rem;min-height:1.85rem;padding:.2rem .6rem .2rem .5rem;border:0;border-radius:999px;background:transparent;color:var(--ds-muted);font:inherit;font-size:.8rem;font-weight:560;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s}
.ds-ask:hover,.ds-ask:focus-visible{background:var(--ds-accent-soft);color:var(--ds-accent-ink)}
.ds-ask svg{width:.95rem;height:.95rem;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.ds-ask[hidden]{display:none}
@media(pointer:coarse){.ds-ask{min-height:2.5rem;padding-inline:.75rem}}
`;
const MAX_LABEL = 120;

/** What the chat is asked about; `data` is any JSON value up to 16 KiB. */
export interface AskContext {
  label: string;
  data?: unknown;
}

export interface AskButtonOptions {
  text?: string;
  title?: string;
  onAsk?: ((context: AskContext) => unknown) | null;
}

/** The page's chat, when the runtime provides one. */
export const pageChat = () => (globalThis as unknown as Partial<Window>).tendril?.chat ?? null;

/**
 * Open the page chat about `context` (`{ label, data? }`); `data` is any JSON value up to 16 KiB.
 * Returns false when the page has no chat.
 */
export function askAbout(context: AskContext): boolean {
  const chat = pageChat();
  if (!chat?.configure) return false;
  const label = String(context?.label ?? '').trim().slice(0, MAX_LABEL);
  if (!label) throw new TypeError('askAbout needs a label.');
  chat.configure({ context: context.data === undefined ? { label } : { label, data: context.data } });
  chat.open();
  return true;
}

const sparkle = () => {
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', 'M12 3.5l1.7 4.6 4.6 1.7-4.6 1.7L12 16.1l-1.7-4.6-4.6-1.7 4.6-1.7zM18.5 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z');
  svg.append(path);
  return svg;
};

/**
 * A small "Ask" button that opens the chat about `context` (a `{ label, data }` or a function
 * returning one at click time). `onAsk(context)` replaces the page chat (a custom agent hand-off).
 * Without either a chat or `onAsk` the button stays hidden.
 */
export function askButton(context: AskContext | (() => AskContext), { text = 'Ask', title, onAsk = null }: AskButtonOptions = {}) {
  useStyle('ds-ask-style', STYLE);
  const current = () => (typeof context === 'function' ? context() : context);
  const button = el('button.ds-ask', {
    type: 'button',
    'aria-label': title ?? 'Ask about this in the chat',
    title: 'Ask about this in the chat',
    onclick: () => { const c = current(); if (onAsk) onAsk(c); else askAbout(c); },
  }, sparkle(), el('span', text));
  button.hidden = !onAsk && !pageChat()?.configure;
  return button;
}
