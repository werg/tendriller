// The page stopped at a command this device cannot finish: a "Page stopped" button in the status
// bar, hidden while the page runs. Its popover says which command, who sent it and when, and what
// happens now; whoever may take that one command back gets the button for it, which asks first, and
// everyone else reads who can. The words and the rights are the session's (`session.stopped`).
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import type { toast as DesktopToast } from './desktop-design.ts';

export type PageStops = BrowserPageSession['stopped'];
export type StoppedCommand = Awaited<ReturnType<PageStops['list']>>[number];

/** When a command was sent, by the reader's clock: `today at 5:41`, `on Dec 21 at 17:03`. */
export function sentTime(ms: number, now = Date.now()): string {
  const at = new Date(ms);
  const today = new Date(now);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === today.toDateString()) return `today at ${time}`;
  const year = at.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' as const };
  return `on ${at.toLocaleDateString([], { month: 'short', day: 'numeric', ...year })} at ${time}`;
}

export interface MountStoppedNoticeOptions {
  stopped: PageStops;
  button: HTMLElement;
  pop: HTMLElement;
  explain: (error: unknown) => { title: string; next: string } | null;
  toast?: typeof DesktopToast;
  doc?: Document;
}

export function mountStoppedNotice({ stopped, button, pop, explain, toast, doc = document }: MountStoppedNoticeOptions): { refresh(): Promise<void>; close(): void } {
  stopped.tellTime(sentTime);
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) => {
    const node = Object.assign(doc.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const press = (textContent: string, action: string, onclick: () => void, className = '') => {
    const node = make('button', { type: 'button', textContent, className, onclick });
    node.dataset.action = action;
    return node;
  };
  const hide = () => { try { pop.hidePopover?.(); } catch { /* Not open */ } };
  const status = make('small', { className: 'stopped-status' });
  status.setAttribute('role', 'status');

  let stops: readonly StoppedCommand[] = [];
  // The command being asked about, and whether taking it back is on its way
  let asking: string | null = null;
  let busy = false;
  let shown = '';
  // The toast that said so first: gone once the notice is open or the page goes on
  let told: { dismiss(): void } | undefined;
  pop.addEventListener('toggle', () => { if (pop.matches(':popover-open')) told?.dismiss(); });

  const block = (stop: StoppedCommand) => {
    const { factId, takeBack } = stop;
    if (factId !== null && takeBack.allowed && asking === factId) {
      const yes = press('Take it back', 'take-back-confirm', () => void takeBackNow(factId), 'danger');
      const no = press('Cancel', 'take-back-cancel', () => ask(null));
      yes.disabled = no.disabled = busy;
      return make('div', { className: 'stopped-command' }, make('p', { textContent: takeBack.confirm }), make('div', { className: 'pop-actions' }, yes, no));
    }
    return make('div', { className: 'stopped-command' }, make('p', { textContent: stop.title }), make('p', { textContent: stop.next }),
      ...(factId !== null && takeBack.allowed ? [make('div', { className: 'pop-actions' }, press('Take back this command', 'take-back', () => ask(factId)))] : []));
  };
  const render = () => {
    button.hidden = stops.length === 0;
    if (button.hidden) { hide(); told?.dismiss(); }
    // Drawn again only when something changed: a button keeps its focus while others write
    const now = JSON.stringify([stops, asking, busy]);
    if (now === shown) return;
    shown = now;
    pop.replaceChildren(make('h3', { id: 'stopped-title', textContent: 'This page stopped' }), ...stops.map(block), status);
  };
  const ask = (factId: string | null) => {
    asking = factId;
    status.textContent = '';
    render();
    // Cancel first: a second press of Enter takes nothing back
    (pop.querySelector(`[data-action="${factId === null ? 'take-back' : 'take-back-cancel'}"]`) as HTMLElement | null)?.focus();
  };
  const takeBackNow = async (factId: string) => {
    busy = true;
    status.textContent = 'Taking it back…';
    render();
    try {
      const done = await stopped.takeBack(factId, { confirmed: true });
      const waits = done.proposed && !done.proposed.applied;
      status.textContent = waits ? 'Asked the people who decide on this page. It is taken back once enough of them agree.' : '';
      if (!waits) toast?.(done.stopped.length ? 'The command was taken back. The page stopped again at a later one.' : 'The command was taken back. The page goes on.', { tone: 'ok' });
    } catch (error) {
      const words = explain(error);
      status.textContent = words ? `${words.title} ${words.next}` : `It could not be taken back: ${(error as Error)?.message ?? error}`;
    } finally {
      busy = false;
      asking = null;
      await refresh();
    }
  };

  let reading: Promise<void> | null = null;
  let again = false;
  let closed = false;
  const read = async () => {
    do {
      again = false;
      const next = await stopped.list();
      if (closed) return;
      const fresh = next.some(stop => !stops.some(was => was.domain === stop.domain && was.factId === stop.factId));
      stops = next;
      if (!stops.some(stop => stop.factId === asking)) asking = null;
      render();
      if (fresh && next[0]) told = toast?.(next[0].title, { tone: 'danger', duration: 12_000, action: { text: 'Show', id: 'show-stopped', onClick: () => pop.showPopover() } });
    } while (again);
  };
  const refresh = () => {
    again = true;
    return reading ??= read().finally(() => { reading = null; });
  };
  const follow = () => { refresh().catch(error => console.warn('Reading where the page stopped failed', error)); };
  const off = stopped.onChange(follow);
  follow();
  return { refresh, close() { closed = true; off(); } };
}
