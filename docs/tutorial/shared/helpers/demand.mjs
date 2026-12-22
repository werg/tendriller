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
import { factCounts, sessionDemand } from './demand-session.mjs';

export { costsSince, COST_COUNTERS, factCounts, sessionDemand } from './demand-session.mjs';

const VERIFY_KEY = 'tendril.verify.v1';
/** A sampled audit re-runs about one step in this many. */
export const DEFAULT_SAMPLE = 20;
/** The largest prefetch an intent may start. */
export const PREFETCH_MAX_BYTES = 512 * 1024;

/**
 * Chronolog's verification policy from a setting: `never` (show signed steps, run none again),
 * `always`, or `sample` / `{ sample: n }` (about one in n).
 */
export function parseVerifyPolicy(value) {
  if (value === 'never' || value === 'always') return value;
  if (value === 'sample') return { sample: DEFAULT_SAMPLE };
  if (value && typeof value === 'object' && Number.isSafeInteger(value.sample) && value.sample >= 1) return { sample: value.sample, ...(typeof value.seed === 'string' ? { seed: value.seed } : {}) };
  const n = /^sample:(\d+)$/u.exec(String(value ?? ''))?.[1];
  return n && Number(n) >= 1 ? { sample: Number(n) } : null;
}

/**
 * How this device checks others' steps: its own choice, else the page's (`data-verify` on the
 * document, from the page's `verify` parameter), else `never`.
 */
export function verifyPolicy({ storage = globalThis.localStorage, root = globalThis.document?.documentElement } = {}) {
  let mine = null;
  try { mine = storage?.getItem(VERIFY_KEY) ?? null; } catch { /* No storage: the page's choice stands. */ }
  return parseVerifyPolicy(mine) ?? parseVerifyPolicy(root?.dataset?.verify) ?? 'never';
}

export function setVerifyPolicy(policy, { storage = globalThis.localStorage } = {}) {
  const parsed = parseVerifyPolicy(policy);
  if (!parsed) throw new TypeError('Unknown verification policy');
  try { storage?.setItem(VERIFY_KEY, typeof parsed === 'string' ? parsed : `sample:${parsed.sample}`); } catch { /* The choice lasts for this page only. */ }
}

/** Whether `policy` alone has this device run `point` (a step with an `id`) again. Stable per step. */
export function policyPicks(point, policy = verifyPolicy()) {
  if (policy === 'always') return true;
  if (!policy || typeof policy !== 'object') return false;
  let hash = 0x811c9dc5;
  for (const ch of `${policy.seed ?? ''}\u0000${point?.id ?? ''}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return hash % policy.sample === 0;
}

/** The user asked to save data, or the link is slow 2G. */
export function savesData(connection = globalThis.navigator?.connection) {
  return Boolean(connection?.saveData) || ['slow-2g', '2g'].includes(connection?.effectiveType);
}

/**
 * Whether a prefetch of `bytes` may start: a known size within `maxBytes`, a shown page, no data saver.
 * @param {{ bytes?: any, visible?: boolean, connection?: any, maxBytes?: any }} [options]
 */
export function canPrefetch({ bytes, visible = !globalThis.document?.hidden, connection = globalThis.navigator?.connection, maxBytes = PREFETCH_MAX_BYTES } = {}) {
  return visible && !savesData(connection) && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= Math.min(maxBytes, PREFETCH_MAX_BYTES);
}

/**
 * Start `load` once, when the user shows intent: a pointer resting on one of `elements` for
 * `delayMs`, or keyboard focus. Skipped when `canPrefetch` refuses `bytes`. Returns `stop()`.
 * @param {any} elements
 * @param {any} load
 * @param {{ bytes?: any, delayMs?: number, maxBytes?: any, connection?: any }} [options]
 */
export function prefetchOnIntent(elements, load, { bytes, delayMs = 180, maxBytes, connection } = {}) {
  const targets = (Array.isArray(elements) ? elements : [elements]).filter(Boolean);
  let started = false, timer = null;
  const start = () => {
    clearTimeout(timer);
    if (started || !canPrefetch({ bytes, maxBytes, ...(connection !== undefined ? { connection } : {}) })) return;
    started = true;
    stop();
    void Promise.resolve().then(load).catch(() => {});
  };
  const enter = () => { clearTimeout(timer); timer = setTimeout(start, delayMs); };
  const leave = () => clearTimeout(timer);
  const listeners = [['pointerenter', enter], ['pointerleave', leave], ['focus', start]];
  for (const el of targets) for (const [type, fn] of listeners) el.addEventListener(type, fn);
  function stop() {
    clearTimeout(timer);
    for (const el of targets) for (const [type, fn] of listeners) el.removeEventListener(type, fn);
  }
  return stop;
}

/**
 * The page's views and what their user does with them. `session` (or a function giving it) gives the leases, Verify,
 * attestation and costs (`sessionDemand`); `policy()` the verification policy, read at each check.
 * @param {{ session?: any, document?: Document, policy?: (...args: any[]) => any, pageVisible?: (...args: any[]) => any }} [options]
 */
export function createDemand({
  session = null,
  document = globalThis.document,
  policy = () => verifyPolicy(),
  pageVisible = () => (document ? document.visibilityState !== 'hidden' : true),
} = {}) {
  // `session` may be a function, for a page whose session opens after its views exist.
  const sessionOf = typeof session === 'function' ? session : () => session;
  let bound, cached = null;
  const backend = () => {
    const current = sessionOf() ?? null;
    if (!cached || current !== bound) { bound = current; cached = sessionDemand(current); }
    return cached;
  };
  const views = new Map();
  const watchers = new Set();
  const notify = view => { for (const fn of watchers) fn(view); };
  // A Verify or proof check is done, whatever it found: what this browser has checked may have changed
  const checkedWatchers = new Set();
  const afterCheck = work => Promise.resolve(work()).finally(() => {
    for (const fn of [...checkedWatchers]) {
      try { fn(); } catch (error) { reportError(error); }
    }
  });
  const onPage = () => { for (const view of views.values()) view.refresh(); };
  document?.addEventListener?.('visibilitychange', onPage);

  const sameTarget = (a, b) => {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    return a.topic === b.topic && a.domain === b.domain && a.factId === b.factId;
  };

  /**
   * @param {string} id
   * @param {{ target?: any, [meta: string]: any }} [options]
   */
  function view(id, { target = null, ...meta } = {}) {
    if (views.has(id)) return views.get(id).update({ target, ...meta });
    const state = { visible: false, interacting: false };
    let closed = false, lease = null;
    const listeners = new Set(), materializers = new Map(), verifiers = new Set();
    const shown = () => state.visible && pageVisible();
    // A lease while shown or acted on; acting on it once it is held.
    const syncLease = () => {
      const wanted = !closed && target !== null && (shown() || state.interacting);
      if (wanted && !lease) lease = backend().observe(target);
      if (lease && wanted && state.interacting) lease.act();
      if (lease && wanted && !state.interacting && lease.acting) lease.observe?.();
      if (lease && !wanted) { lease.release(); lease = null; }
    };
    const start = key => {
      const entry = materializers.get(key);
      if (!entry || entry.close) return;
      try {
        const close = entry.open();
        // An async `open` closes once it has opened.
        entry.close = typeof close === 'function' ? close
          : typeof close?.then === 'function' ? () => void close.then(fn => typeof fn === 'function' && fn(), () => {})
            : () => {};
      } catch (error) { entry.close = null; reportError(error); }
    };
    const stopOne = key => {
      const entry = materializers.get(key);
      const close = entry?.close;
      if (!close) return;
      entry.close = null;
      try { close(); } catch (error) { reportError(error); }
    };
    const handle = {
      id,
      get target() { return target; },
      meta: { ...meta },
      get state() { return { visible: shown(), interacting: state.interacting }; },
      /** On screen, on a shown page. */
      get visible() { return shown(); },
      get interacting() { return state.interacting; },
      /** Declare `{ visible, interacting }` (either). */
      set(next = {}) {
        if (closed) return handle;
        const before = { ...state };
        for (const key of ['visible', 'interacting']) if (key in next) state[key] = Boolean(next[key]);
        if (before.visible !== state.visible || before.interacting !== state.interacting) handle.refresh();
        return handle;
      },
      update(more = {}) {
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
      executes(point = null) {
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
    /**
     * Every view, or those matching `test(view)`.
     * @param {(...args: any[]) => any} [test]
     */
    views: (test = () => true) => [...views.values()].filter(test),
    /** The `meta[key]` of each visible view (the pids of the windows on screen, say). */
    shown(key = 'id') {
      const out = new Set();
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

function reportError(error) {
  if (typeof globalThis.reportError === 'function') globalThis.reportError(error);
  else console.error(error);
}
