// Unified >1s progress indication for Chronolog OS and Tendriller pages.
//
// Fast operations (< delayMs, default 1000 ms) complete silently with zero DOM
// churn or visual flicker. Any operation that stays in flight past `delayMs`
// surfaces cleanly with its stage label, elapsed time, and an honest progress
// bar (determinate whenever exact byte totals or fractions are known; smooth
// indeterminate otherwise).
//
// `attachContentProgress` wires Chronolog's `session.onContentProgress` stream
// so cold CAS fetches automatically enrich active user tasks with live bytes
// and percentages — or surface an automatic "Loading workspace data" bar when
// an untracked cold read runs past 1 second.

const KB = 1_000;
const MB = 1_000_000;

/** Format byte counts cleanly for progress readouts ("48 KB", "6.4 MB", "14 MB"). */
export function formatActivityBytes(bytes: unknown): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < MB) return `${Math.max(1, Math.round(n / KB)).toLocaleString('en')} KB`;
  return `${(n / MB).toFixed(n < 10 * MB ? 1 : 0)} MB`;
}

/** A change to a task's progress. A `total` or `fraction` of null clears it. */
export interface ProgressPatch {
  title?: string;
  detail?: string;
  received?: number;
  total?: number | null;
  fraction?: number | null;
}

function normalizeProgress(
  detailOrOpts: string | ProgressPatch | null | undefined,
  progressOpts?: Pick<ProgressPatch, 'received' | 'total' | 'fraction'> | null,
): ProgressPatch {
  const patch: ProgressPatch = {};
  if (typeof detailOrOpts === 'string') {
    patch.detail = detailOrOpts;
  } else if (detailOrOpts && typeof detailOrOpts === 'object') {
    if (typeof detailOrOpts.title === 'string') patch.title = detailOrOpts.title;
    if (typeof detailOrOpts.detail === 'string') patch.detail = detailOrOpts.detail;
    if (detailOrOpts.received !== undefined) patch.received = detailOrOpts.received;
    if (detailOrOpts.total !== undefined) patch.total = detailOrOpts.total;
    if (detailOrOpts.fraction !== undefined) patch.fraction = detailOrOpts.fraction;
  }
  if (progressOpts && typeof progressOpts === 'object') {
    if (progressOpts.received !== undefined) patch.received = progressOpts.received;
    if (progressOpts.total !== undefined) patch.total = progressOpts.total;
    if (progressOpts.fraction !== undefined) patch.fraction = progressOpts.fraction;
  }
  return patch;
}

function clampFraction(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(1, n));
}

export interface Transfer {
  received: number;
  total: number | null;
  fraction: number | null;
}

function formatTransferText({ received, total, fraction }: Transfer): string {
  if (fraction !== null && total !== null && total > 0) {
    const pct = Math.floor(fraction * 100);
    return `${formatActivityBytes(received)} / ${formatActivityBytes(total)} · ${pct}%`;
  }
  if (fraction !== null) return `${Math.floor(fraction * 100)}%`;
  if (received > 0) return formatActivityBytes(received);
  return '';
}

/** One task as a snapshot shows it. `implicit` is a cold read nobody is tracking. */
export type ActivityRow = Readonly<Transfer & {
  id: string;
  title: string;
  detail: string;
  implicit: boolean;
  elapsedMs: number;
  elapsedSec: number;
  transferText: string;
  indeterminate: boolean;
}>;

export type ActivitySnapshot = Readonly<{
  visible: readonly ActivityRow[];
  activeCount: number;
  primary: ActivityRow | null;
  extraCount: number;
}>;

/** A started task: report its progress, then end it. */
export interface ActivityHandle {
  id: string;
  active: boolean;
  update: (
    detailOrOpts?: string | ProgressPatch | null,
    progressOpts?: Pick<ProgressPatch, 'received' | 'total' | 'fraction'> | null,
  ) => void;
  done: () => void;
  fail: (error?: unknown) => void;
}

export interface ActivityOptions {
  delayMs?: number;
  detail?: string;
  implicit?: boolean;
  received?: number;
  total?: number | null;
  fraction?: number | null;
}

/** What Chronolog's `onContentProgress` reports of one content read. */
export interface ContentProgressEvent {
  ref?: unknown;
  done?: boolean;
  received?: number;
  total?: number | null;
}

export interface ActivityTrackerOptions {
  delayMs?: number;
  tickMs?: number;
  throttleMs?: number;
  now?: () => number;
  setTimeoutFn?: (handler: () => void, ms?: number) => unknown;
  clearTimeoutFn?: (id: unknown) => void;
  setIntervalFn?: (handler: () => void, ms?: number) => unknown;
  clearIntervalFn?: (id: unknown) => void;
  onChange?: ((snapshot: ActivitySnapshot) => void) | null;
}

interface Task {
  id: string;
  title: string;
  detail: string;
  startedAt: number;
  delayMs: number;
  implicit: boolean;
  received: number;
  total: number | null;
  fraction: number | null;
  revealed: boolean;
  revealTimer: unknown;
}

/** Create a delayed-reveal activity tracker. */
export function createActivityTracker({
  delayMs: defaultDelayMs = 1000,
  tickMs = 250,
  throttleMs = 80,
  now = () => Date.now(),
  setTimeoutFn = (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeoutFn = (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
  setIntervalFn = (handler, ms) => globalThis.setInterval(handler, ms),
  clearIntervalFn = (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
  onChange = null,
}: ActivityTrackerOptions = {}) {
  let seq = 0;
  let destroyed = false;
  let tickTimer: unknown = null;
  let lastTransferNotifyAt = 0;
  const tasks = new Map<string, Task>();
  const listeners = new Set<(snapshot: ActivitySnapshot) => void>();
  if (typeof onChange === 'function') listeners.add(onChange);

  // Aggregate live cold-read transfer state from Chronolog `onContentProgress`.
  const transfers = new Map<object, { received: number; total: number | null }>();
  const subscriptions = new Set<() => void>();
  let implicitTransferHandle: ActivityHandle | null = null;

  function hasRevealedTask(): boolean {
    for (const task of tasks.values()) {
      if (task.revealed) return true;
    }
    return false;
  }

  function ensureTicker(): void {
    if (destroyed || tickTimer !== null || !hasRevealedTask()) return;
    tickTimer = setIntervalFn(() => {
      if (destroyed || !hasRevealedTask()) {
        stopTicker();
        return;
      }
      emit();
    }, tickMs);
  }

  function stopTicker(): void {
    if (tickTimer !== null) {
      clearIntervalFn(tickTimer);
      tickTimer = null;
    }
  }

  function computeTransferState(): Transfer | null {
    if (transfers.size === 0) return null;
    let received = 0;
    let total = 0;
    let allTotalsKnown = true;
    for (const entry of transfers.values()) {
      received += entry.received;
      if (entry.total === null || entry.received > entry.total) {
        allTotalsKnown = false;
      } else {
        total += entry.total;
      }
    }
    const fraction = allTotalsKnown && total > 0 ? Math.min(1, received / total) : null;
    return { received, total: allTotalsKnown && total > 0 ? total : null, fraction };
  }

  function snapshot(): ActivitySnapshot {
    const t = now();
    // Aggregate once per rendered snapshot, not once per incoming chunk.
    const transferState = computeTransferState();
    const visible: ActivityRow[] = [];
    let download: ActivityRow | null = null;
    for (const task of tasks.values()) {
      const elapsedMs = Math.max(0, t - task.startedAt);
      if (!task.revealed && elapsedMs < task.delayMs) continue;
      if (!task.revealed) task.revealed = true;
      const hasOwnProgress = task.fraction !== null || task.received > 0 || task.total !== null;
      const effReceived = hasOwnProgress ? task.received : (transferState?.received ?? 0);
      const effTotal = hasOwnProgress ? task.total : (transferState?.total ?? null);
      const effFraction = hasOwnProgress
        ? (task.fraction !== null
          ? task.fraction
          : (effTotal !== null && effTotal > 0 && effReceived <= effTotal ? Math.min(1, effReceived / effTotal) : null))
        : (transferState?.fraction ?? null);
      const transferText = formatTransferText({ received: effReceived, total: effTotal, fraction: effFraction });
      const row: ActivityRow = Object.freeze({
        id: task.id,
        title: task.title,
        detail: task.detail,
        implicit: task.implicit,
        elapsedMs,
        elapsedSec: Math.floor(elapsedMs / 1000),
        received: effReceived,
        total: effTotal,
        fraction: effFraction,
        transferText,
        indeterminate: effFraction === null,
      });
      if (task.implicit) download = row;
      else visible.push(row);
    }
    // A visible foreground task already carries the transfer bytes. Preserve
    // the download's original start time while the task is in front of it.
    if (!visible.length && download) visible.push(download);
    return Object.freeze({
      visible: Object.freeze(visible),
      activeCount: tasks.size,
      primary: visible[0] ?? null,
      extraCount: Math.max(0, visible.length - 1),
    });
  }

  function emit(): void {
    if (destroyed || listeners.size === 0) return;
    const snap = snapshot();
    for (const listener of [...listeners]) {
      try { listener(snap); } catch { /* listener errors stay isolated */ }
    }
  }

  function finishTask(id: string): void {
    const task = tasks.get(id);
    if (!task) return;
    if (task.revealTimer !== null) {
      clearTimeoutFn(task.revealTimer);
      task.revealTimer = null;
    }
    const wasRevealed = task.revealed;
    tasks.delete(id);
    if (implicitTransferHandle && implicitTransferHandle.id === id) {
      implicitTransferHandle = null;
    }
    if (!hasRevealedTask()) stopTicker();
    if (wasRevealed) emit();
  }

  function start(title: unknown, options: ActivityOptions = {}): ActivityHandle {
    const label = String(title ?? '').trim() || 'Working';
    if (destroyed) {
      return { id: 'noop', get active() { return false; }, update() {}, done() {}, fail(_error) {} };
    }
    const id = `act-${++seq}`;
    const taskDelay = typeof options.delayMs === 'number' && Number.isFinite(options.delayMs) ? Math.max(0, options.delayMs) : defaultDelayMs;
    const implicit = Boolean(options.implicit);
    const task: Task = {
      id,
      title: label,
      detail: typeof options.detail === 'string' ? options.detail : '',
      startedAt: now(),
      delayMs: taskDelay,
      implicit,
      received: Math.max(0, Number(options.received) || 0),
      total: Number.isFinite(options.total) && Number(options.total) > 0 ? Number(options.total) : null,
      fraction: options.fraction !== undefined && options.fraction !== null ? clampFraction(options.fraction) : null,
      revealed: taskDelay <= 0,
      revealTimer: null,
    };
    tasks.set(id, task);
    if (task.revealed) {
      ensureTicker();
      emit();
    } else {
      task.revealTimer = setTimeoutFn(() => {
        task.revealTimer = null;
        if (destroyed || !tasks.has(id)) return;
        task.revealed = true;
        ensureTicker();
        emit();
      }, taskDelay);
    }
    return {
      id,
      get active() { return tasks.has(id); },
      update(detailOrOpts, progressOpts) {
        const cur = tasks.get(id);
        if (!cur || destroyed) return;
        const patch = normalizeProgress(detailOrOpts, progressOpts);
        if (patch.title !== undefined) cur.title = String(patch.title || cur.title);
        if (patch.detail !== undefined) cur.detail = patch.detail;
        if (patch.received !== undefined) cur.received = Math.max(0, Number(patch.received) || 0);
        if (patch.total !== undefined) {
          cur.total = Number.isFinite(patch.total) && Number(patch.total) > 0 ? Number(patch.total) : null;
        }
        if (patch.fraction !== undefined) {
          cur.fraction = patch.fraction === null ? null : clampFraction(patch.fraction);
        } else if (patch.received !== undefined || patch.total !== undefined) {
          cur.fraction = null;
        }
        if (cur.revealed) emit();
      },
      done() { finishTask(id); },
      fail(_error) { finishTask(id); },
    };
  }

  /** Run `taskFn` as a tracked task, ended when it settles. */
  async function track<T>(
    title: unknown,
    taskFn: (report: ActivityHandle['update'], handle: ActivityHandle) => T | Promise<T>,
    options: ActivityOptions = {},
  ): Promise<T> {
    const handle = start(title, options);
    const report: ActivityHandle['update'] = (detailOrOpts, progressOpts) => handle.update(detailOrOpts, progressOpts);
    try {
      const result = await taskFn(report, handle);
      handle.done();
      return result;
    } catch (error) {
      handle.fail(error);
      throw error;
    }
  }

  /**
   * @param subscribeFn `session.onContentProgress`, bound.
   * @returns Detaches.
   */
  function attachContentProgress(
    subscribeFn: ((listener: (event: ContentProgressEvent | null | undefined) => void) => (() => void) | void) | null | undefined,
    { label = 'Loading workspace data', delayMs = defaultDelayMs }: { label?: string; delayMs?: number } = {},
  ): () => void {
    if (destroyed || typeof subscribeFn !== 'function') return () => {};
    const refs = new Map<string, object>();
    let detached = false;
    const off = subscribeFn((event) => {
      if (destroyed || detached || !event || typeof event !== 'object') return;
      const ref = String(event.ref ?? 'cas');
      if (event.done) {
        const key = refs.get(ref);
        if (key) transfers.delete(key);
        refs.delete(ref);
      } else {
        const received = Math.max(0, Number(event.received) || 0);
        const total = Number.isFinite(event.total) && Number(event.total) > 0 ? Number(event.total) : null;
        let key = refs.get(ref);
        if (!key) {
          key = {};
          refs.set(ref, key);
        }
        transfers.set(key, { received, total });
      }
      if (transfers.size === 0) {
        if (implicitTransferHandle) implicitTransferHandle.done();
        if (hasRevealedTask()) emit();
        return;
      }
      if (!implicitTransferHandle) {
        implicitTransferHandle = start(label, { detail: 'Downloading…', implicit: true, delayMs });
      }
      if (hasRevealedTask()) {
        const t = now();
        if (event.done || t - lastTransferNotifyAt >= throttleMs) {
          lastTransferNotifyAt = t;
          emit();
        }
      }
    });
    const detach = () => {
      if (detached) return;
      detached = true;
      subscriptions.delete(detach);
      try { (off as (() => unknown) | undefined)?.(); } catch { /* ignore unsubscribe errors */ }
      for (const key of refs.values()) transfers.delete(key);
      refs.clear();
      if (!transfers.size) implicitTransferHandle?.done();
      if (hasRevealedTask()) emit();
    };
    subscriptions.add(detach);
    return detach;
  }

  function subscribe(listener: (snapshot: ActivitySnapshot) => void): () => void {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function destroy(): void {
    destroyed = true;
    for (const detach of subscriptions) detach();
    stopTicker();
    for (const task of tasks.values()) {
      if (task.revealTimer !== null) clearTimeoutFn(task.revealTimer);
    }
    tasks.clear();
    transfers.clear();
    implicitTransferHandle = null;
    listeners.clear();
  }

  return { start, track, attachContentProgress, snapshot, subscribe, destroy };
}

export interface ActivityHudOptions {
  getRoot?: () => (Node & ParentNode) | null | undefined;
  className?: string;
}

/**
 * Mount a polished, non-blocking floating progress HUD bound to an ActivityTracker.
 *
 * Uses vanilla DOM (`textContent` only), stays hidden whenever no task has
 * crossed the reveal threshold, moves cleanly into fullscreen elements, and
 * uses `pointer-events: none` so it never intercepts clicks or typing.
 */
export function mountActivityHud(
  tracker: Pick<ReturnType<typeof createActivityTracker>, 'subscribe' | 'snapshot'>,
  {
    getRoot = () => document.fullscreenElement ?? document.body,
    className = 'os-progress-hud',
  }: ActivityHudOptions = {},
) {
  const hud = document.createElement('div');
  hud.className = className;
  hud.setAttribute('role', 'status');
  hud.setAttribute('aria-live', 'polite');
  hud.setAttribute('aria-atomic', 'false');
  hud.hidden = true;

  const row = document.createElement('div');
  row.className = 'os-progress-row';

  const spinner = document.createElement('span');
  spinner.className = 'os-progress-spinner';
  spinner.setAttribute('aria-hidden', 'true');

  const copy = document.createElement('div');
  copy.className = 'os-progress-copy';

  const titleEl = document.createElement('strong');
  titleEl.className = 'os-progress-title';

  const detailEl = document.createElement('span');
  detailEl.className = 'os-progress-detail';

  copy.append(titleEl, detailEl);

  const meta = document.createElement('div');
  meta.className = 'os-progress-meta';

  const moreEl = document.createElement('span');
  moreEl.className = 'os-progress-more';
  moreEl.hidden = true;

  const statsEl = document.createElement('span');
  statsEl.className = 'os-progress-stats';

  meta.append(moreEl, statsEl);
  row.append(spinner, copy, meta);

  const track = document.createElement('div');
  track.className = 'os-progress-track';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');

  const fill = document.createElement('div');
  fill.className = 'os-progress-fill';
  track.append(fill);

  hud.append(row, track);

  function ensureMounted(): void {
    const root = getRoot?.();
    if (!root) return;
    if (hud.parentNode !== root) root.append(hud);
  }

  function render(snap: ActivitySnapshot | null | undefined): void {
    const primary = snap?.primary ?? null;
    if (!primary) {
      hud.hidden = true;
      hud.dataset.active = 'false';
      return;
    }
    ensureMounted();
    hud.hidden = false;
    hud.dataset.active = 'true';
    titleEl.textContent = primary.title;
    detailEl.textContent = primary.detail || '';
    detailEl.hidden = !primary.detail;
    if (snap && snap.extraCount > 0) {
      moreEl.hidden = false;
      moreEl.textContent = `+${snap.extraCount} more`;
    } else {
      moreEl.hidden = true;
      moreEl.textContent = '';
    }
    const detailMentionsBytes = Boolean(primary.detail && /\b(?:KB|MB|GB|%)\b/u.test(primary.detail));
    const parts: string[] = [];
    if (primary.transferText && !detailMentionsBytes) parts.push(primary.transferText);
    if (primary.elapsedSec >= 1) parts.push(`${primary.elapsedSec}s`);
    statsEl.textContent = parts.join(' · ');

    if (primary.fraction !== null) {
      const pct = Math.max(0, Math.min(100, Math.round(primary.fraction * 100)));
      track.dataset.indeterminate = 'false';
      track.setAttribute('aria-valuenow', String(pct));
      fill.style.width = `${pct}%`;
    } else {
      track.dataset.indeterminate = 'true';
      track.removeAttribute('aria-valuenow');
      fill.style.width = '';
    }
    track.setAttribute('aria-label', primary.detail ? `${primary.title}: ${primary.detail}` : primary.title);
  }

  const onFullscreenChange = () => {
    if (!hud.hidden) ensureMounted();
  };
  document.addEventListener('fullscreenchange', onFullscreenChange);
  const unsubscribe = tracker.subscribe(render);
  render(tracker.snapshot());

  return {
    element: hud,
    render,
    destroy() {
      unsubscribe();
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      hud.remove();
    },
  };
}
