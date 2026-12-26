// The meeting record (?view=notes): decisions, action items, notes and the saved transcript, over the same
// Chronolog state as the call. Readable after the call too: share this view's link with anyone on the page.
// Entries carry their author's key; people are named by the page's members (the name each chose), and a
// member without a name shows as "Anonymous · <alias>".
import { anonymousLabel, memberLabels, type NamedMember } from '@tendriller/kit/helpers/member-names';
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import type { SlotContext } from '@tendriller/core/contract';
import type { CallNote, MediaRoom } from '@tendriller/kit/ui/call-room';
import type { CallUtterance } from '@tendriller/kit/media/call-room';

const CSS = `
  :host{display:block;color:var(--ds-ink,#162022);font:inherit}
  .notes{padding:16px;display:grid;gap:16px}
  .head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px}
  h3{margin:0;font-size:1.05rem}
  .meta{font-size:.8rem;color:var(--ds-muted,#5a676b)}
  section{display:grid;gap:6px}
  h4{margin:0;font-size:.74rem;letter-spacing:.06em;text-transform:uppercase;color:var(--ds-muted,#5a676b);display:flex;gap:6px;align-items:center}
  ul{list-style:none;margin:0;padding:0;display:grid;gap:6px}
  li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 10px;padding:9px 12px;border-radius:12px;background:var(--ds-surface-2,#f3efe6);border:1px solid var(--ds-line,#e2dfd7)}
  li .k{grid-row:1/3}
  li .t{overflow-wrap:anywhere}
  li .m{font-size:.75rem;color:var(--ds-muted,#5a676b)}
  details{border:1px solid var(--ds-line,#e2dfd7);border-radius:14px;padding:8px 12px}
  summary{cursor:pointer;font-weight:650}
  .line{padding:6px 0;border-top:1px solid var(--ds-line,#e2dfd7);overflow-wrap:anywhere}
  .line:first-of-type{border-top:0}
  .line b{font-weight:650}.line span{color:var(--ds-muted,#5a676b);font-size:.78rem;margin-left:6px}
  .empty{display:grid;justify-items:center;gap:6px;text-align:center;padding:2rem 1rem;color:var(--ds-muted,#5a676b)}
  .empty .big{font-size:2rem}
`;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string | null)[]
): HTMLElementTagNameMap[K] {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter((c): c is Node | string => c != null));
  return n;
}

const LANES: readonly [string, string, string][] = [['decision', 'Decisions', '✅'], ['action', 'Action items', '🎯'], ['note', 'Notes', '📝']];
const when = (ms: number): string => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/** What the call page hands a shared view as `ctx.app`. */
interface CallApp {
  session?: BrowserPageSession;
  room?: MediaRoom;
  callId?: string;
}

interface CallState {
  notes?: CallNote[];
  utterances?: CallUtterance[];
}

export function mount(root: HTMLElement | ShadowRoot, ctx: SlotContext<CallApp>): () => void {
  const meta = h('span', { className: 'meta' }, 'Opening…');
  const body = h('div', { className: 'notes' });
  root.append(h('style', { textContent: CSS }), h('div', { className: 'notes' }, h('div', { className: 'head' }, h('h3', {}, 'Meeting record'), meta), body));

  const session = ctx.app?.session;
  const callId = ctx.app?.callId ?? 'main';
  const refresh = async (): Promise<void> => {
    if (ctx.signal.aborted || typeof session?.query !== 'function') return;
    try {
      const [reply, members] = await Promise.all([
        session.query('callState', { callId }),
        typeof session.members === 'function' ? Promise.resolve(session.members()).catch(() => []) : [],
      ]);
      if (ctx.signal.aborted) return;
      const labels = memberLabels(members as NamedMember[]);
      const nameOf = (key: string | null | undefined): string => labels.get(String(key ?? '').toLowerCase()) ?? anonymousLabel(key);
      const state = (reply as { value?: CallState } | undefined)?.value;
      const notes = state?.notes ?? [], lines = state?.utterances ?? [];
      meta.textContent = notes.length || lines.length ? `${notes.length} noted · ${lines.length} saved lines` : 'Nothing yet';
      if (!notes.length && !lines.length) {
        body.replaceChildren(h('div', { className: 'empty' }, h('span', { className: 'big' }, '📝'), h('b', {}, 'Nothing recorded yet'),
          h('span', {}, 'During a call, add notes, decisions and actions from the Notes tab, or turn on “Save transcript”. They show up here for everyone on the page.')));
        return;
      }
      // replaceChildren writes a null as the text "null": drop the empty lanes first.
      body.replaceChildren(...[
        ...LANES.map(([kind, title, mark]) => {
          const items = notes.filter(n => n.kind === kind);
          return items.length ? h('section', {}, h('h4', {}, `${mark} ${title}`), h('ul', {}, ...items.map(n => h('li', {}, h('span', { className: 'k' }, mark), h('span', { className: 't' }, n.text), h('span', { className: 'm' }, `${nameOf(n.author)} · ${when(n.atMs)}`))))) : null;
        }),
        lines.length ? h('details', {}, h('summary', {}, `Saved transcript (${lines.length} lines)`),
          ...lines.slice(-200).map(u => h('div', { className: 'line' }, h('b', {}, nameOf(u.author)), h('span', {}, when(u.startedAtMs)), h('div', {}, u.text)))) : null,
      ].filter((part): part is HTMLElement => part !== null));
    } catch { /* the snapshot is still opening */ }
  };
  const off = typeof session?.onChange === 'function' ? session.onChange(() => { void refresh(); }) : () => {};
  void refresh();
  return () => { off(); };
}
