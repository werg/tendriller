/**
 * The places a page works with besides its own log. `tendril.json` names them (docs/NAMLU.md); each is a session like the
 * page's own, so `createLiveView`, `syncState` and `onStatus` work the same for all.
 */
import type { PageConfiguration } from './boot-fetch.ts';
import { openSpaces } from './namlu.ts';
import type { NamluSource, NamluSpace } from './namlu-types.d.mts';

/**
 * Opens what `sources` in `tendril.json` names. Answers at once; each source opens by itself, and one that is slow, refused
 * or not connected yet holds up no other.
 * @returns by the page's names
 */
export function openSources(
  { namlu, sources }: PageConfiguration & { namlu?: string; sources?: Readonly<Record<string, NamluSource>> },
  { platform }: { platform?: Record<string, unknown> } = {},
): Record<string, NamluSpace> {
  if (!namlu || !sources) return {};
  return openSpaces({ url: namlu, sources, ...(platform ? { platform } : {}) }).spaces;
}
