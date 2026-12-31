// SPDX-License-Identifier: MIT
// What a terminal program shows outside its terminal on the Desktop: its title and progress beside
// the window's own name, structured OSC 7501 program status chrome on the window titlebar and
// taskbar button, its notifications among the Desktop's, and a mark on a window that rang while
// it was not in front.
import type { ProgramBlockedKind, ProgramStatusRecord, ProgramStatusState, ProgramStatusSummary } from '@tendriller/kit/helpers/terminal-osc';
import type { TerminalWidget } from '@tendriller/kit/helpers/xterm-terminal';
import { toast } from './desktop-design.ts';

export type ActiveProgramStatusState = Exclude<ProgramStatusState, 'clear' | 'idle'>;

/** Optional OSC 7501 lifecycle methods exposed on terminal widgets. */
export interface TerminalStatusControls {
  getProgramStatus?: () => ProgramStatusSummary;
  acknowledgeStatus?: () => ProgramStatusSummary;
  onProcessExit?: () => ProgramStatusSummary;
}

/** Empty status summary used when clearing a window's status. */
export const EMPTY_PROGRAM_STATUS: ProgramStatusSummary = Object.freeze({
  state: null,
  primary: null,
  records: Object.freeze([]),
});

const STATUS_PRIORITY: Readonly<Record<ActiveProgramStatusState, number>> = {
  blocked: 4,
  error: 3,
  working: 2,
  done: 1,
};

const BLOCKED_KIND_LABEL: Readonly<Record<ProgramBlockedKind, string>> = {
  permission: 'Permission',
  question: 'Question',
  auth: 'Auth',
};

export interface ProgramStatusDescriptor {
  readonly state: ActiveProgramStatusState;
  readonly label: string;
  readonly shortLabel: string;
  readonly tooltip: string;
  readonly kind?: ProgramBlockedKind;
  readonly progress?: number;
  readonly app?: string;
  readonly title?: string;
  readonly msg?: string;
}

/** Acknowledge sticky `done`/`error` statuses on a terminal widget if supported. */
export function acknowledgeTerminalStatus(term: TerminalWidget | null | undefined): ProgramStatusSummary | null {
  const ctrl = term as (TerminalWidget & TerminalStatusControls) | null | undefined;
  return ctrl?.acknowledgeStatus?.() ?? null;
}

/** Clear transient `working`/`blocked` statuses on process exit while keeping sticky `done`/`error`. */
export function notifyTerminalProcessExit(term: TerminalWidget | null | undefined): ProgramStatusSummary | null {
  const ctrl = term as (TerminalWidget & TerminalStatusControls) | null | undefined;
  return ctrl?.onProcessExit?.() ?? null;
}

/** Whether a status summary carries a sticky terminal state that stays until seen by the user. */
export function isStickyProgramStatus(summary: ProgramStatusSummary | null | undefined): boolean {
  return summary?.state === 'done' || summary?.state === 'error';
}

/** Human-readable label for a blocked status kind. */
export function blockedKindLabel(kind: ProgramBlockedKind | undefined): string {
  return kind ? BLOCKED_KIND_LABEL[kind] : 'Needs input';
}

/** Project a raw OSC 7501 `ProgramStatusSummary` into badge labels and tooltip copy, or null when quiet/idle. */
export function programStatusDescriptor(summary: ProgramStatusSummary | null | undefined): ProgramStatusDescriptor | null {
  const state = summary?.state;
  if (!state || state === 'idle') return null;
  const primary: ProgramStatusRecord | null = summary.primary ?? null;
  const progress = typeof primary?.progress === 'number' && Number.isFinite(primary.progress)
    ? Math.max(0, Math.min(100, Math.round(primary.progress)))
    : undefined;
  const app = primary?.app;
  const title = primary?.title;
  const msg = primary?.msg;
  const kind = primary?.kind;

  if (state === 'working') {
    const shortLabel = progress !== undefined ? `${progress}%` : 'Working';
    const label = progress !== undefined ? `Working ${progress}%` : 'Working';
    const tooltip = [app || title || 'Working', msg, progress !== undefined ? `${progress}%` : ''].filter(Boolean).join(' · ');
    return { state, label, shortLabel, tooltip, ...(progress !== undefined ? { progress } : {}), ...(app ? { app } : {}), ...(title ? { title } : {}), ...(msg ? { msg } : {}) };
  }
  if (state === 'blocked') {
    const kindWord = blockedKindLabel(kind);
    const label = progress !== undefined ? `${kindWord} · ${progress}%` : kindWord;
    const tooltip = [app ? `${app}: ${kindWord}` : kindWord, title, msg].filter(Boolean).join(' — ');
    return { state, label, shortLabel: kindWord, tooltip, ...(kind ? { kind } : {}), ...(progress !== undefined ? { progress } : {}), ...(app ? { app } : {}), ...(title ? { title } : {}), ...(msg ? { msg } : {}) };
  }
  if (state === 'done') {
    const tooltip = [app || title || 'Completed', msg].filter(Boolean).join(' — ');
    return { state, label: 'Done', shortLabel: 'Done', tooltip, ...(app ? { app } : {}), ...(title ? { title } : {}), ...(msg ? { msg } : {}) };
  }
  const tooltip = [app || title || 'Error', msg].filter(Boolean).join(' — ');
  return { state: 'error', label: 'Error', shortLabel: 'Error', tooltip, ...(app ? { app } : {}), ...(title ? { title } : {}), ...(msg ? { msg } : {}) };
}

/** Pick the highest-priority active status across a group of windows (e.g. stacked taskbar button). */
export function highestProgramStatus(summaries: readonly (ProgramStatusSummary | null | undefined)[]): ProgramStatusSummary | null {
  let best: ProgramStatusSummary | null = null;
  let bestScore = 0;
  for (const summary of summaries) {
    if (!summary?.state || summary.state === 'idle') continue;
    const score = STATUS_PRIORITY[summary.state];
    if (score > bestScore) {
      bestScore = score;
      best = summary;
    }
  }
  return best;
}

/**
 * Paint or clear the OSC 7501 status indicator on a `#window-tabs` taskbar button.
 * Places `<i class="wtab-status">` before `.wtab-label` so `.wtab-label` remains `:last-child`
 * (preserving desktop ellipsis and mobile label hiding CSS rules).
 */
export function applyTabProgramStatus(button: HTMLElement | null | undefined, summary: ProgramStatusSummary | null | undefined): void {
  if (!button) return;
  const desc = programStatusDescriptor(summary);
  const existing = button.querySelector<HTMLElement>(':scope > .wtab-status');
  if (!desc) {
    delete button.dataset.programStatus;
    existing?.remove();
    return;
  }
  button.dataset.programStatus = desc.state;
  const badge = existing ?? button.ownerDocument.createElement('i');
  badge.className = 'wtab-status';
  badge.setAttribute('aria-hidden', 'true');
  badge.dataset.state = desc.state;
  badge.title = desc.tooltip;
  if (desc.state === 'working' && desc.progress !== undefined) {
    badge.textContent = `${desc.progress}%`;
    badge.dataset.hasText = 'true';
  } else if (desc.state === 'done') {
    badge.textContent = '✓';
    delete badge.dataset.hasText;
  } else {
    badge.textContent = '';
    delete badge.dataset.hasText;
  }
  const labelEl = button.querySelector<HTMLElement>(':scope > .wtab-label');
  if (labelEl) {
    if (badge.nextElementSibling !== labelEl) button.insertBefore(badge, labelEl);
  } else if (!badge.parentElement) {
    button.append(badge);
  }
}

export interface ProgramStatusChromeOptions {
  /** Called when the user focuses or interacts with a window carrying sticky `done`/`error` status. */
  readonly onAcknowledge?: () => void;
}

export interface ProgramStatusChromeHandle {
  update(summary: ProgramStatusSummary | null | undefined): void;
  acknowledge(): void;
  destroy(options?: { preserveSticky?: boolean }): void;
}

/**
 * Render and manage live OSC 7501 program status chrome on both the window titlebar and its
 * `#window-tabs` taskbar button, automatically acknowledging sticky `done`/`error` statuses once
 * the user focuses or interacts with the window.
 */
export function programStatusChrome(body: Element, options: ProgramStatusChromeOptions = {}): ProgramStatusChromeHandle {
  const winEl = body.closest<HTMLElement>('.wm-window');
  const titleEl = winEl?.querySelector<HTMLElement>('.wm-title') ?? null;
  const doc = winEl?.ownerDocument ?? body.ownerDocument;
  let pill: HTMLSpanElement | null = winEl?.querySelector<HTMLSpanElement>(':scope > .wm-titlebar > .wm-prog-status') ?? null;
  let current: ProgramStatusSummary | null = null;
  let stickyObserver: MutationObserver | null = null;
  let watchingSticky = false;

  const syncTaskbarTabs = (summary: ProgramStatusSummary | null): void => {
    const winId = winEl?.dataset.winId;
    if (!winId || !doc) return;
    const selector = `#window-tabs [data-tab-win-id="${CSS.escape(winId)}"]`;
    for (const tab of doc.querySelectorAll<HTMLElement>(selector)) {
      applyTabProgramStatus(tab, summary);
    }
  };

  const stopStickyWatch = (): void => {
    if (!watchingSticky) return;
    watchingSticky = false;
    stickyObserver?.disconnect();
    stickyObserver = null;
    if (winEl) {
      winEl.removeEventListener('pointerdown', onInteract, true);
      winEl.removeEventListener('keydown', onInteract, true);
    }
    doc?.defaultView?.removeEventListener('focus', onWindowFocus);
  };

  const acknowledge = (): void => {
    if (!isStickyProgramStatus(current)) return;
    stopStickyWatch();
    paint(null);
    options.onAcknowledge?.();
  };

  const onInteract = (): void => {
    if (isStickyProgramStatus(current)) acknowledge();
  };

  const onWindowFocus = (): void => {
    if (winEl?.classList.contains('focused') && doc?.hasFocus() && isStickyProgramStatus(current)) {
      acknowledge();
    }
  };

  const startStickyWatch = (): void => {
    if (watchingSticky || !winEl || !doc) return;
    watchingSticky = true;
    winEl.addEventListener('pointerdown', onInteract, true);
    winEl.addEventListener('keydown', onInteract, true);
    doc.defaultView?.addEventListener('focus', onWindowFocus);
    if (typeof MutationObserver !== 'undefined') {
      stickyObserver = new MutationObserver(() => {
        if (winEl.classList.contains('focused') && doc.hasFocus() && isStickyProgramStatus(current)) {
          acknowledge();
        }
      });
      stickyObserver.observe(winEl, { attributes: true, attributeFilter: ['class'] });
    }
  };

  const paint = (summary: ProgramStatusSummary | null | undefined): void => {
    const desc = programStatusDescriptor(summary);
    current = desc ? (summary ?? null) : null;
    if (!desc) {
      stopStickyWatch();
      if (winEl) delete winEl.dataset.programStatus;
      pill?.remove();
      pill = null;
      syncTaskbarTabs(null);
      return;
    }
    if (winEl) winEl.dataset.programStatus = desc.state;
    if (titleEl && doc) {
      if (!pill || !pill.isConnected) {
        pill = doc.createElement('span');
        pill.className = 'wm-prog-status';
        pill.setAttribute('role', 'status');
        const anchor = titleEl.nextElementSibling?.classList.contains('wm-program-title')
          ? titleEl.nextElementSibling
          : titleEl;
        anchor.after(pill);
      }
      pill.dataset.state = desc.state;
      if (desc.kind) pill.dataset.kind = desc.kind;
      else delete pill.dataset.kind;
      pill.textContent = desc.label;
      pill.title = desc.tooltip;
      pill.setAttribute('aria-label', desc.tooltip);
    }
    syncTaskbarTabs(current);
    if (isStickyProgramStatus(current)) startStickyWatch();
    else stopStickyWatch();
  };

  return {
    update: paint,
    acknowledge,
    destroy({ preserveSticky = false } = {}): void {
      if (preserveSticky && isStickyProgramStatus(current)) return;
      stopStickyWatch();
      paint(null);
    },
  };
}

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
