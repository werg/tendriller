// Lazy by default: a page pays for what its user looks at or touches.
//
// Every replica folds the page's signed facts (signatures, authority, attestations: cheap). Beyond
// that, each view says what its user is doing with it, and the page does only that much work:
//
//   visible      the view is on screen. Only then does it read its data (the latest checkpoint,
//                not history) and fetch the content it renders.
//   interacting  the user acts on the view (types, runs, plays, joins). Only then does this device
//                run programs on that state: others' steps arrive signed and are folded.
//   verify       the user pressed Verify, or the verification policy picks a step: this device
//                runs others' steps again and reports whether they hold.
//
// A visible view holds a lease on its target (`session.demand.observe`), interacting acts on it,
// hiding or closing releases it (see demand-session.mjs). Show who signed a value (signer,
// receipts, notary, zk proof) in place of running it again; never make the display wait for a
// verification.
//
//   import { createDemand, prefetchOnIntent } from '@tendriller/kit/helpers/demand';
//   const demand = createDemand({ session });
//   const view = demand.view('chess', { target: { topic: 'wm' }, pid: 'p1' });
//   view.materialize(() => live.subscribe(render));        // subscribed only while shown
//   view.set({ visible: true });                           // the window manager or the router says so
//   input.onfocus = () => view.set({ interacting: true });
//   if (view.executes(point)) await replay(point); else showSigned(point);
//   verifyButton.onclick = () => view.verify();             // the session's check and the app's own
//   prefetchOnIntent(button, () => loadApp(), { bytes: 180_000 });
import { factCounts, sessionDemand } from './demand-session.ts';
import type { DemandSession, DemandBackend, PageLease, Costs } from './demand-session.ts';
import type { DemandTarget } from '@chronolog/peer-session';

export type { DemandSession, DemandBackend, PageLease, Costs, DemandTarget };

export type VerifyPolicy = 'never' | 'always' | { sample: number; seed?: string };

/** `navigator.connection`, as read here. */
export interface Connection {
  saveData?: boolean;
  effectiveType?: string;
}

export interface ViewState {
  visible: boolean;
  interacting: boolean;
}

/** One view of a page and what its user does with it. */
export interface DemandView {
  id: string;
  target: DemandTarget | null;
  meta: Record<string, unknown>;
  state: ViewState;
  /** On screen, on a shown page. */
  visible: boolean;
  interacting: boolean;
  set: (next?: Partial<ViewState>) => DemandView;
  update: (more?: { target?: DemandTarget | null; [meta: string]: unknown }) => DemandView;
  executes: (point?: { id?: unknown } | null) => boolean;
  onVerify: (fn: () => unknown) => () => void;
  verify: () => Promise<{ session: unknown; apps: unknown[] }>;
  attestation: () => unknown;
  materialize: (open: () => unknown) => () => void;
  on: (fn: (state: ViewState) => void) => () => void;
  refresh: () => void;
  close: () => void;
}

/** The page's demand (`createDemand`). */
export interface Demand {
  view: (id: string, options?: { target?: DemandTarget | null; [meta: string]: unknown }) => DemandView;
  get: (id: string) => DemandView | null;
  views: (test?: (view: DemandView) => unknown) => DemandView[];
  shown: (key?: string) => Set<unknown>;
  costs: () => Costs | Promise<Costs>;
  attestation: (target: DemandTarget) => unknown;
  verify: (target: DemandTarget) => Promise<unknown>;
  factAttestation: (factId: string) => Promise<ReturnType<typeof factCounts>>;
  checkProof: (target: DemandTarget) => Promise<unknown>;
  evidence: () => Promise<readonly unknown[]>;
  onChange: (fn: (view: DemandView) => void) => () => void;
  onChecked: (fn: () => void) => () => void;
  close: () => void;
}

export { costsSince, COST_COUNTERS, factCounts, sessionDemand } from './demand-session.ts';

const VERIFY_KEY = 'tendril.verify.v1';
/** A sampled audit re-runs about one step in this many. */
export const DEFAULT_SAMPLE = 20;
/** The largest prefetch an intent may start. */
export const PREFETCH_MAX_BYTES = 512 * 1024;

/**
 * Chronolog's verification policy from a setting: `never` (show signed steps, run none again),
 * `always`, or `sample` / `{ sample: n }` (about one in n).
 */
export function parseVerifyPolicy(value: unknown): VerifyPolicy | null {
  if (value === 'never' || value === 'always') return value;
  if (value === 'sample') return { sample: DEFAULT_SAMPLE };
  const given = (typeof value === 'object' ? value : null) as { sample?: unknown; seed?: unknown } | null;
  if (given && typeof given.sample === 'number' && Number.isSafeInteger(given.sample) && given.sample >= 1) return { sample: given.sample, ...(typeof given.seed === 'string' ? { seed: given.seed } : {}) };
  const n = /^sample:(\d+)$/u.exec(String(value ?? ''))?.[1];
  return n && Number(n) >= 1 ? { sample: Number(n) } : null;
}

/**
 * How this device checks others' steps: its own choice, else the page's (`data-verify` on the
 * document, from the page's `verify` parameter), else `never`.
 */
export function verifyPolicy(
  { storage = globalThis.localStorage, root = globalThis.document?.documentElement }: { storage?: Pick<Storage, 'getItem'> | null; root?: HTMLElement | null } = {},
): VerifyPolicy {
  let mine: string | null = null;
  try { mine = storage?.getItem(VERIFY_KEY) ?? null; } catch { /* No storage: the page's choice stands. */ }
  return parseVerifyPolicy(mine) ?? parseVerifyPolicy(root?.dataset?.verify) ?? 'never';
}

/** Keep this device's choice. */
export function setVerifyPolicy(
  policy: unknown,
  { storage = globalThis.localStorage }: { storage?: Pick<Storage, 'setItem'> | null } = {},
): void {
  const parsed = parseVerifyPolicy(policy);
  if (!parsed) throw new TypeError('Unknown verification policy');
  try { storage?.setItem(VERIFY_KEY, typeof parsed === 'string' ? parsed : `sample:${parsed.sample}`); } catch { /* The choice lasts for this page only. */ }
}

/** Whether `policy` alone has this device run `point` (a step with an `id`) again. Stable per step. */
export function policyPicks(point: { id?: unknown } | null | undefined, policy: VerifyPolicy | null = verifyPolicy()): boolean {
  if (policy === 'always') return true;
  if (!policy || typeof policy !== 'object') return false;
  let hash = 0x811c9dc5;
  for (const ch of `${policy.seed ?? ''}\u0000${point?.id ?? ''}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash % policy.sample === 0;
}

/** `navigator.connection`, where the browser has it. */
const linkNow = (): Connection | undefined => (globalThis.navigator as (Navigator & { connection?: Connection }) | undefined)?.connection;

/** The user asked to save data, or the link is slow 2G. */
export function savesData(connection: Connection | null | undefined = linkNow()): boolean {
  return Boolean(connection?.saveData) || (typeof connection?.effectiveType === 'string' && ['slow-2g', '2g'].includes(connection.effectiveType));
}

/** Whether a prefetch of `bytes` may start: a known size within `maxBytes`, a shown page, no data saver. */
export function canPrefetch(
  {
    bytes,
    visible = !globalThis.document?.hidden,
    connection = linkNow(),
    maxBytes = PREFETCH_MAX_BYTES,
  }: { bytes?: number; visible?: boolean; connection?: Connection | null; maxBytes?: number } = {},
): boolean {
  return visible && !savesData(connection) && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= Math.min(maxBytes, PREFETCH_MAX_BYTES);
}

/**
 * Start `load` once, when the user shows intent: a pointer resting on one of `elements` for
 * `delayMs`, or keyboard focus. Skipped when `canPrefetch` refuses `bytes`. Returns `stop()`.
 */
export function prefetchOnIntent(
  elements: EventTarget | null | undefined | readonly (EventTarget | null | undefined)[],
  load: () => unknown,
  { bytes, delayMs = 180, maxBytes, connection }: { bytes?: number; delayMs?: number; maxBytes?: number; connection?: Connection | null } = {},
): () => void {
  const targets = (Array.isArray(elements) ? elements : [elements]).filter((el): el is EventTarget => Boolean(el));
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    clearTimeout(timer);
    if (started || !canPrefetch({ bytes, maxBytes, ...(connection !== undefined ? { connection } : {}) })) return;
    started = true;
    stop();
    void Promise.resolve().then(load).catch(() => {});
  };
  const enter = () => { clearTimeout(timer); timer = setTimeout(start, delayMs); };
  const leave = () => clearTimeout(timer);
  const listeners = [['pointerenter', enter], ['pointerleave', leave], ['focus', start]] as const;
  for (const el of targets) for (const [type, fn] of listeners) el.addEventListener(type, fn);
  function stop() {
    clearTimeout(timer);
    for (const el of targets) for (const [type, fn] of listeners) el.removeEventListener(type, fn);
  }
  return stop;
}

export interface CreateDemandOptions {
  session?: DemandSession | (() => DemandSession | null | undefined) | null;
  document?: Document;
  policy?: () => VerifyPolicy;
  pageVisible?: () => boolean;
}

/**
 * The page's views and what their user does with them. `session` (or a function giving it) gives the leases, Verify,
 * attestation and costs (`sessionDemand`); `policy()` the verification policy, read at each check.
 */
export function createDemand({
  session = null,
  document = globalThis.document,
  policy = () => verifyPolicy(),
  pageVisible = () => (document ? document.visibilityState !== 'hidden' : true),
}: CreateDemandOptions = {}): Demand {
  // `session` may be a function, for a page whose session opens after its views exist.
  const sessionOf = typeof session === 'function' ? session : () => session;
  let bound: DemandSession | null | undefined;
  let cached: Readonly<DemandBackend> | null = null;
  const backend = (): Readonly<DemandBackend> => {
    const current = sessionOf() ?? null;
    if (!cached || current !== bound) { bound = current; cached = sessionDemand(current); }
    return cached;
  };
  const views = new Map<string, DemandView>();
  const watchers = new Set<(view: DemandView) => void>();
  const notify = (view: DemandView) => { for (const fn of watchers) fn(view); };
  // A Verify or proof check is done, whatever it found: what this browser has checked may have changed
  const checkedWatchers = new Set<() => void>();
  const afterCheck = (work: () => unknown) => Promise.resolve(work()).finally(() => {
    for (const fn of [...checkedWatchers]) {
      try { fn(); } catch (error) { reportError(error); }
    }
  });
  const onPage = () => { for (const view of views.values()) view.refresh(); };
  document?.addEventListener?.('visibilitychange', onPage);

  const sameTarget = (a: DemandTarget | null, b: DemandTarget | null): boolean => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    return a.topic === b.topic && a.domain === b.domain && a.factId === b.factId;
  };

  function view(id: string, { target = null, ...meta }: { target?: DemandTarget | null; [meta: string]: unknown } = {}): DemandView {
    const known = views.get(id);
    if (known) return known.update({ target, ...meta });
    const state: ViewState = { visible: false, interacting: false };
    let closed = false;
    let lease: (PageLease & { acting?: boolean }) | null = null;
    const listeners = new Set<(state: ViewState) => void>();
    const materializers = new Map<object, { open: () => unknown; close: (() => void) | null }>();
    const verifiers = new Set<() => unknown>();
    const shown = () => state.visible && pageVisible();
    // A lease while shown or acted on; acting on it once it is held.
    const syncLease = () => {
      const wanted = !closed && target !== null && (shown() || state.interacting);
      if (wanted && !lease) lease = backend().observe(target as DemandTarget);
      if (lease && wanted && state.interacting) lease.act();
      if (lease && wanted && !state.interacting && lease.acting) lease.observe?.();
      if (lease && !wanted) { lease.release(); lease = null; }
    };
    const start = (key: object) => {
      const entry = materializers.get(key);
      if (!entry || entry.close) return;
      try {
        const close = entry.open();
        // An async `open` closes once it has opened.
        const later = close as { then?: unknown } | null | undefined;
        entry.close = typeof close === 'function' ? (close as () => void)
          : typeof later?.then === 'function' ? () => void (close as PromiseLike<unknown>).then(fn => typeof fn === 'function' && fn(), () => {})
            : () => {};
      } catch (error) { entry.close = null; reportError(error); }
    };
    const stopOne = (key: object) => {
      const entry = materializers.get(key);
      const close = entry?.close;
      if (!close) return;
      entry.close = null;
      try { close(); } catch (error) { reportError(error); }
    };
    const handle: DemandView = {
      id,
      get target() { return target; },
      meta: { ...meta },
      get state() { return { visible: shown(), interacting: state.interacting }; },
      /** On screen, on a shown page. */
      get visible() { return shown(); },
      get interacting() { return state.interacting; },
      /** Declare `{ visible, interacting }` (either). */
      set(next: Partial<ViewState> = {}) {
        if (closed) return handle;
        const before = { ...state };
        for (const key of ['visible', 'interacting'] as const) if (key in next) state[key] = Boolean(next[key]);
        if (before.visible !== state.visible || before.interacting !== state.interacting) handle.refresh();
        return handle;
      },
      update(more: { target?: DemandTarget | null; [meta: string]: unknown } = {}) {
        if (closed) return handle;
        const { target: nextTarget, ...rest } = more;
        Object.assign(handle.meta, rest);
        if ('target' in more && !sameTarget(target, nextTarget ?? null)) {
          if (lease) { lease.release(); lease = null; }
          target = nextTarget ?? null;
          syncLease();
          notify(handle);
        }
        return handle;
      },
      /** Whether this device runs `point` (a step someone else signed): its user acts, or the policy picks it. */
      executes(point: { id?: unknown } | null = null) {
        return state.interacting || policyPicks(point, policy());
      },
      /** `fn()` runs on Verify, beside the session's own check (an app's replay, say). Returns `stop()`. */
      onVerify(fn) { verifiers.add(fn); return () => verifiers.delete(fn); },
      /** The user pressed Verify: the session re-runs the claimed steps behind the target, and the app its own. */
      async verify() {
        const [checked, ...apps] = await Promise.all([target ? afterCheck(() => backend().verify(target)) : null, ...[...verifiers].map(fn => fn())]);
        return { session: checked, apps };
      },
      /** How the target's value was obtained (`{ claimed, verified, claimers, … }`), or null if unknown. May be a promise. */
      attestation() { return target ? backend().attestation(target) : null; },
      /**
       * Run `open` while the view is visible: at once if it is, and each time it is shown again.
       * Its returned function (if any) runs when the view is hidden or closed. Returns `stop()`.
       */
      materialize(open) {
        const key = {};
        materializers.set(key, { open, close: null });
        if (shown()) start(key);
        return () => { stopOne(key); materializers.delete(key); };
      },
      /** `fn(state)` on every change. Returns `stop()`. */
      on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      refresh() {
        if (closed) return;
        const now = shown();
        for (const key of materializers.keys()) now ? start(key) : stopOne(key);
        syncLease();
        const current = handle.state;
        for (const fn of listeners) fn(current);
        notify(handle);
      },
      close() {
        if (closed) return;
        for (const key of materializers.keys()) stopOne(key);
        materializers.clear();
        closed = true;
        syncLease();
        listeners.clear();
        verifiers.clear();
        views.delete(id);
        notify(handle);
      },
    };
    views.set(id, handle);
    return handle;
  }

  return {
    view,
    get: id => views.get(id) ?? null,
    /** Every view, or those matching `test(view)`. */
    views: (test: (view: DemandView) => unknown = () => true) => [...views.values()].filter(test),
    /** The `meta[key]` of each visible view (the pids of the windows on screen, say). */
    shown(key = 'id') {
      const out = new Set<unknown>();
      for (const v of views.values()) if (v.visible) out.add(key === 'id' ? v.id : v.meta[key]);
      out.delete(undefined);
      return out;
    },
    /** The session's cost counters now (`costsSince(before, after)` for a difference). */
    costs: () => backend().costs(),
    /** How a target's value was obtained, without a view (no lease: a badge or panel reads it). May be a promise. */
    attestation: target => backend().attestation(target),
    /** The user's Verify on a target with no view of its own (a terminal result, a file, `{ factId }`). */
    verify: target => afterCheck(() => backend().verify(target)),
    /**
     * One result's badge: what its fact's fold rests on, as the counts `trustBadge` reads, with its
     * `basis`, `claimers` and any `proofRef`. Null when this session did not fold the fact (it lies
     * under the checkpoint the replica started from, or the session cannot say yet).
     */
    factAttestation: async factId => (typeof factId === 'string' && factId ? factCounts(await backend().attestation({ factId })) : null),
    /** The user's "check the proof": adopt every proof behind the target again here. */
    checkProof: target => afterCheck(() => backend().checkProof?.(target) ?? Promise.resolve({ checked: 0, failed: 0, unavailable: true })),
    /** Overturns and disputes the session saw: what differed when a check failed. */
    evidence: async () => (await backend().evidence?.()) ?? [],
    /** `fn(view)` when any view changes. Returns `stop()`. */
    onChange(fn) { watchers.add(fn); return () => watchers.delete(fn); },
    /** `fn()` when a Verify or proof check ends (a view's too), whether it found anything or failed. Returns `stop()`. */
    onChecked(fn) { checkedWatchers.add(fn); return () => checkedWatchers.delete(fn); },
    close() {
      document?.removeEventListener?.('visibilitychange', onPage);
      for (const v of [...views.values()]) v.close();
      watchers.clear();
      checkedWatchers.clear();
    },
  };
}

function reportError(error: unknown): void {
  if (typeof globalThis.reportError === 'function') globalThis.reportError(error);
  else console.error(error);
}
