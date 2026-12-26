// Deep links: a link that opens one thing on a page — a moment in its history, a window, a file,
// a notebook cell, a fork — for anyone the page lets in, after a reload too. Any Tendriller page
// can use it. A deep link is the query of the page's route (`@tendriller/kit/helpers/router`), so
// it rides beside any path and keeps a confidential branch prefix:
//
//   #/?t=<moment>&w=<window>&f=<path>&c=<cell>&k=<fork>      on the page's default route
//   #~team/notes?f=/notes/today.md                           on a branch and a route of its own
//
//   t   a moment: a fact id of the page log (64 hex), as the page's history lists it
//   w   a window, panel or document id (letters, digits, `_ . : -`)
//   f   an absolute path (no `.` or `..` parts, at most 1024 characters)
//   c   a cell: its index from 0 or its id
//   k   a fork the page keeps (a branch id); the other parts are read in that fork
//
// A page keeps a deep link in its address while it shows the target (so a reload shows it again)
// and replaces it as the view changes (`replaceDeepLink`). It resolves each part on its own
// (`resolveDeepLink`) and says plainly which part is gone or out of reach (`deepLinkNotice`),
// showing what it can of the rest. Pure: no DOM except `replaceDeepLink` and `copyDeepLink`.

import { formatRouteHash, parseRouteHash } from './router.ts';

/** The query keys of a deep link, by part. */
export const DEEP_LINK_KEYS = Object.freeze({ at: 't', window: 'w', file: 'f', cell: 'c', fork: 'k' });

export type DeepLinkPart = 'at' | 'window' | 'file' | 'cell' | 'fork';

const PARTS: readonly DeepLinkPart[] = Object.freeze(Object.keys(DEEP_LINK_KEYS) as DeepLinkPart[]);

/** The thing a link opens, by part (the header lists what each holds). */
export interface DeepLink {
  at?: string | null;
  window?: string | null;
  file?: string | null;
  cell?: number | string | null;
  fork?: string | null;
}

export type DeepLinkStatus = 'ok' | 'gone' | 'no-access' | 'not-yet' | 'invalid' | 'unsupported';

/** What became of one part; a resolver adds its own detail. */
export interface DeepLinkResult {
  status: DeepLinkStatus;
  message?: string;
  [detail: string]: unknown;
}

export interface DeepLinkResolution {
  parts: Partial<Record<DeepLinkPart, DeepLinkResult>>;
  ok: boolean;
}

export interface DeepLinkResolvers {
  at?: (value: string, link: DeepLink) => unknown;
  window?: (value: string, link: DeepLink) => unknown;
  file?: (value: string, link: DeepLink) => unknown;
  cell?: (value: number | string, link: DeepLink) => unknown;
  fork?: (value: string, link: DeepLink) => unknown;
}

const RESOLVE_ORDER = ['fork', 'at', 'window', 'file', 'cell'] as const;
const FACT = /^[0-9a-f]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u;
const CELL = /^(?:0|[1-9][0-9]{0,4}|[A-Za-z][A-Za-z0-9_-]{0,63})$/u;

/** `path` as a clean absolute path, or null when it is not one (relative, `.`/`..` parts, too long). */
export function deepLinkPath(path: unknown): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 1024 || /[\0\n\r]/u.test(path)) return null;
  const parts = path.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..')) return null;
  return '/' + parts.join('/');
}

const valid = {
  at: (v: string): string | null => (FACT.test(v) ? v : null),
  window: (v: string): string | null => (ID.test(v) ? v : null),
  file: deepLinkPath,
  cell: (v: string): number | string | null => (CELL.test(v) ? (/^[0-9]+$/u.test(v) ? Number(v) : v) : null),
  fork: (v: string): string | null => (ID.test(v) ? v : null),
};

/**
 * The deep link a parsed route carries (`parseRouteHash(hash)`): `{ at, window, file, cell, fork }`
 * with only the parts it names, plus `invalid`, the parts it named wrongly. Null when it names none.
 */
export function parseDeepLink(
  route: { reserved?: string | boolean | null; query?: Record<string, unknown> | null } | null | undefined,
): Readonly<DeepLink & { invalid: readonly DeepLinkPart[] }> | null {
  const query = route && !route.reserved && route.query && typeof route.query === 'object' ? route.query : {};
  const link: DeepLink = {};
  const invalid: DeepLinkPart[] = [];
  let found = false;
  for (const part of PARTS) {
    const raw = query[DEEP_LINK_KEYS[part]];
    if (raw === undefined || raw === '') continue;
    const text = String(raw);
    if (part === 'cell') {
      const value = valid.cell(text);
      if (value === null) invalid.push(part);
      else { link.cell = value; found = true; }
    } else {
      const value = valid[part](text);
      if (value === null) invalid.push(part);
      else { link[part] = value; found = true; }
    }
  }
  if (!found && !invalid.length) return null;
  return Object.freeze({ ...link, invalid: Object.freeze(invalid) });
}

/** A deep link as query entries, its parts checked; throws on a part it cannot carry. */
export function deepLinkQuery(link: DeepLink | null | undefined): Record<string, string> {
  const query: Record<string, string> = {};
  for (const part of PARTS) {
    const value = link?.[part];
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (valid[part](text) === null) throw new TypeError(`A deep link cannot carry this ${part}`);
    query[DEEP_LINK_KEYS[part]] = part === 'file' ? (deepLinkPath(text) as string) : text;
  }
  return query;
}

/**
 * The hash of a deep link on `path` (default `/`) and `branch`: `#/?t=…&w=…`.
 */
export function formatDeepLink(
  link: DeepLink | null | undefined,
  { path = '/', branch = null, defaultPath = '/' }: { path?: string; branch?: string | null; defaultPath?: string } = {},
): string {
  return formatRouteHash(path, { branch, query: deepLinkQuery(link), defaultPath });
}

/**
 * The full URL of a deep link on the page at `href` (default: this page), keeping its path,
 * search and confidential branch, and dropping one-time parameters such as `?demo=`.
 */
export function deepLinkUrl(
  link: DeepLink | null | undefined,
  {
    href = globalThis.location?.href,
    path = '/',
    defaultPath = '/',
    drop = ['demo'],
  }: { href?: string; path?: string; defaultPath?: string; drop?: readonly string[] } = {},
): string {
  const url = new URL(href as string); // without a `location`, pass `href`
  for (const name of drop) url.searchParams.delete(name);
  const { branch } = parseRouteHash(url.hash, { defaultPath });
  url.hash = formatDeepLink(link, { path, branch, defaultPath });
  return url.href;
}

/**
 * Keep the address in step with what the page shows: `link` (or null to drop the deep link) on
 * the current route and branch, with `history.replaceState`, so it adds no Back step and a reload
 * shows the same thing. Other query entries on the route are kept.
 * @returns The address now, or null when it was left alone.
 */
export function replaceDeepLink(
  link: DeepLink | null | undefined,
  {
    location: loc = globalThis.location,
    history: hist = globalThis.history,
    defaultPath = '/',
  }: {
    location?: Pick<Location, 'hash' | 'pathname' | 'search'> | null;
    history?: Pick<History, 'state' | 'replaceState'> | null;
    defaultPath?: string;
  } = {},
): string | null {
  if (!loc || !hist) return null;
  const route = parseRouteHash(loc.hash, { defaultPath });
  if (route.reserved) return null;
  const taken: readonly string[] = Object.values(DEEP_LINK_KEYS);
  const query = Object.fromEntries(Object.entries(route.query).filter(([key]) => !taken.includes(key)));
  Object.assign(query, link ? deepLinkQuery(link) : {});
  const hash = formatRouteHash(route.path, { branch: route.branch, query, defaultPath });
  const next = hash === '#/' ? loc.pathname + loc.search : loc.pathname + loc.search + hash;
  if (next !== loc.pathname + loc.search + loc.hash) hist.replaceState(hist.state, '', next);
  return next;
}

/**
 * Copy `url` to the clipboard; resolves true, or false when the browser refused (show it to copy by hand).
 */
export async function copyDeepLink(
  url: string,
  { clipboard = globalThis.navigator?.clipboard }: { clipboard?: Pick<Clipboard, 'writeText'> | null } = {},
): Promise<boolean> {
  try {
    // No clipboard: the throw answers false
    await (clipboard as Pick<Clipboard, 'writeText'>).writeText(url);
    return true;
  } catch {
    return false;
  }
}

/** What a resolver may answer for one part. */
export const DEEP_LINK_STATUS: readonly DeepLinkStatus[] = Object.freeze(['ok', 'gone', 'no-access', 'not-yet', 'invalid', 'unsupported']);

/**
 * Resolve each part of `link` with `resolvers[part](value, link)` in order (fork, then moment,
 * window, file, cell), each answering `{ status, ...detail }` or throwing (taken as `not-yet` with
 * the error's message). A part with no resolver is `unsupported`. Resolves to `{ parts: { [part]:
 * result }, ok }`: `ok` when every part it named resolved. A part after a failed one still
 * resolves, so the page shows what it can.
 */
export async function resolveDeepLink(
  link: (DeepLink & { invalid?: readonly DeepLinkPart[] }) | null | undefined,
  resolvers: DeepLinkResolvers = {},
): Promise<DeepLinkResolution> {
  const parts: Partial<Record<DeepLinkPart, DeepLinkResult>> = {};
  for (const part of link?.invalid ?? []) parts[part] = { status: 'invalid' };
  for (const part of RESOLVE_ORDER) {
    if (link?.[part] === undefined) continue;
    // The resolver of `part` takes that part's value
    const resolve = resolvers[part] as ((value: unknown, link: DeepLink) => unknown) | undefined;
    if (typeof resolve !== 'function') { parts[part] = { status: 'unsupported' }; continue; }
    try {
      const result = (await resolve(link[part], link)) as DeepLinkResult | null | undefined;
      parts[part] = result && DEEP_LINK_STATUS.includes(result.status) ? result : { status: 'ok', value: result };
    } catch (error) {
      parts[part] = { status: 'not-yet', message: (error as { message?: string } | null | undefined)?.message ?? String(error) };
    }
  }
  return { parts, ok: Object.values(parts).every(r => r.status === 'ok') };
}

const NOUN: Record<DeepLinkPart, string> = { at: 'moment', window: 'window', file: 'file', cell: 'cell', fork: 'fork' };
const WHY: Partial<Record<DeepLinkStatus, (noun: string) => string>> = {
  gone: noun => `This ${noun} is no longer here.`,
  'no-access': noun => `You don't have access to this ${noun}. Ask someone on this page to share it with you.`,
  'not-yet': noun => `This ${noun} hasn't reached this device yet. It opens when it does.`,
  invalid: noun => `The link names a ${noun} this page can't read.`,
  unsupported: noun => `This page doesn't open ${noun} links.`,
};

/**
 * One plain sentence per part that did not resolve, in the part's own words when its resolver
 * gave a `message`, else a default (`gone`, `no-access`, `not-yet`, `invalid`, `unsupported`).
 * Empty when everything resolved.
 */
export function deepLinkNotice(resolution: { parts?: DeepLinkResolution['parts'] } | null | undefined): string[] {
  const lines: string[] = [];
  for (const part of RESOLVE_ORDER) {
    const result = resolution?.parts?.[part];
    if (!result || result.status === 'ok') continue;
    lines.push(typeof result.message === 'string' && result.message ? result.message : WHY[result.status]?.(NOUN[part]) ?? `This ${NOUN[part]} could not open.`);
  }
  return lines;
}
