// SPDX-License-Identifier: MIT
// @tendriller/kit/ui/mention-composer — Unified `@` & `#` Entity Mention Autocomplete Composer
// (inspired by Pi Roam's `@` entity references in chat composers).
//
// Typing `@` or `#` in any `<textarea>` or `<input>` opens a floating keyboard-navigable picker
// for agents (`@handle`), people, plans (`@plan:<slug>`), tools (`@tool:<id>`), widgets
// (`@widget:<id>`), worktrees (`@worktree:<branch>`), files (`@file:<path>`), windows, and
// channels (`#<room>`), and extracts structured `MentionRef[]` metadata for message payloads.

import { el, useStyle } from './foundation.ts';

export type MentionKind = 'agent' | 'person' | 'plan' | 'tool' | 'widget' | 'worktree' | 'window' | 'file' | 'channel';

export interface MentionCandidate {
  readonly kind: MentionKind;
  readonly id: string;
  readonly label: string;
  readonly token: string;
  readonly subtitle?: string;
  readonly href?: string;
}

export interface MentionRef {
  readonly kind: MentionKind;
  readonly id: string;
  readonly label: string;
  readonly token: string;
  readonly href?: string;
}

export interface MentionPickerOptions {
  /** Dynamic provider returning current mentionable entities in the workspace. */
  readonly candidates: () => readonly MentionCandidate[];
  /** Optional callback when a mention is inserted. */
  readonly onInsert?: (candidate: MentionCandidate) => void;
}

export interface MentionPickerHandle {
  /** Extract structured `MentionRef[]` matching tokens present in `text`. */
  extract(text: string): MentionRef[];
  close(): void;
  destroy(): void;
}

const MENTION_STYLE = `
.tm-pop{position:fixed;z-index:9200;min-width:250px;max-width:min(380px,92vw);max-height:260px;overflow-y:auto;padding:5px;border-radius:12px;background:var(--ds-surface,#121a16);color:var(--ds-ink,#eef3ef);border:1px solid var(--ds-line,rgba(255,255,255,.15));box-shadow:0 16px 40px rgba(0,0,0,.38);font-family:var(--ds-font,system-ui,-apple-system,sans-serif)}
.tm-pop[hidden]{display:none}
.tm-row{width:100%;display:flex;align-items:center;gap:8px;padding:7px 9px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;cursor:pointer;font:inherit}
.tm-row.is-active{background:var(--ds-accent-soft,rgba(110,211,159,.16))}
.tm-kind{font-size:.66rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em;padding:2px 6px;border-radius:999px;background:rgba(110,211,159,.14);color:var(--ds-accent,#6ed39f);flex:none}
.tm-main{flex:1;min-width:0;display:flex;flex-direction:column}
.tm-tok{font-size:.84rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tm-sub{font-size:.73rem;color:var(--ds-muted,#9eb0a5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
`;

const TRIGGER_RE = /(?:^|[\s([{"'])([@#])([A-Za-z0-9_./:-]{0,64})$/u;

/** Pure helper: detect an active `@query` or `#query` trigger immediately before `caret`. */
export function detectMentionTrigger(
  text: string,
  caret: number,
): { readonly trigger: '@' | '#'; readonly query: string; readonly start: number; readonly end: number } | null {
  const before = text.slice(0, Math.max(0, caret));
  const match = TRIGGER_RE.exec(before);
  if (!match) return null;
  const trigger = match[1] as '@' | '#';
  const query = match[2] ?? '';
  const start = before.length - query.length - 1;
  return { trigger, query, start, end: caret };
}

/** Pure helper: match tokens inside `text` against known candidates to build structured `MentionRef[]`. */
export function extractMentionRefs(text: string, candidates: readonly MentionCandidate[]): MentionRef[] {
  const out: MentionRef[] = [];
  const seen = new Set<string>();
  const hay = String(text ?? '');
  if (!hay) return out;
  for (const c of candidates) {
    if (!c.token || seen.has(c.token)) continue;
    const escaped = c.token.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    const re = new RegExp(`(?:^|[\\s([{"'])${escaped}(?=$|[\\s)\\]}"',.!?;])`, 'u');
    if (re.test(hay)) {
      seen.add(c.token);
      out.push({
        kind: c.kind,
        id: c.id,
        label: c.label,
        token: c.token,
        ...(c.href ? { href: c.href } : {}),
      });
    }
  }
  return out;
}

/** How many suggestions are shown; the keys move through these. */
const SHOWN = 12;
let pickerCount = 0;

/**
 * Attach a floating `@` / `#` mention autocomplete picker to any `<textarea>` or `<input>`.
 */
export function attachMentionPicker(
  field: HTMLTextAreaElement | HTMLInputElement,
  options: MentionPickerOptions,
): MentionPickerHandle {
  useStyle('tendril-mention-style', MENTION_STYLE);
  const listId = `tm-list-${++pickerCount}`;
  // tabindex: a list that scrolls is a stop for Tab in Chromium, though the field moves through it
  const pop = el('div.tm-pop', { hidden: true, role: 'listbox', id: listId, tabindex: '-1', 'aria-label': 'Mention suggestions' });
  document.body.append(pop);
  // The field keeps the focus and names the list and its active option. (A textarea may not be a `combobox`, which `aria-expanded` needs.)
  const fieldAria = { 'aria-autocomplete': 'list', 'aria-haspopup': 'listbox', 'aria-controls': listId };
  for (const [name, value] of Object.entries(fieldAria)) field.setAttribute(name, value);

  let open = false;
  let activeIdx = 0;
  let matches: MentionCandidate[] = [];
  let currentTrigger: { start: number; end: number } | null = null;

  const close = () => {
    open = false;
    currentTrigger = null;
    pop.hidden = true;
    field.removeAttribute('aria-activedescendant');
  };

  /** Make option `idx` the one that Enter takes, without drawing the list again. */
  const activate = (idx: number, scroll = true) => {
    activeIdx = idx;
    for (const [at, row] of [...pop.querySelectorAll<HTMLElement>('.tm-row')].entries()) {
      const on = at === idx;
      row.classList.toggle('is-active', on);
      row.setAttribute('aria-selected', String(on));
      if (!on) continue;
      field.setAttribute('aria-activedescendant', row.id);
      if (scroll) row.scrollIntoView({ block: 'nearest' });
    }
  };

  const position = () => {
    const rect = field.getBoundingClientRect();
    const popHeight = Math.min(260, pop.scrollHeight || 200);
    const spaceAbove = rect.top;
    const top = spaceAbove > popHeight + 12 ? Math.max(8, rect.top - popHeight - 6) : Math.min(window.innerHeight - popHeight - 8, rect.bottom + 6);
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - 280, rect.left))}px`;
    pop.style.top = `${top}px`;
  };

  const insert = (candidate: MentionCandidate) => {
    if (!currentTrigger) return;
    const val = field.value;
    const insertion = `${candidate.token} `;
    field.value = val.slice(0, currentTrigger.start) + insertion + val.slice(currentTrigger.end);
    const nextPos = currentTrigger.start + insertion.length;
    field.setSelectionRange(nextPos, nextPos);
    field.dispatchEvent(new Event('input', { bubbles: true }));
    options.onInsert?.(candidate);
    close();
    field.focus();
  };

  const render = () => {
    pop.replaceChildren(...matches.map((item, idx) =>
      el('button.tm-row', {
        type: 'button',
        role: 'option',
        id: `${listId}-${idx}`,
        tabindex: '-1',
        onmousedown: (ev: MouseEvent) => { ev.preventDefault(); insert(item); },
        onmouseenter: () => activate(idx, false),
      },
        el('span.tm-kind', item.kind),
        el('span.tm-main',
          el('span.tm-tok', item.token),
          el('span.tm-sub', item.subtitle ? `${item.label} · ${item.subtitle}` : item.label),
        ),
      ),
    ));
    pop.hidden = false;
    position();
    activate(0);
  };

  const refresh = () => {
    const caret = field.selectionStart ?? field.value.length;
    const detected = detectMentionTrigger(field.value, caret);
    if (!detected) { close(); return; }
    const q = detected.query.toLowerCase();
    const all = options.candidates();
    matches = all.filter(c => {
      if (detected.trigger === '#' && c.kind !== 'channel') return false;
      if (detected.trigger === '@' && c.kind === 'channel') return false;
      if (!q) return true;
      return `${c.token} ${c.label} ${c.kind} ${c.subtitle ?? ''}`.toLowerCase().includes(q);
    }).slice(0, SHOWN);
    if (matches.length === 0) { close(); return; }
    currentTrigger = { start: detected.start, end: detected.end };
    open = true;
    render();
  };

  const onKeyDown = (raw: Event) => {
    const ev = raw as KeyboardEvent;
    // While text is being composed, Enter and the arrows belong to the input method
    if (!open || ev.isComposing) return;
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); return; }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); activate((activeIdx + 1) % matches.length); return; }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); activate((activeIdx - 1 + matches.length) % matches.length); return; }
    if (ev.key === 'Tab' || (ev.key === 'Enter' && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey)) {
      const picked = matches[activeIdx];
      if (picked) { ev.preventDefault(); ev.stopImmediatePropagation(); insert(picked); }
    }
  };

  const onBlur = () => { setTimeout(() => { if (document.activeElement !== field) close(); }, 120); };

  field.addEventListener('input', refresh);
  field.addEventListener('click', refresh);
  field.addEventListener('keydown', onKeyDown, true);
  field.addEventListener('blur', onBlur);

  return {
    extract: (text: string) => extractMentionRefs(text, options.candidates()),
    close,
    destroy: () => {
      field.removeEventListener('input', refresh);
      field.removeEventListener('click', refresh);
      field.removeEventListener('keydown', onKeyDown, true);
      field.removeEventListener('blur', onBlur);
      close();
      for (const name of Object.keys(fieldAria)) field.removeAttribute(name);
      pop.remove();
    },
  };
}
