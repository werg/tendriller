// Every link the Desktop makes or advertises, and what each one opens on a cold load. The hash
// follows the kit router's grammar (`@tendriller/kit/helpers/router`, read with
// `parseRouteHash(hash, { defaultPath: '/' })`), so a confidential branch prefix `#~<branch>/`
// and `#invite=…` pass through untouched:
//
//   #/window/<id>          the shared window <id>, focused (a window's or a game's Invite link)
//   #/app/<id>             app <id>, opened as if launched from the desktop
//   #/scene/<id>           a scene from the Welcome window (desktop-scenes.mjs)
//   #/fifteen=9.13.11      replay those Fifteen moves from the bundled starting board
//   #/overview             a Welcome section (WELCOME_ANCHORS), as `#overview` too
//   ?demo=replay           replay the default Fifteen moves (or the hash's moves)
//   ?demo=history          the `rewind` scene: Fifteen with three moves already recorded
//   ?demo=1                the primary scene, as the template's demoMode parameter
//
// Pure: no DOM, so the parsing and planning are tested in Node.

export const WELCOME_ANCHORS = Object.freeze(['overview', 'featured-apps', 'chronolog-crdt', 'process-reducer', 'shared-input', 'building-tools', 'build-your-own']);
/** The moves `?demo=replay` plays when the link names none. */
export const FIFTEEN_REPLAY = Object.freeze([9, 13, 11]);

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u;
const TILES = /^fifteen=((?:[1-9]|1[0-5])(?:\.(?:[1-9]|1[0-5])){0,46})$/u;

/** The tile numbers of a `fifteen=<tiles>` route segment (1 to 47 slides), or null. */
export function fifteenMoves(/** @type {unknown} */ segment) {
  const match = TILES.exec(String(segment ?? ''));
  return match ? match[1].split('.').map(Number) : null;
}

/**
 * What a URL asks the Desktop to open.
 * @typedef {{ kind: 'window' | 'app' | 'scene', id: string }
 *   | { kind: 'replay', app: string, moves: readonly number[] }
 *   | { kind: 'welcome', anchor: string }
 *   | { kind: 'demo' }} DesktopLink
 */

/**
 * The link a URL carries: `route` is the parsed hash (`parseRouteHash(hash, { defaultPath: '/' })`)
 * and `search` the query string. The hash wins over `?demo=`, except that `?demo=replay` takes
 * its moves from the hash. Returns null when the URL is a plain visit.
 * @param {{ route?: { reserved?: unknown, segments?: readonly string[] } | null, search?: string }} [url]
 * @returns {Readonly<DesktopLink> | null}
 */
export function desktopLink({ route = null, search = '' } = {}) {
  const segments = route && !route.reserved && Array.isArray(route.segments) ? route.segments : [];
  const demo = new URLSearchParams(search).get('demo');
  if (segments.length === 2 && ['window', 'app', 'scene'].includes(segments[0]) && ID.test(segments[1])) {
    return Object.freeze({ kind: /** @type {'window' | 'app' | 'scene'} */ (segments[0]), id: segments[1] });
  }
  if (segments.length === 1) {
    const moves = fifteenMoves(segments[0]);
    if (moves) return Object.freeze({ kind: 'replay', app: 'fifteen', moves: Object.freeze(moves) });
    if (WELCOME_ANCHORS.includes(segments[0])) return Object.freeze({ kind: 'welcome', anchor: segments[0] });
  }
  if (demo === 'replay') return Object.freeze({ kind: 'replay', app: 'fifteen', moves: FIFTEEN_REPLAY });
  if (demo === 'history') return Object.freeze({ kind: 'scene', id: 'rewind' });
  if (demo === '1') return Object.freeze({ kind: 'demo' });
  return null;
}

/** The route path of a link, for `formatRouteHash(path, { branch, defaultPath: '/' })`. */
export function desktopLinkPath(/** @type {DesktopLink | { kind: 'replay', moves: readonly number[] }} */ link) {
  switch (link?.kind) {
    case 'window': case 'app': case 'scene':
      if (!ID.test(link.id ?? '')) throw new TypeError(`A ${link.kind} link needs a plain id`);
      return `/${link.kind}/${link.id}`;
    case 'replay': {
      const path = `fifteen=${[...link.moves].join('.')}`;
      if (!fifteenMoves(path)) throw new TypeError('A replay link takes 1 to 47 Fifteen tiles');
      return `/${path}`;
    }
    case 'welcome':
      if (!WELCOME_ANCHORS.includes(link.anchor)) throw new TypeError('Unknown Welcome section');
      return `/${link.anchor}`;
    default:
      throw new TypeError('This link has no address');
  }
}

/**
 * What arrival does with a link before the workspace opens: `welcome` is the Welcome section to
 * show (`'overview'` for a first visit without a link) or null, and `when` says when to act on
 * it: `now` (runs in this browser alone, like a replay), `workspace` (needs the shared workspace:
 * windows, scenes and apps open in the visitor's default scope) or null.
 */
export function arrivalPlan(/** @type {DesktopLink | { kind: string } | null} */ link, { seen = false } = {}) {
  if (!link) return { welcome: seen ? null : 'overview', when: null };
  if (link.kind === 'welcome') return { welcome: /** @type {{ anchor: string }} */ (link).anchor, when: null };
  return { welcome: null, when: link.kind === 'replay' ? 'now' : 'workspace' };
}
