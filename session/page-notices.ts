// The page's one notice for things a person should know and can do something about: a change the
// page refused (session/refused-writes.ts), a part of the page that did not load. Small and calm:
// one box at the bottom holds every entry, nothing shows while there is none, and nothing waits,
// polls or asks the host.
//
//   const remove = showPageNotice({ id, title, advice, actions, details, group, onDismiss });
//
// Any module in the tab calls it, whichever copy of this file it was bundled with: the entries are
// kept once per document. The box lives in its own shadow root (as the runtime's notices do), styled
// by the page's design-system tokens, so page styles neither hide nor restyle it.

export interface PageNoticeAction {
  /** A verb: "Send again". */
  readonly label: string;
  /** The entry goes once this resolves; when it throws, the entry stays and says why. */
  readonly run: () => unknown;
  readonly primary?: boolean;
  /** Said in place of the label for a moment, and the entry stays: "Copied". */
  readonly done?: string;
}

/** One thing to tell. Every text is plain text. */
export interface PageNotice {
  /** One entry per id: the same id again replaces the entry (`refused:<operation>`, `extension:<name>`). */
  readonly id: string;
  /** What happened, in plain words, one sentence. */
  readonly title: string;
  /** What to do about it, in plain words. */
  readonly advice?: string;
  /** What the person can do here. "Dismiss" is always there. */
  readonly actions?: readonly PageNoticeAction[];
  /** For whoever wants to know more, folded: codes, names, an error's text. */
  readonly details?: string;
  /** What several of its kind are called after their number: "changes were not saved". */
  readonly group?: string;
  /** The person dismissed it. */
  readonly onDismiss?: () => unknown;
}

interface Notices {
  readonly entries: Map<string, PageNotice>;
  readonly listeners: Set<() => void>;
  box: HTMLElement | null;
}

const KEY = Symbol.for('tendriller.page-notices');
const notices = (): Notices => {
  const held = globalThis as unknown as Record<symbol, Notices | undefined>;
  return held[KEY] ??= { entries: new Map(), listeners: new Set(), box: null };
};

/**
 * Show `notice` until the person dismisses it, one of its actions succeeds, or the returned
 * function takes it away. Without a document (a Worker, Node) it is only kept (`pageNotices`).
 */
export function showPageNotice(notice: PageNotice): () => void {
  const all = notices();
  all.entries.set(notice.id, notice);
  changed();
  return () => { if (all.entries.get(notice.id) === notice) removePageNotice(notice.id); };
}

/** Take the entry `id` away, without its `onDismiss`. */
export function removePageNotice(id: string): void {
  if (notices().entries.delete(id)) changed();
}

/** The entries shown now, oldest first. */
export const pageNotices = (): readonly PageNotice[] => [...notices().entries.values()];

function changed(): void {
  const all = notices();
  if (typeof document === 'undefined') return;
  if (all.entries.size === 0) { all.box?.remove(); all.box = null; return; }
  // Beside the body, which a page may replace
  all.box ??= mount(all);
  if (!all.box.isConnected) document.documentElement.append(all.box);
  for (const listener of all.listeners) listener();
}

// The page's design-system tokens (`--ds-*`), with the design system's own defaults behind them.
// Where the page is too narrow for both, it stands above the runtime's controls; and always above the
// line about the person's name (runtime/src/name-notice.ts), which measures itself
const STYLE = `:host{font:15px/1.5 var(--ds-font,system-ui,sans-serif);--ink:var(--ds-ink,#14201b);--muted:var(--ds-muted,#5b6b63);--surface:var(--ds-surface,#fff);--line:var(--ds-line,#e3e8e5);--soft:var(--ds-surface-2,rgba(20,32,27,.06))}
@media (prefers-color-scheme:dark){:host{--ink:var(--ds-ink,#eef3f0);--muted:var(--ds-muted,#9fb0a7);--surface:var(--ds-surface,#161d1a);--line:var(--ds-line,#26332d);--soft:var(--ds-surface-2,rgba(238,243,240,.08))}}
*{box-sizing:border-box}
.n{position:fixed;inset:auto 12px calc(max(var(--tendril-notice-bottom,12px),env(safe-area-inset-bottom)) + var(--tendril-name-notice-height,0px)) 12px;z-index:2147483644;max-width:34rem;max-height:min(60vh,26rem);margin:0 auto;display:flex;flex-direction:column;border-radius:var(--ds-r,14px);background:var(--surface);color:var(--ink);border:1px solid var(--line);box-shadow:var(--ds-shadow,0 6px 20px rgba(15,26,21,.10))}
.top{display:flex;align-items:center;gap:.35rem;padding:.45rem .6rem .45rem .95rem;min-height:2.75rem}.top p{flex:1;font-weight:600}
ul{list-style:none;margin:0;padding:0;overflow:auto;overscroll-behavior:contain}li{padding:.7rem .6rem .5rem .95rem}li+li,.top+ul>li:first-child{border-top:1px solid var(--line)}
p{margin:0;overflow-wrap:anywhere}.title{font-weight:600}.advice{color:var(--muted)}
.acts{display:flex;flex-wrap:wrap;gap:.15rem .35rem;margin:.3rem 0 0 -.7rem;align-items:center}
button{font:inherit;font-size:.84rem;font-weight:600;min-height:2rem;padding:.3rem .7rem;border:0;border-radius:9px;background:transparent;color:var(--muted);cursor:pointer}
button:hover{background:var(--soft);color:var(--ink)}button:disabled{opacity:.6;cursor:default}
button.primary{margin-inline-start:.7rem;background:var(--ds-accent,#146c4a);color:var(--ds-on-accent,#fff)}button.primary:hover{background:var(--ds-accent-hover,#0f583c);color:var(--ds-on-accent,#fff)}
button:focus-visible,summary:focus-visible{outline:2px solid var(--ds-ring,var(--ds-accent,#146c4a));outline-offset:2px}
details{font-size:.84rem;color:var(--muted);margin-top:.2rem}summary{cursor:pointer;width:max-content;min-height:1.6rem;border-radius:6px}
pre{margin:.2rem 0 .3rem;padding:.5rem .6rem;border-radius:9px;background:var(--soft);font:.78rem/1.5 var(--ds-mono,ui-monospace,monospace);white-space:pre-wrap;overflow-wrap:anywhere}
.err{font-size:.84rem;font-weight:600;color:var(--ds-danger,#b42318)}
@media (max-width:52rem){.n{bottom:calc(max(var(--tendril-notice-bottom,calc(var(--tendril-utility-height,0px) + var(--tendril-utility-inset-bottom,0px) + 22px)),env(safe-area-inset-bottom)) + var(--tendril-name-notice-height,0px))}}
@media (prefers-color-scheme:dark){.err{color:var(--ds-danger,#ff9d92)}}`;

function mount(all: Notices): HTMLElement {
  const holder = document.createElement('div');
  holder.dataset.tendrilNotices = '';
  const root = holder.attachShadow({ mode: 'open' });
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
    const made = document.createElement(tag);
    if (className) made.className = className;
    if (text) made.textContent = text;
    return made;
  };
  const button = (label: string, onClick: () => unknown, primary = false): HTMLButtonElement => {
    const made = node('button', primary ? 'primary' : '', label);
    made.type = 'button';
    made.addEventListener('click', onClick);
    return made;
  };
  const box = node('section', 'n');
  box.setAttribute('aria-label', 'Notices from this page');
  // Read out as they come, without taking the focus
  box.setAttribute('role', 'status');
  const head = node('div', 'top');
  const count = node('p');
  const list = node('ul');
  let open = false;
  const fold = button('Show', () => { open = !open; render(); });
  const dismissAll = button('Dismiss all', () => { for (const notice of [...all.entries.values()]) dismiss(notice); });
  head.append(count, fold, dismissAll);
  root.append(Object.assign(node('style'), { textContent: STYLE }), box);

  const dismiss = (notice: PageNotice): void => {
    if (all.entries.get(notice.id) === notice) removePageNotice(notice.id);
    try { void Promise.resolve(notice.onDismiss?.()).catch(() => {}); } catch { /* It is gone from here all the same */ }
  };
  const item = (notice: PageNotice): HTMLElement => {
    const li = node('li');
    const acts = node('div', 'acts');
    const error = node('p', 'err');
    li.dataset.notice = notice.id;
    li.append(node('p', 'title', notice.title));
    if (notice.advice) li.append(node('p', 'advice', notice.advice));
    for (const action of notice.actions ?? []) {
      const act = button(action.label, async () => {
        act.disabled = true; error.remove();
        try {
          await action.run();
          if (action.done === undefined) { if (all.entries.get(notice.id) === notice) removePageNotice(notice.id); return; }
          act.textContent = action.done;
          setTimeout(() => { act.textContent = action.label; }, 2000);
        } catch (caught) {
          error.textContent = (caught as { message?: string } | null)?.message || 'That did not work. Try again.';
          acts.before(error);
        }
        act.disabled = false;
      }, action.primary);
      acts.append(act);
    }
    acts.append(button('Dismiss', () => dismiss(notice)));
    li.append(acts);
    if (notice.details) {
      const more = node('details');
      more.append(node('summary', '', 'Details'), node('pre', '', notice.details));
      li.append(more);
    }
    return li;
  };
  // An entry keeps its node, so its open details, focus and running action, while others come and go
  const items = new Map<PageNotice, HTMLElement>();
  const render = (): void => {
    const entries = [...all.entries.values()];
    for (const notice of [...items.keys()]) if (all.entries.get(notice.id) !== notice) items.delete(notice);
    for (const notice of entries) if (!items.has(notice)) items.set(notice, item(notice));
    const several = entries.length > 1;
    const groups = new Set(entries.map(e => e.group));
    count.textContent = `${entries.length} ${groups.size === 1 && entries[0]?.group ? entries[0].group : 'things to look at'}`;
    fold.textContent = open ? 'Hide' : 'Show';
    fold.setAttribute('aria-expanded', String(open));
    list.replaceChildren(...entries.map(notice => items.get(notice)!));
    box.replaceChildren(...(several ? [head] : []), ...(several && !open ? [] : [list]));
  };
  all.listeners.clear();
  all.listeners.add(render);
  render();
  return holder;
}
