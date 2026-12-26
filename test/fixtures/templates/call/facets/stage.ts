// Hot-swappable live stage facet. An agent can edit this file and publish mid-call: Tendriller diffs the
// manifest and swaps this module live inside its Shadow DOM without reloading the call or dropping media.
// Design tokens (--ds-*) inherit into the shadow root, so this view matches the page in light and dark.
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import type { SlotContext } from '@tendriller/core/contract';
import type { CallNote, MediaRoom } from '@tendriller/kit/ui/call-room';

const CSS = `
  :host{display:block;color:var(--ds-ink,#162022);font:inherit}
  .stage{padding:16px;display:grid;gap:14px}
  .head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px}
  h3{margin:0;font-size:1.05rem}
  .meta{font-size:.78rem;color:var(--ds-muted,#5a676b)}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr));gap:10px}
  .stat{padding:12px 14px;border-radius:14px;background:var(--ds-surface-2,#f3efe6);border:1px solid var(--ds-line,#e2dfd7)}
  .stat b{display:block;font-size:1.6rem;line-height:1.1;font-variant-numeric:tabular-nums}
  .stat span{font-size:.8rem;color:var(--ds-muted,#5a676b)}
  .lane{display:grid;gap:6px}
  .lane h4{margin:0;font-size:.74rem;letter-spacing:.06em;text-transform:uppercase;color:var(--ds-muted,#5a676b)}
  .item{display:flex;gap:8px;align-items:flex-start;padding:8px 10px;border-radius:12px;border:1px solid var(--ds-line,#e2dfd7);background:var(--ds-surface,#fff);overflow-wrap:anywhere}
  .hint{margin:0;display:grid;grid-template-columns:auto 1fr;gap:4px 10px;align-items:start;padding:12px 14px;border-radius:14px;border:1px dashed var(--ds-line-strong,#cfc9bc);color:var(--ds-muted,#5a676b);font-size:.88rem;line-height:1.5}
  .hint .spark{font-size:1.3rem}
  .hint code{font-size:.82rem;background:var(--ds-surface-2,#f3efe6);padding:1px 5px;border-radius:6px}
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

/** What the call page hands a shared view as `ctx.app`. */
interface CallApp {
  session?: BrowserPageSession;
  room?: MediaRoom;
  callId?: string;
}

interface CallState {
  notes?: CallNote[];
  utterances?: unknown[];
}

export function mount(root: HTMLElement | ShadowRoot, ctx: SlotContext<CallApp>): () => void {
  const people = h('b', {}, '–'), notes = h('b', {}, '–'), saved = h('b', {}, '–');
  const lanes = h('div', { className: 'lane' });
  root.append(h('style', { textContent: CSS }), h('div', { className: 'stage' },
    h('div', { className: 'head' }, h('h3', {}, 'Live stage'), h('span', { className: 'meta', title: 'This view can be replaced mid-call by publishing facets/stage.ts' }, `Version ${ctx.version}`)),
    h('div', { className: 'stats' },
      h('div', { className: 'stat' }, people, h('span', {}, 'in the call')),
      h('div', { className: 'stat' }, notes, h('span', {}, 'decisions & actions')),
      h('div', { className: 'stat' }, saved, h('span', {}, 'saved caption lines'))),
    lanes,
    h('p', { className: 'hint' }, h('span', { className: 'spark' }, '✨'),
      h('span', {}, 'Ask an agent to put something here: a diagram, a checklist, a summary of what was decided. It edits ', h('code', {}, 'facets/stage.ts'), ', publishes, and this view updates without interrupting anyone.'))));

  const session = ctx.app?.session, room = ctx.app?.room;
  const callId = ctx.app?.callId ?? 'main';
  const paintPeople = (): void => { const snap = room?.snapshot?.(); people.textContent = snap ? String(snap.joined ? snap.humans.length + 1 : snap.humans.length) : '–'; };
  const refresh = async (): Promise<void> => {
    if (ctx.signal.aborted || typeof session?.query !== 'function') return;
    try {
      const reply = (await session.query('callState', { callId })) as { value?: CallState } | undefined;
      const state = reply?.value;
      if (ctx.signal.aborted) return;
      const items = (state?.notes ?? []).filter(n => n.kind !== 'note');
      notes.textContent = String(items.length);
      saved.textContent = String(state?.utterances?.length ?? 0);
      const latest = items.slice(-4).reverse();
      lanes.replaceChildren(...(latest.length ? [h('h4', {}, 'Latest decisions & actions'), ...latest.map(n => h('div', { className: 'item' }, h('span', {}, n.kind === 'decision' ? '✅' : '🎯'), h('span', {}, n.text)))] : []));
    } catch { /* the snapshot is still opening */ }
  };
  const off = typeof session?.onChange === 'function' ? session.onChange(() => { void refresh(); }) : () => {};
  const offRoom = typeof room?.subscribe === 'function' ? room.subscribe(paintPeople) : () => {};
  paintPeople(); void refresh();
  return () => { off(); offRoom(); };
}
