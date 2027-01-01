// SPDX-License-Identifier: MIT
// @tendriller/kit/ui/palette — Universal Command Palette (⌘K / Ctrl+K) + Interactive Agent
// Prompts (`promptInput` and `promptPick`, inspired by Rex's `rex.ui.input` & `rex.ui.pick`
// and Pi Roam's Command Menu).
//
// Zero external dependencies, accessible ARIA combobox/listbox semantics, keyboard-first
// (↑/↓, Enter, Space to toggle in multi-select, ⌘/Ctrl+Enter to confirm, Esc to dismiss),
// and responsive bottom-sheet presentation on 320px–430px mobile viewports.

import { el, useStyle } from './foundation.ts';

export type PaletteIcon =
  | 'document' | 'folder' | 'branch' | 'terminal' | 'code' | 'server' | 'database'
  | 'package' | 'globe' | 'link' | 'person' | 'tag' | 'clock' | 'star' | 'gear'
  | 'plus' | 'agent' | 'warning' | 'check' | 'error' | 'chat';

export interface PaletteItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly section?: string;
  readonly detail?: string;
  readonly icon?: PaletteIcon | string;
  readonly tone?: 'default' | 'accent' | 'warn' | 'danger' | 'ok';
  readonly keywords?: string;
  readonly selected?: boolean;
  readonly run?: () => unknown;
}

export interface PromptInputOptions {
  readonly title: string;
  readonly subtitle?: string;
  readonly placeholder?: string;
  readonly value?: string;
  readonly confirm?: string;
  readonly timeoutMs?: number;
}

export interface PromptPickOptions {
  readonly title: string;
  readonly subtitle?: string;
  readonly placeholder?: string;
  readonly value?: string;
  readonly confirm?: string;
  readonly multiple?: boolean;
  readonly timeoutMs?: number;
  readonly items: readonly (string | PaletteItem)[];
}

export interface CommandPaletteOptions {
  readonly placeholder?: string;
  readonly shortcut?: boolean;
  readonly items: () => readonly PaletteItem[];
  readonly onOpen?: () => void;
  readonly onClose?: () => void;
}

export interface CommandPaletteHandle {
  open(initialQuery?: string): void;
  close(): void;
  isOpen(): boolean;
  destroy(): void;
}

const ICONS: Readonly<Record<string, string>> = {
  document: '📄',
  folder: '📁',
  branch: '⎇',
  terminal: '❯_',
  code: '⟨/⟩',
  server: '▣',
  database: '⛁',
  package: '📦',
  globe: '🌐',
  link: '↗',
  person: '●',
  tag: '#',
  clock: '◷',
  star: '★',
  gear: '⚙',
  plus: '+',
  agent: '✦',
  warning: '▲',
  check: '✓',
  error: '✕',
  chat: '💬',
};

const PALETTE_STYLE = `
.tp-backdrop{position:fixed;inset:0;z-index:9500;display:flex;align-items:flex-start;justify-content:center;padding:min(12vh,88px) 14px 18px;background:rgba(7,12,10,.52);backdrop-filter:blur(6px)}
.tp-backdrop[hidden]{display:none}
.tp-dialog{width:min(620px,100%);max-height:min(76vh,580px);display:flex;flex-direction:column;border-radius:16px;overflow:hidden;background:var(--ds-surface,#121a16);color:var(--ds-ink,#eef3ef);border:1px solid var(--ds-line,rgba(255,255,255,.14));box-shadow:0 24px 64px rgba(0,0,0,.42);font-family:var(--ds-font,system-ui,-apple-system,sans-serif)}
.tp-head{padding:12px 14px 10px;border-bottom:1px solid var(--ds-line,rgba(255,255,255,.1));display:flex;flex-direction:column;gap:6px}
.tp-title-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.tp-title{font-size:.92rem;font-weight:650;letter-spacing:-.01em;margin:0}
.tp-sub{font-size:.78rem;color:var(--ds-muted,#9eb0a5);margin:0}
.tp-esc{border:1px solid var(--ds-line,rgba(255,255,255,.14));background:transparent;color:var(--ds-muted,#9eb0a5);border-radius:6px;padding:2px 7px;font:600 .72rem/1.3 ui-monospace,monospace;cursor:pointer}
.tp-input-row{display:flex;align-items:center;gap:8px}
.tp-input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:inherit;font:inherit;font-size:.98rem;padding:4px 0}
.tp-input::placeholder{color:var(--ds-muted,#8ba094)}
.tp-list{flex:1;overflow-y:auto;padding:6px;display:flex;flex-direction:column;gap:2px}
.tp-sec{padding:7px 10px 3px;font-size:.7rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--ds-muted,#8ba094)}
.tp-item{width:100%;display:flex;align-items:center;gap:10px;padding:9px 10px;border:0;border-radius:10px;background:transparent;color:inherit;text-align:left;cursor:pointer;font:inherit}
.tp-item:hover,.tp-item.is-active{background:var(--ds-accent-soft,rgba(110,211,159,.14))}
.tp-item[data-tone="warn"] .tp-icon{color:#f59e0b}
.tp-item[data-tone="danger"] .tp-icon{color:#ef4444}
.tp-item[data-tone="ok"] .tp-icon{color:#22c55e}
.tp-item[data-tone="accent"] .tp-icon{color:var(--ds-accent,#6ed39f)}
.tp-check{width:18px;height:18px;border-radius:5px;border:1.5px solid var(--ds-line,rgba(255,255,255,.3));display:inline-flex;align-items:center;justify-content:center;font-size:.75rem;flex:none}
.tp-item[aria-selected="true"] .tp-check{background:var(--ds-accent,#6ed39f);border-color:var(--ds-accent,#6ed39f);color:#08100d;font-weight:800}
.tp-icon{width:22px;text-align:center;flex:none;font-size:.9rem;opacity:.9}
.tp-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.tp-label{font-size:.9rem;font-weight:560;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tp-desc{font-size:.76rem;color:var(--ds-muted,#9eb0a5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tp-detail{font-size:.74rem;color:var(--ds-muted,#9eb0a5);font-family:ui-monospace,monospace;flex:none;max-width:140px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tp-empty{padding:24px 12px;text-align:center;color:var(--ds-muted,#9eb0a5);font-size:.86rem;margin:0}
.tp-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-top:1px solid var(--ds-line,rgba(255,255,255,.1));font-size:.74rem;color:var(--ds-muted,#9eb0a5)}
.tp-confirm{border:0;border-radius:8px;padding:6px 12px;font:600 .8rem/1.2 inherit;cursor:pointer;background:var(--ds-accent,#6ed39f);color:#08100d}
@media(max-width:560px){
  .tp-backdrop{align-items:flex-end;padding:0}
  .tp-dialog{width:100%;max-height:84vh;border-radius:18px 18px 0 0;border-bottom:0}
  .tp-item{padding:11px 10px}
}
`;

/** Simple, fast subsequence + substring scorer for crisp fuzzy filtering. */
export function scorePaletteMatch(query: string, item: PaletteItem): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const hay = `${item.title} ${item.subtitle ?? ''} ${item.section ?? ''} ${item.detail ?? ''} ${item.keywords ?? ''}`.toLowerCase();
  const idx = hay.indexOf(q);
  if (idx === 0) return 1000;
  if (idx > 0) return 600 - Math.min(idx, 400);
  let qi = 0;
  let score = 0;
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] === q[qi]) {
      score += i === 0 || hay[i - 1] === ' ' || hay[i - 1] === '/' || hay[i - 1] === '-' ? 15 : 5;
      qi++;
    }
  }
  return qi === q.length ? score : 0;
}

/** How many choices a list shows; the keys move through these, and typing finds the others. */
const SHOWN = 60;

/** The choices that `query` finds, best first, as many as are shown. */
function matching(items: readonly PaletteItem[], query: string): { shown: PaletteItem[]; total: number } {
  const found = query.trim()
    ? items.map(item => ({ item, score: scorePaletteMatch(query, item) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.item)
    : items;
  return { shown: found.slice(0, SHOWN), total: found.length };
}

const moreNote = (shown: number, total: number) =>
  total > shown ? [el('p.tp-empty', `Showing ${shown} of ${total}. Type to find the others.`)] : [];

// A list that scrolls would otherwise be a stop for Tab in Chromium, though the field moves through it:
// each list has tabindex -1
let listCount = 0;
/** An id for a list, which its field names in `aria-controls`. */
const nextListId = () => `tp-list-${++listCount}`;

/** Mark row `active` of `list` without drawing it again, and tell the field's reader which it is. */
function markActive(input: HTMLElement, list: HTMLElement, active: number, { selects = true, scroll = true } = {}): void {
  input.removeAttribute('aria-activedescendant');
  for (const [idx, row] of [...list.querySelectorAll<HTMLElement>('.tp-item')].entries()) {
    const on = idx === active;
    row.classList.toggle('is-active', on);
    if (selects) row.setAttribute('aria-selected', String(on));
    if (!on) continue;
    input.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }
}

/** Keep Tab inside an open dialog: what is behind it takes no keys. */
function trapTab(ev: KeyboardEvent, dialog: HTMLElement): void {
  const stops = [...dialog.querySelectorAll<HTMLElement>('input, button:not([tabindex="-1"]):not([disabled])')];
  const first = stops[0], last = stops[stops.length - 1];
  const at = document.activeElement;
  const leaves = !dialog.contains(at) || (ev.shiftKey ? at === first : at === last);
  if (!leaves) return;
  ev.preventDefault();
  (ev.shiftKey ? last : first)?.focus();
}

function normalizePickItems(raw: readonly (string | PaletteItem)[]): PaletteItem[] {
  return raw.slice(0, 2000).map(entry =>
    typeof entry === 'string'
      ? { id: entry, title: entry }
      : { ...entry, title: entry.title || entry.id },
  );
}

/**
 * Ask the human for a single line of text in the command palette modal (Rex `rex.ui.input` style).
 * Resolves to the entered string, or `null` if cancelled or timed out.
 */
export function promptInput(options: PromptInputOptions): Promise<string | null> {
  useStyle('tendril-palette-style', PALETTE_STYLE);
  return new Promise(resolve => {
    let settled = false;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const backdrop = el('div.tp-backdrop', { role: 'presentation' });
    const input = el('input.tp-input', {
      type: 'text',
      placeholder: options.placeholder ?? 'Type a value…',
      value: options.value ?? '',
      'aria-label': options.title,
    }) as HTMLInputElement;
    const confirmBtn = el('button.tp-confirm', { type: 'button' }, options.confirm ?? 'Confirm ↩') as HTMLButtonElement;
    const closeBtn = el('button.tp-esc', { type: 'button', 'aria-label': 'Cancel' }, 'Esc') as HTMLButtonElement;

    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      prevFocus?.focus?.();
      resolve(val);
    };

    const submit = () => finish(input.value);
    const updateConfirm = () => {
      if (!options.confirm) {
        confirmBtn.textContent = input.value ? `Use “${input.value.slice(0, 28)}” ↩` : 'Submit empty ↩';
      }
    };
    input.addEventListener('input', updateConfirm);
    updateConfirm();

    const onKey = (ev: KeyboardEvent) => {
      if (ev.isComposing) return;
      if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
      else if (ev.key === 'Tab') trapTab(ev, dialog);
      // Enter on a focused button presses that button
      else if (ev.key === 'Enter' && ev.target === input) { ev.preventDefault(); submit(); }
    };

    closeBtn.addEventListener('click', () => finish(null));
    confirmBtn.addEventListener('click', submit);
    backdrop.addEventListener('click', ev => { if (ev.target === backdrop) finish(null); });

    const dialog = el('div.tp-dialog', { role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title },
      el('div.tp-head',
        el('div.tp-title-row', el('h2.tp-title', options.title), closeBtn),
        options.subtitle ? el('p.tp-sub', options.subtitle) : null,
        el('div.tp-input-row', input),
      ),
      el('div.tp-foot',
        el('span', 'Enter to submit · Esc to cancel'),
        confirmBtn,
      ),
    );
    backdrop.append(dialog);
    document.body.append(backdrop);
    document.addEventListener('keydown', onKey, true);
    input.focus();
    input.select();

    const timer = options.timeoutMs && options.timeoutMs > 0
      ? setTimeout(() => finish(null), Math.min(options.timeoutMs, 3_600_000))
      : null;
  });
}

/**
 * Show a fuzzy-filterable single- or multi-select picker modal (Rex `rex.ui.pick` style).
 * Returns the selected `id` (or `string[]` when `multiple: true`), or `null` if cancelled.
 */
export function promptPick(options: PromptPickOptions & { readonly multiple: true }): Promise<string[] | null>;
export function promptPick(options: PromptPickOptions & { readonly multiple?: false }): Promise<string | null>;
export function promptPick(options: PromptPickOptions): Promise<string | string[] | null> {
  useStyle('tendril-palette-style', PALETTE_STYLE);
  const items = normalizePickItems(options.items);
  const multiple = Boolean(options.multiple);
  const selected = new Set<string>(multiple ? items.filter(i => i.selected).map(i => i.id) : []);

  return new Promise(resolve => {
    let settled = false;
    let activeIdx = 0;
    let filtered: PaletteItem[] = [];
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const listId = nextListId();
    const backdrop = el('div.tp-backdrop', { role: 'presentation' });
    const input = el('input.tp-input', {
      type: 'text',
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': 'true',
      'aria-controls': listId,
      placeholder: options.placeholder ?? 'Filter choices…',
      value: options.value ?? '',
      'aria-label': options.title,
    }) as HTMLInputElement;
    const list = el('div.tp-list', { id: listId, role: 'listbox', tabindex: '-1', 'aria-label': options.title, 'aria-multiselectable': multiple ? 'true' : 'false' });
    const closeBtn = el('button.tp-esc', { type: 'button', 'aria-label': 'Cancel' }, 'Esc') as HTMLButtonElement;
    const confirmBtn = el('button.tp-confirm', { type: 'button' }, options.confirm ?? 'Confirm') as HTMLButtonElement;

    const finish = (val: string | string[] | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      prevFocus?.focus?.();
      resolve(val);
    };

    const confirmMulti = () => {
      const ordered = items.filter(i => selected.has(i.id)).map(i => i.id);
      finish(ordered);
    };

    const updateFooter = () => {
      if (multiple) {
        confirmBtn.textContent = `${options.confirm ?? 'Confirm'} (${selected.size}) ⌘↩`;
      }
    };

    const mark = (scroll = true) => markActive(input, list, activeIdx, { selects: !multiple, scroll });
    const move = (by: number) => { activeIdx = Math.max(0, Math.min(filtered.length - 1, activeIdx + by)); mark(); };

    const render = () => {
      const q = input.value;
      const { shown, total } = matching(items, q);
      filtered = shown;
      activeIdx = Math.max(0, Math.min(activeIdx, Math.max(0, filtered.length - 1)));

      if (filtered.length === 0) {
        list.replaceChildren(el('p.tp-empty', `No choices match “${q.trim()}”.`));
        input.removeAttribute('aria-activedescendant');
        return;
      }

      const nodes: HTMLElement[] = [];
      let lastSection: string | undefined;
      filtered.forEach((item, idx) => {
        if (item.section && item.section !== lastSection) {
          lastSection = item.section;
          nodes.push(el('div.tp-sec', item.section));
        }
        const isTicked = selected.has(item.id);
        const btn = el('button.tp-item', {
          id: `${listId}-${idx}`,
          type: 'button',
          role: 'option',
          tabindex: '-1',
          'aria-selected': String(isTicked),
          'data-tone': item.tone ?? 'default',
          onclick: () => {
            if (multiple) {
              if (selected.has(item.id)) selected.delete(item.id);
              else selected.add(item.id);
              updateFooter();
              render();
              input.focus();
            } else {
              finish(item.id);
            }
          },
          onmousemove: () => { if (activeIdx !== idx) { activeIdx = idx; mark(false); } },
        },
          multiple ? el('span.tp-check', isTicked ? '✓' : '') : null,
          item.icon ? el('span.tp-icon', ICONS[item.icon] ?? item.icon) : null,
          el('span.tp-main',
            el('span.tp-label', item.title),
            item.subtitle ? el('span.tp-desc', item.subtitle) : null,
          ),
          item.detail ? el('span.tp-detail', item.detail) : null,
        );
        nodes.push(btn);
      });
      list.replaceChildren(...nodes, ...moreNote(shown.length, total));
      mark();
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.isComposing) return;
      if (ev.key === 'Escape') { ev.preventDefault(); finish(null); return; }
      if (ev.key === 'Tab') { trapTab(ev, dialog); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); move(-1); return; }
      if (multiple && ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); confirmMulti(); return; }
      // Enter on a focused button presses that button
      if (ev.key === 'Enter' && ev.target === input) {
        ev.preventDefault();
        const cur = filtered[activeIdx];
        if (!cur) return;
        if (multiple) {
          if (selected.has(cur.id)) selected.delete(cur.id);
          else selected.add(cur.id);
          updateFooter();
          render();
        } else {
          finish(cur.id);
        }
      }
    };

    input.addEventListener('input', () => { activeIdx = 0; render(); });
    closeBtn.addEventListener('click', () => finish(null));
    confirmBtn.addEventListener('click', confirmMulti);
    backdrop.addEventListener('click', ev => { if (ev.target === backdrop) finish(null); });

    const dialog = el('div.tp-dialog', { role: 'dialog', 'aria-modal': 'true', 'aria-label': options.title },
      el('div.tp-head',
        el('div.tp-title-row', el('h2.tp-title', options.title), closeBtn),
        options.subtitle ? el('p.tp-sub', options.subtitle) : null,
        el('div.tp-input-row', input),
      ),
      list,
      el('div.tp-foot',
        el('span', multiple ? 'Enter to toggle · ⌘↩ to confirm · Esc to cancel' : '↑↓ navigate · Enter to select · Esc to cancel'),
        multiple ? confirmBtn : null,
      ),
    );
    backdrop.append(dialog);
    document.body.append(backdrop);
    document.addEventListener('keydown', onKey, true);
    updateFooter();
    render();
    input.focus();

    const timer = options.timeoutMs && options.timeoutMs > 0
      ? setTimeout(() => finish(null), Math.min(options.timeoutMs, 3_600_000))
      : null;
  });
}

/**
 * Mount a reusable `⌘K` / `Ctrl+K` Command Palette onto any Tendril page (Project Hub, Session,
 * Home, Desktop, or custom app).
 */
export function createCommandPalette(options: CommandPaletteOptions): CommandPaletteHandle {
  useStyle('tendril-palette-style', PALETTE_STYLE);
  let openState = false;
  let activeIdx = 0;
  let currentItems: PaletteItem[] = [];
  let filtered: PaletteItem[] = [];
  let prevFocus: HTMLElement | null = null;

  const listId = nextListId();
  const backdrop = el('div.tp-backdrop', { hidden: true, role: 'presentation' });
  const input = el('input.tp-input', {
    type: 'text',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': listId,
    placeholder: options.placeholder ?? 'Jump to agent, plan, tool, channel, or action…',
    'aria-label': 'Command palette',
  }) as HTMLInputElement;
  const list = el('div.tp-list', { id: listId, role: 'listbox', tabindex: '-1', 'aria-label': 'Commands' });
  const closeBtn = el('button.tp-esc', { type: 'button', 'aria-label': 'Close command palette' }, 'Esc') as HTMLButtonElement;

  const dialog = el('div.tp-dialog', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Command palette' },
    el('div.tp-head', el('div.tp-input-row', input, closeBtn)),
    list,
    el('div.tp-foot', el('span', '↑↓ navigate · Enter to open · Esc to close'), el('span', '⌘K')),
  );
  backdrop.append(dialog);
  document.body.append(backdrop);

  const close = () => {
    if (!openState) return;
    openState = false;
    backdrop.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    prevFocus?.focus?.();
    options.onClose?.();
  };

  const mark = (scroll = true) => markActive(input, list, activeIdx, { scroll });
  const move = (by: number) => { activeIdx = Math.max(0, Math.min(filtered.length - 1, activeIdx + by)); mark(); };

  const render = () => {
    const q = input.value;
    const { shown, total } = matching(currentItems, q);
    filtered = shown;
    activeIdx = Math.max(0, Math.min(activeIdx, Math.max(0, filtered.length - 1)));
    if (filtered.length === 0) {
      list.replaceChildren(el('p.tp-empty', `No results for “${q.trim()}”.`));
      input.removeAttribute('aria-activedescendant');
      return;
    }
    const nodes: HTMLElement[] = [];
    let lastSec: string | undefined;
    filtered.forEach((item, idx) => {
      if (item.section && item.section !== lastSec) {
        lastSec = item.section;
        nodes.push(el('div.tp-sec', item.section));
      }
      nodes.push(el('button.tp-item', {
        id: `${listId}-${idx}`,
        type: 'button',
        role: 'option',
        tabindex: '-1',
        'data-tone': item.tone ?? 'default',
        onclick: () => { close(); item.run?.(); },
        onmousemove: () => { if (activeIdx !== idx) { activeIdx = idx; mark(false); } },
      },
        item.icon ? el('span.tp-icon', ICONS[item.icon] ?? item.icon) : null,
        el('span.tp-main',
          el('span.tp-label', item.title),
          item.subtitle ? el('span.tp-desc', item.subtitle) : null,
        ),
        item.detail ? el('span.tp-detail', item.detail) : null,
      ));
    });
    list.replaceChildren(...nodes, ...moreNote(shown.length, total));
    mark();
  };

  const open = (initialQuery = '') => {
    if (!openState) prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    currentItems = [...options.items()];
    input.value = initialQuery;
    activeIdx = 0;
    openState = true;
    backdrop.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    render();
    input.focus();
    options.onOpen?.();
  };

  const onGlobalKey = (ev: KeyboardEvent) => {
    if (options.shortcut !== false && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k' && !ev.altKey) {
      ev.preventDefault();
      if (openState) close();
      else open();
      return;
    }
    if (!openState || ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); close(); }
    else if (ev.key === 'Tab') trapTab(ev, dialog);
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); move(-1); }
    // Enter on a focused button presses that button
    else if (ev.key === 'Enter' && ev.target === input) {
      ev.preventDefault();
      const target = filtered[activeIdx];
      if (target) { close(); target.run?.(); }
    }
  };

  input.addEventListener('input', () => { activeIdx = 0; render(); });
  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', ev => { if (ev.target === backdrop) close(); });
  document.addEventListener('keydown', onGlobalKey);

  return {
    open,
    close,
    isOpen: () => openState,
    destroy: () => {
      document.removeEventListener('keydown', onGlobalKey);
      backdrop.remove();
    },
  };
}
