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

import { formatRouteHash, parseRouteHash } from './router.mjs';

/** The query keys of a deep link, by part. */
export const DEEP_LINK_KEYS = Object.freeze({ at: 't', window: 'w', file: 'f', cell: 'c', fork: 'k' });
const PARTS = Object.freeze(/** @type {DeepLinkPart[]} */ (Object.keys(DEEP_LINK_KEYS)));

/** @typedef {'at' | 'window' | 'file' | 'cell' | 'fork'} DeepLinkPart */
/** The thing a link opens, by part (the header lists what each holds). @typedef {{ at?: string | null, window?: string | null, file?: string | null, cell?: number | string | null, fork?: string | null }} DeepLink */
/** @typedef {'ok' | 'gone' | 'no-access' | 'not-yet' | 'invalid' | 'unsupported'} DeepLinkStatus */
/** What became of one part; a resolver adds its own detail. @typedef {{ status: DeepLinkStatus, message?: string, [detail: string]: unknown }} DeepLinkResult */
/** @typedef {{ parts: Partial<Record<DeepLinkPart, DeepLinkResult>>, ok: boolean }} DeepLinkResolution */
/**
 * @typedef {object} DeepLinkResolvers
 * @property {(value: string, link: DeepLink) => unknown} [at]
 * @property {(value: string, link: DeepLink) => unknown} [window]
 * @property {(value: string, link: DeepLink) => unknown} [file]
 * @property {(value: number | string, link: DeepLink) => unknown} [cell]
 * @property {(value: string, link: DeepLink) => unknown} [fork]
 */

const RESOLVE_ORDER = /** @type {const} */ (['fork', 'at', 'window', 'file', 'cell']);
const FACT = /^[0-9a-f]{64}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u;
const CELL = /^(?:0|[1-9][0-9]{0,4}|[A-Za-z][A-Za-z0-9_-]{0,63})$/u;

/** `path` as a clean absolute path, or null when it is not one (relative, `.`/`..` parts, too long). @param {unknown} path @returns {string | null} */
export function deepLinkPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 1024 || /[\0\n\r]/u.test(path)) return null;
  const parts = path.split('/').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..')) return null;
  return '/' + parts.join('/');
}

const valid = {
  at: (/** @type {string} */ v) => (FACT.test(v) ? v : null),
  window: (/** @type {string} */ v) => (ID.test(v) ? v : null),
  file: deepLinkPath,
  cell: (/** @type {string} */ v) => (CELL.test(v) ? (/^[0-9]+$/u.test(v) ? Number(v) : v) : null),
  fork: (/** @type {string} */ v) => (ID.test(v) ? v : null),
};

/**
 * The deep link a parsed route carries (`parseRouteHash(hash)`): `{ at, window, file, cell, fork }`
 * with only the parts it names, plus `invalid`, the parts it named wrongly. Null when it names none.
 * @param {{ reserved?: string | boolean | null, query?: Record<string, unknown> | null } | null | undefined} route
 * @returns {Readonly<DeepLink & { invalid: readonly DeepLinkPart[] }> | null}
 */
export function parseDeepLink(route) {
  const query = route && !route.reserved && route.query && typeof route.query === 'object' ? route.query : {};
  /** @type {Record<string, string | number>} */
  const link = {};
  /** @type {DeepLinkPart[]} */
  const invalid = [];
  for (const part of PARTS) {
    const raw = query[DEEP_LINK_KEYS[part]];
    if (raw === undefined || raw === '') continue;
    const value = valid[part](String(raw));
    if (value === null) invalid.push(part);
    else link[part] = value;
  }
  if (!Object.keys(link).length && !invalid.length) return null;
  return Object.freeze({ ...link, invalid: Object.freeze(invalid) });
}

/** A deep link as query entries, its parts checked; throws on a part it cannot carry. @param {DeepLink | null | undefined} link */
export function deepLinkQuery(link) {
  /** @type {Record<string, string>} */
  const query = {};
  for (const part of PARTS) {
    const value = link?.[part];
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (valid[part](text) === null) throw new TypeError(`A deep link cannot carry this ${part}`);
    query[DEEP_LINK_KEYS[part]] = part === 'file' ? /** @type {string} */ (deepLinkPath(text)) : text;
  }
  return query;
}

/**
 * The hash of a deep link on `path` (default `/`) and `branch`: `#/?t=…&w=…`.
 * @param {DeepLink | null | undefined} link
 * @param {{ path?: string, branch?: string | null, defaultPath?: string }} [options]
 */
export function formatDeepLink(link, { path = '/', branch = null, defaultPath = '/' } = {}) {
  return formatRouteHash(path, { branch, query: deepLinkQuery(link), defaultPath });
}

/**
 * The full URL of a deep link on the page at `href` (default: this page), keeping its path,
 * search and confidential branch, and dropping one-time parameters such as `?demo=`.
 * @param {DeepLink | null | undefined} link
 * @param {{ href?: string, path?: string, defaultPath?: string, drop?: readonly string[] }} [options]
 */
export function deepLinkUrl(link, { href = globalThis.location?.href, path = '/', defaultPath = '/', drop = ['demo'] } = {}) {
  const url = new URL(/** @type {string} */ (href)); // without a `location`, pass `href`
  for (const name of drop) url.searchParams.delete(name);
  const { branch } = parseRouteHash(url.hash, { defaultPath });
  url.hash = formatDeepLink(link, { path, branch, defaultPath });
  return url.href;
}

/**
 * Keep the address in step with what the page shows: `link` (or null to drop the deep link) on
 * the current route and branch, with `history.replaceState`, so it adds no Back step and a reload
 * shows the same thing. Other query entries on the route are kept.
 * @param {DeepLink | null | undefined} link
 * @param {{ location?: Pick<Location, 'hash' | 'pathname' | 'search'> | null, history?: Pick<History, 'state' | 'replaceState'> | null, defaultPath?: string }} [options]
 * @returns {string | null} The address now, or null when it was left alone.
 */
export function replaceDeepLink(link, { location: loc = globalThis.location, history: hist = globalThis.history, defaultPath = '/' } = {}) {
  if (!loc || !hist) return null;
  const route = parseRouteHash(loc.hash, { defaultPath });
  if (route.reserved) return null;
  const taken = /** @type {readonly string[]} */ (Object.values(DEEP_LINK_KEYS));
  const query = Object.fromEntries(Object.entries(route.query).filter(([key]) => !taken.includes(key)));
  Object.assign(query, link ? deepLinkQuery(link) : {});
  const hash = formatRouteHash(route.path, { branch: route.branch, query, defaultPath });
  const next = hash === '#/' ? loc.pathname + loc.search : loc.pathname + loc.search + hash;
  if (next !== loc.pathname + loc.search + loc.hash) hist.replaceState(hist.state, '', next);
  return next;
}

/**
 * Copy `url` to the clipboard; resolves true, or false when the browser refused (show it to copy by hand).
 * @param {string} url
 * @param {{ clipboard?: Pick<Clipboard, 'writeText'> | null }} [options]
 */
export async function copyDeepLink(url, { clipboard = globalThis.navigator?.clipboard } = {}) {
  try {
    // No clipboard: the throw answers false
    await /** @type {Pick<Clipboard, 'writeText'>} */ (clipboard).writeText(url);
    return true;
  } catch {
    return false;
  }
}

/** What a resolver may answer for one part. */
export const DEEP_LINK_STATUS = Object.freeze(['ok', 'gone', 'no-access', 'not-yet', 'invalid', 'unsupported']);

/**
 * Resolve each part of `link` with `resolvers[part](value, link)` in order (fork, then moment,
 * window, file, cell), each answering `{ status, ...detail }` or throwing (taken as `not-yet` with
 * the error's message). A part with no resolver is `unsupported`. Resolves to `{ parts: { [part]:
 * result }, ok }`: `ok` when every part it named resolved. A part after a failed one still
 * resolves, so the page shows what it can.
 * @param {(DeepLink & { invalid?: readonly DeepLinkPart[] }) | null | undefined} link
 * @param {DeepLinkResolvers} [resolvers]
 * @returns {Promise<DeepLinkResolution>}
 */
export async function resolveDeepLink(link, resolvers = {}) {
  /** @type {Partial<Record<DeepLinkPart, DeepLinkResult>>} */
  const parts = {};
  for (const part of link?.invalid ?? []) parts[part] = { status: 'invalid' };
  for (const part of RESOLVE_ORDER) {
    if (link?.[part] === undefined) continue;
    // The resolver of `part` takes that part's value
    const resolve = /** @type {((value: unknown, link: DeepLink) => unknown) | undefined} */ (resolvers[part]);
    if (typeof resolve !== 'function') { parts[part] = { status: 'unsupported' }; continue; }
    try {
      const result = /** @type {DeepLinkResult | null | undefined} */ (await resolve(link[part], link));
      parts[part] = result && DEEP_LINK_STATUS.includes(result.status) ? result : { status: 'ok', value: result };
    } catch (error) {
      parts[part] = { status: 'not-yet', message: /** @type {{ message?: string } | null | undefined} */ (error)?.message ?? String(error) };
    }
  }
  return { parts, ok: Object.values(parts).every(r => r.status === 'ok') };
}

const NOUN = { at: 'moment', window: 'window', file: 'file', cell: 'cell', fork: 'fork' };
/** @type {Partial<Record<DeepLinkStatus, (noun: string) => string>>} */
const WHY = {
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
 * @param {{ parts?: DeepLinkResolution['parts'] } | null | undefined} resolution
 * @returns {string[]}
 */
export function deepLinkNotice(resolution) {
  /** @type {string[]} */
  const lines = [];
  for (const part of RESOLVE_ORDER) {
    const result = resolution?.parts?.[part];
    if (!result || result.status === 'ok') continue;
    lines.push(typeof result.message === 'string' && result.message ? result.message : WHY[result.status]?.(NOUN[part]) ?? `This ${NOUN[part]} could not open.`);
  }
  return lines;
}
