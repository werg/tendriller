// Branch-safe, agent-extensible intra-SPA router for Tendriller pages.
//
// URL grammar (zero collision with confidential branches `#~<branch>` or `#invite=…`):
//   Public / default branch (`P/` or `P~<branch>/`):  #/<path>?<query>
//   Confidential branch (`#~<branch>`):               #~<branch>/<path>?<query>
//
// Staying within `#~<branch>/…` keeps `private-app-loader.mjs`'s `parseFragmentBranch()`
// stable on the same branch so navigating intra-SPA views never triggers a page reload,
// while linking to another branch (`~other/…` or `#~other/…`) transitions cleanly.

const BRANCH_NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

/**
 * A parsed location hash. `reserved` marks a hash that is not a route (an invite).
 * @typedef {{ branch: string | null, path: string, segments: string[], query: Record<string, string>, reserved: 'invite' | null }} Route
 */
/** The page runtime, as far as routing reads it. @typedef {{ readonly privateApp?: { readonly branch?: string, readonly available?: readonly { readonly branch: string }[] }, readonly identity?: { readonly base?: string } }} RouterRuntime */
/** @typedef {Record<string, unknown> | null} RouteQuery */

/**
 * Normalize a route path to a leading-slash clean path like `/overview` or `/plans/auth-rfc`.
 * @param {unknown} input
 */
export function normalizeRoutePath(input, fallback = '/overview') {
  const raw = String(input ?? '').trim();
  if (!raw || raw === '/' || raw === '#') return fallback;
  const stripped = raw.replace(/^#/, '').replace(/^~[a-z0-9][a-z0-9_-]{0,47}(?=\/|$)/u, '');
  const [pathOnly] = stripped.split('?');
  const cleaned = pathOnly.replace(/^\/+/, '').replace(/\/+$/, '');
  return cleaned ? `/${cleaned}` : fallback;
}

/**
 * Parse a location hash into `{ branch, path, segments, query, reserved }`.
 * Leaves `#invite=…` untouched (`reserved: 'invite'`).
 * @returns {Route}
 */
export function parseRouteHash(hash = typeof location !== 'undefined' ? location.hash : '', { defaultPath = '/overview' } = {}) {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw) {
    return { branch: null, path: defaultPath, segments: defaultPath.slice(1).split('/').filter(Boolean), query: {}, reserved: null };
  }
  if (/^invite=/iu.test(raw)) {
    return { branch: null, path: defaultPath, segments: defaultPath.slice(1).split('/').filter(Boolean), query: {}, reserved: 'invite' };
  }
  let branch = null;
  let rest = raw;
  const branchMatch = /^~([a-z0-9][a-z0-9_-]{0,47})(?:\/(.*))?$/u.exec(raw);
  if (branchMatch) {
    branch = branchMatch[1];
    rest = branchMatch[2] ?? '';
  }
  const qIndex = rest.indexOf('?');
  const rawPath = qIndex >= 0 ? rest.slice(0, qIndex) : rest;
  const rawQuery = qIndex >= 0 ? rest.slice(qIndex + 1) : '';
  const path = normalizeRoutePath(rawPath, defaultPath);
  /** @type {Record<string, string>} */
  const query = {};
  if (rawQuery) {
    for (const [k, v] of new URLSearchParams(rawQuery)) query[k] = v;
  }
  const segments = path.slice(1).split('/').filter(Boolean).map(s => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  return { branch, path, segments, query, reserved: null };
}

/**
 * Build a branch-preserving hash string (`#/<path>` or `#~<branch>/<path>`).
 * @param {unknown} path
 * @param {{ branch?: string | null, query?: Record<string, unknown> | null, defaultPath?: string }} [options]
 */
export function formatRouteHash(path, { branch = null, query = null, defaultPath = '/overview' } = {}) {
  const cleanPath = normalizeRoutePath(path, defaultPath);
  const qs = query && typeof query === 'object'
    ? new URLSearchParams(/** @type {Record<string, string>} */ (Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '')))).toString()
    : '';
  const suffix = `${cleanPath}${qs ? `?${qs}` : ''}`;
  if (branch && BRANCH_NAME.test(branch)) {
    return `#~${branch}${suffix}`;
  }
  return `#${suffix}`;
}

/**
 * Build a URL targeting a published UI branch (public `P~<branch>/` or confidential `#~<branch>/<path>`).
 * @param {unknown} branchId
 * @param {unknown} [path]
 * @param {{ runtime?: RouterRuntime | null, confidential?: boolean, query?: RouteQuery }} [options]
 */
export function branchRouteUrl(branchId, path = '/overview', {
  runtime = typeof window !== 'undefined' ? /** @type {RouterRuntime | undefined} */ (window.tendril) : null,
  confidential = false,
  query = null,
} = {}) {
  const target = String(branchId ?? '').trim();
  if (!BRANCH_NAME.test(target)) return formatRouteHash(path, { query });
  const privAvailable = Array.isArray(runtime?.privateApp?.available) ? runtime.privateApp.available : [];
  const isConfidential = confidential || privAvailable.some(item => item.branch === target);
  if (isConfidential) {
    return formatRouteHash(path, { branch: target, query });
  }
  const base = runtime?.identity?.base ?? (typeof location !== 'undefined' ? new URL('/', location.href).href : '/');
  const url = new URL(`~${encodeURIComponent(target)}/`, base);
  url.hash = formatRouteHash(path, { query });
  return url.href;
}

/**
 * Create a lightweight, branch-safe SPA router.
 * Automatically preserves any active confidential branch (`#~<branch>/…`) on navigation so
 * intra-SPA route transitions never reload the page or drop the active confidential branch.
 * @param {{ defaultPath?: string, runtime?: RouterRuntime | null, onRoute?: (route: Route) => unknown }} [options]
 */
export function createPageRouter({
  defaultPath = '/overview',
  runtime = typeof window !== 'undefined' ? /** @type {RouterRuntime | undefined} */ (window.tendril) : null,
  onRoute,
} = {}) {
  /** @type {Set<(route: Route) => unknown>} */
  const listeners = new Set();
  if (typeof onRoute === 'function') listeners.add(onRoute);

  const activePrivateBranch = () => {
    const parsed = parseRouteHash(typeof location !== 'undefined' ? location.hash : '', { defaultPath });
    if (parsed.branch) return parsed.branch;
    const priv = runtime?.privateApp?.branch;
    return priv && priv !== 'main' && BRANCH_NAME.test(priv) ? priv : null;
  };

  let current = parseRouteHash(typeof location !== 'undefined' ? location.hash : '', { defaultPath });

  const emit = () => {
    const next = parseRouteHash(typeof location !== 'undefined' ? location.hash : '', { defaultPath });
    if (next.reserved === 'invite') return;
    current = next;
    for (const fn of listeners) fn(current);
  };

  const onHashChange = () => emit();
  if (typeof window !== 'undefined') window.addEventListener('hashchange', onHashChange);

  /**
   * @param {unknown} path
   * @param {{ branch?: string | null, query?: RouteQuery }} [options]
   */
  const href = (path, { branch, query } = {}) => {
    const effectiveBranch = branch === undefined ? activePrivateBranch() : branch;
    return formatRouteHash(path, { branch: effectiveBranch, query, defaultPath });
  };

  /**
   * @param {unknown} path
   * @param {{ branch?: string | null, query?: RouteQuery, replace?: boolean }} [options]
   */
  const navigate = (path, { branch, query, replace = false } = {}) => {
    const nextHash = href(path, { branch, query });
    if (typeof location === 'undefined') return nextHash;
    if (replace && typeof history !== 'undefined' && typeof history.replaceState === 'function') {
      history.replaceState(null, '', nextHash);
      emit();
    } else if (location.hash !== nextHash) {
      location.hash = nextHash;
    } else {
      emit();
    }
    return nextHash;
  };

  /**
   * Resolve a link authored by an agent in Markdown or UI:
   * - `#/plans/auth` -> preserves current confidential branch (`#~<branch>/plans/auth`)
   * - `#~review/overview` -> jumps to confidential branch `review`
   * - `~review/#/overview` -> jumps to published branch `P~review/#/overview`
   */
  const resolveLink = (/** @type {unknown} */ rawHref) => {
    const value = String(rawHref ?? '').trim();
    if (!value) return null;
    if (value.startsWith('#/')) {
      const qIdx = value.indexOf('?');
      const pathPart = qIdx >= 0 ? value.slice(1, qIdx) : value.slice(1);
      const queryObj = qIdx >= 0 ? Object.fromEntries(new URLSearchParams(value.slice(qIdx + 1))) : null;
      return { kind: 'spa', href: href(pathPart, { query: queryObj }), path: normalizeRoutePath(pathPart, defaultPath), query: queryObj };
    }
    const confMatch = /^#~([a-z0-9][a-z0-9_-]{0,47})(\/.*)?$/u.exec(value);
    if (confMatch) {
      return { kind: 'branch', confidential: true, branch: confMatch[1], href: value };
    }
    const pubBranchMatch = /^~([a-z0-9][a-z0-9_-]{0,47})(?:\/(?:#(\/.*))?)?$/u.exec(value);
    if (pubBranchMatch) {
      const targetHref = branchRouteUrl(pubBranchMatch[1], pubBranchMatch[2] || defaultPath, { runtime });
      return { kind: 'branch', confidential: false, branch: pubBranchMatch[1], href: targetHref };
    }
    try {
      const parsed = new URL(value, typeof location !== 'undefined' ? location.href : 'https://tendriller.invalid/');
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return { kind: 'external', href: parsed.href };
      }
    } catch { /* ignore */ }
    return null;
  };

  return Object.freeze({
    get current() { return current; },
    href,
    navigate,
    resolveLink,
    branchUrl: (/** @type {unknown} */ branchId, /** @type {unknown} */ path = defaultPath, /** @type {Parameters<typeof branchRouteUrl>[2]} */ opts = {}) => branchRouteUrl(branchId, path, { runtime, ...opts }),
    subscribe(/** @type {(route: Route) => unknown} */ fn) {
      listeners.add(fn);
      fn(current);
      return () => listeners.delete(fn);
    },
    close() {
      if (typeof window !== 'undefined') window.removeEventListener('hashchange', onHashChange);
      listeners.clear();
    },
  });
}
