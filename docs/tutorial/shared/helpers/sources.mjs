/**
 * The places a page works with besides its own log. `tendril.json` names them (docs/NAMLU.md); each is a session like the
 * page's own, so `createLiveView`, `syncState` and `onStatus` work the same for all.
 */
import { openSpaces } from './namlu.mjs';

/**
 * Opens what `sources` in `tendril.json` names. Answers at once; each source opens by itself, and one that is slow, refused
 * or not connected yet holds up no other.
 * @param {import('./boot-fetch.mjs').PageConfiguration & { namlu?: string, sources?: import('@tendriller/core/source').PageSources }} configuration
 * @param {{ platform?: Record<string, unknown> }} [options] `platform` replaces browser facilities in tests.
 * @returns {Record<string, import('./namlu-types.d.mts').NamluSpace>} by the page's names
 */
export function openSources({ namlu, sources }, { platform } = {}) {
  if (!namlu || !sources) return {};
  return openSpaces({ url: namlu, sources, ...(platform ? { platform } : {}) }).spaces;
}
