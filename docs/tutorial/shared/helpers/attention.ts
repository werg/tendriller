// SPDX-License-Identifier: MIT
// @tendriller/kit/helpers/attention — Unified Priority Attention Queue & Read Marks.
//
// Aggregates what needs human attention across coding agents, terminal programs (OSC 7501),
// pending approvals/asks, unread @mentions, orphaned worktrees, and completed tasks into one
// deterministic priority-sorted queue with persistent local read marks.

export type AttentionSeverity = 'blocked' | 'error' | 'approval' | 'mention' | 'orphan' | 'done';
export type AttentionKind = 'permission' | 'question' | 'auth' | 'review' | 'message' | 'status' | 'worktree' | 'network';

export interface AttentionItem {
  readonly id: string;
  readonly severity: AttentionSeverity;
  readonly kind: AttentionKind;
  readonly source: string;
  readonly title: string;
  readonly summary?: string;
  readonly href?: string;
  readonly timestampMs?: number;
  readonly unread?: boolean;
  readonly progress?: number;
  readonly actionLabel?: string;
}

export interface AttentionSummary {
  readonly total: number;
  readonly urgent: number;
  readonly blocked: number;
  readonly errors: number;
  readonly approvals: number;
  readonly mentions: number;
  readonly done: number;
  readonly top: AttentionItem | null;
}

const SEVERITY_WEIGHT: Readonly<Record<AttentionSeverity, number>> = {
  blocked: 600,
  error: 500,
  approval: 450,
  mention: 300,
  orphan: 200,
  done: 100,
};

const KIND_WEIGHT: Readonly<Record<AttentionKind, number>> = {
  permission: 50,
  auth: 45,
  network: 40,
  question: 35,
  review: 30,
  message: 20,
  worktree: 15,
  status: 10,
};

/** Sort attention items in deterministic priority order: urgency first, then unread, then newest. */
export function rankAttentionItems(items: readonly AttentionItem[]): AttentionItem[] {
  return [...items].sort((a, b) => {
    const scoreA = SEVERITY_WEIGHT[a.severity] + KIND_WEIGHT[a.kind] + (a.unread ? 25 : 0);
    const scoreB = SEVERITY_WEIGHT[b.severity] + KIND_WEIGHT[b.kind] + (b.unread ? 25 : 0);
    if (scoreA !== scoreB) return scoreB - scoreA;
    const timeDiff = (b.timestampMs ?? 0) - (a.timestampMs ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

/** Compute compact header-badge counts from a set of attention items. */
export function summarizeAttention(items: readonly AttentionItem[]): AttentionSummary {
  const ranked = rankAttentionItems(items);
  let blocked = 0;
  let errors = 0;
  let approvals = 0;
  let mentions = 0;
  let done = 0;
  for (const item of ranked) {
    if (item.severity === 'blocked') blocked++;
    else if (item.severity === 'error') errors++;
    else if (item.severity === 'approval') approvals++;
    else if (item.severity === 'mention') mentions++;
    else if (item.severity === 'done') done++;
  }
  return {
    total: ranked.length,
    urgent: blocked + errors + approvals,
    blocked,
    errors,
    approvals,
    mentions,
    done,
    top: ranked[0] ?? null,
  };
}

/** Concise one-line badge label for topbars / mobile status chips. */
export function attentionBadgeText(summary: AttentionSummary): string {
  if (summary.total === 0) return '';
  if (summary.urgent > 0) return `${summary.urgent} needs you`;
  if (summary.mentions > 0) return `${summary.mentions} unread`;
  if (summary.done > 0) return `${summary.done} ready`;
  return `${summary.total} updates`;
}

export interface ReadMarkStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ReadMarks {
  /** Timestamp (ms) or monotonic sequence last read for `scope` (e.g. `channel:main`, `session:auth`). */
  get(scope: string): number;
  /** Advance the read mark for `scope` monotonically. */
  markRead(scope: string, atMs?: number): number;
  /** Whether an item timestamp is newer than the saved read mark for `scope`. */
  isUnread(scope: string, itemMs: number | null | undefined): boolean;
  /** Count items newer than the saved read mark for `scope`. */
  unreadCount(scope: string, timestamps: readonly (number | null | undefined)[]): number;
  /** Snapshot of all saved read marks. */
  snapshot(): Readonly<Record<string, number>>;
}

/**
 * Per-page, per-device read-mark tracker (inspired by Pi Roam's ReadAt marks) stored locally
 * without generating log writes for ordinary reading.
 */
export function createReadMarks(
  namespace: string,
  storage: ReadMarkStorage | null | undefined = (typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null),
): ReadMarks {
  const key = `tendril:read-marks:${namespace}`;
  const marks = new Map<string, number>();

  try {
    const raw = storage?.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) marks.set(k, v);
        }
      }
    }
  } catch { /* ignore corrupted storage */ }

  function persist(): void {
    if (!storage) return;
    try {
      const obj: Record<string, number> = {};
      for (const [k, v] of marks.entries()) obj[k] = v;
      storage.setItem(key, JSON.stringify(obj));
    } catch { /* quota/private browsing */ }
  }

  return {
    get(scope: string): number {
      return marks.get(scope) ?? 0;
    },
    markRead(scope: string, atMs = Date.now()): number {
      const next = Math.max(marks.get(scope) ?? 0, Math.floor(atMs));
      marks.set(scope, next);
      persist();
      return next;
    },
    isUnread(scope: string, itemMs: number | null | undefined): boolean {
      if (typeof itemMs !== 'number' || !Number.isFinite(itemMs)) return false;
      return itemMs > (marks.get(scope) ?? 0);
    },
    unreadCount(scope: string, timestamps: readonly (number | null | undefined)[]): number {
      const seen = marks.get(scope) ?? 0;
      let n = 0;
      for (const ts of timestamps) {
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > seen) n++;
      }
      return n;
    },
    snapshot(): Readonly<Record<string, number>> {
      return Object.fromEntries(marks.entries());
    },
  };
}
