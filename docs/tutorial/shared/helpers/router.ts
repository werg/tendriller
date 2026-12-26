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

/** A parsed location hash. `reserved` marks a hash that is not a route (an invite). */
export interface Route {
  branch: string | null;
  path: string;
  segments: string[];
  query: Record<string, string>;
  reserved: 'invite' | null;
}

/** The page runtime, as far as routing reads it. */
export interface RouterRuntime {
  readonly privateApp?: {
    readonly branch?: string;
    readonly available?: readonly { readonly branch: string }[];
  };
  readonly identity?: {
    readonly base?: string;
  };
}

export type RouteQuery = Record<string, unknown> | null;

export interface ParseRouteHashOptions {
  defaultPath?: string;
}

export interface FormatRouteHashOptions {
  branch?: string | null;
  query?: RouteQuery;
  defaultPath?: string;
}

export interface BranchRouteUrlOptions {
  runtime?: RouterRuntime | null;
  confidential?: boolean;
  query?: RouteQuery;
}

export interface CreatePageRouterOptions {
  defaultPath?: string;
  runtime?: RouterRuntime | null;
  onRoute?: (route: Route) => unknown;
}

export interface RouterHrefOptions {
  branch?: string | null;
  query?: RouteQuery;
}

export interface RouterNavigateOptions extends RouterHrefOptions {
  replace?: boolean;
}

export type ResolvedLink =
  | { kind: 'spa'; href: string; path: string; query: Record<string, string> | null }
  | { kind: 'branch'; confidential: boolean; branch: string; href: string }
  | { kind: 'external'; href: string };

/**
 * Normalize a route path to a leading-slash clean path like `/overview` or `/plans/auth-rfc`.
 */
export function normalizeRoutePath(input: unknown, fallback = '/overview'): string {
  const raw = String(input ?? '').trim();
  if (!raw || raw === '/' || raw === '#') return fallback;
  const stripped = raw.replace(/^#/, '').replace(/^~[a-z0-9][a-z0-9_-]{0,47}(?=\/|$)/u, '');
  const [pathOnly = ''] = stripped.split('?');
  const cleaned = pathOnly.replace(/^\/+/, '').replace(/\/+$/, '');
  return cleaned ? `/${cleaned}` : fallback;
}

/**
 * Parse a location hash into `{ branch, path, segments, query, reserved }`.
 * Leaves `#invite=…` untouched (`reserved: 'invite'`).
 */
export function parseRouteHash(
  hash: string = typeof location !== 'undefined' ? location.hash : '',
  { defaultPath = '/overview' }: ParseRouteHashOptions = {},
): Route {
  const raw = String(hash ?? '').replace(/^#/, '');
  if (!raw) {
    return { branch: null, path: defaultPath, segments: defaultPath.slice(1).split('/').filter(Boolean), query: {}, reserved: null };
  }
  if (/^invite=/iu.test(raw)) {
    return { branch: null, path: defaultPath, segments: defaultPath.slice(1).split('/').filter(Boolean), query: {}, reserved: 'invite' };
  }
  let branch: string | null = null;
  let rest = raw;
  const branchMatch = /^~([a-z0-9][a-z0-9_-]{0,47})(?:\/(.*))?$/u.exec(raw);
  if (branchMatch) {
    branch = branchMatch[1] ?? null;
    rest = branchMatch[2] ?? '';
  }
  const qIndex = rest.indexOf('?');
  const rawPath = qIndex >= 0 ? rest.slice(0, qIndex) : rest;
  const rawQuery = qIndex >= 0 ? rest.slice(qIndex + 1) : '';
  const path = normalizeRoutePath(rawPath, defaultPath);
  const query: Record<string, string> = {};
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
 */
export function formatRouteHash(
  path: unknown,
  { branch = null, query = null, defaultPath = '/overview' }: FormatRouteHashOptions = {},
): string {
  const cleanPath = normalizeRoutePath(path, defaultPath);
  const qs = query && typeof query === 'object'
    ? new URLSearchParams(
      Object.fromEntries(
        Object.entries(query)
          .filter((entry): entry is [string, unknown] => entry[1] !== undefined && entry[1] !== null && entry[1] !== '')
          .map(([k, v]) => [k, String(v)]),
      ),
    ).toString()
    : '';
  const suffix = `${cleanPath}${qs ? `?${qs}` : ''}`;
  if (branch && BRANCH_NAME.test(branch)) {
    return `#~${branch}${suffix}`;
  }
  return `#${suffix}`;
}

/**
 * Build a URL targeting a published UI branch (public `P~<branch>/` or confidential `#~<branch>/<path>`).
 */
export function branchRouteUrl(
  branchId: unknown,
  path: unknown = '/overview',
  {
    runtime = typeof window !== 'undefined' ? (window.tendril as RouterRuntime | undefined) ?? null : null,
    confidential = false,
    query = null,
  }: BranchRouteUrlOptions = {},
): string {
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
 */
export function createPageRouter({
  defaultPath = '/overview',
  runtime = typeof window !== 'undefined' ? (window.tendril as RouterRuntime | undefined) ?? null : null,
  onRoute,
}: CreatePageRouterOptions = {}) {
  const listeners = new Set<(route: Route) => unknown>();
  if (typeof onRoute === 'function') listeners.add(onRoute);

  const activePrivateBranch = (): string | null => {
    const parsed = parseRouteHash(typeof location !== 'undefined' ? location.hash : '', { defaultPath });
    if (parsed.branch) return parsed.branch;
    const priv = runtime?.privateApp?.branch;
    return priv && priv !== 'main' && BRANCH_NAME.test(priv) ? priv : null;
  };

  let current = parseRouteHash(typeof location !== 'undefined' ? location.hash : '', { defaultPath });

  const emit = (): void => {
    const next = parseRouteHash(typeof location !== 'undefined' ? location.hash : '', { defaultPath });
    if (next.reserved === 'invite') return;
    current = next;
    for (const fn of listeners) fn(current);
  };

  const onHashChange = (): void => emit();
  if (typeof window !== 'undefined') window.addEventListener('hashchange', onHashChange);

  const href = (path: unknown, { branch, query }: RouterHrefOptions = {}): string => {
    const effectiveBranch = branch === undefined ? activePrivateBranch() : branch;
    return formatRouteHash(path, { branch: effectiveBranch, query, defaultPath });
  };

  const navigate = (path: unknown, { branch, query, replace = false }: RouterNavigateOptions = {}): string => {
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
  const resolveLink = (rawHref: unknown): ResolvedLink | null => {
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
      return { kind: 'branch', confidential: true, branch: confMatch[1] ?? '', href: value };
    }
    const pubBranchMatch = /^~([a-z0-9][a-z0-9_-]{0,47})(?:\/(?:#(\/.*))?)?$/u.exec(value);
    if (pubBranchMatch) {
      const branch = pubBranchMatch[1] ?? '';
      const targetHref = branchRouteUrl(branch, pubBranchMatch[2] || defaultPath, { runtime });
      return { kind: 'branch', confidential: false, branch, href: targetHref };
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
    get current(): Route { return current; },
    href,
    navigate,
    resolveLink,
    branchUrl: (branchId: unknown, path: unknown = defaultPath, opts: BranchRouteUrlOptions = {}): string =>
      branchRouteUrl(branchId, path, { runtime, ...opts }),
    subscribe(fn: (route: Route) => unknown): () => boolean {
      listeners.add(fn);
      fn(current);
      return () => listeners.delete(fn);
    },
    close(): void {
      if (typeof window !== 'undefined') window.removeEventListener('hashchange', onHashChange);
      listeners.clear();
    },
  });
}
