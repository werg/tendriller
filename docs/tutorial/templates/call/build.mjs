import { defineStandardBuild } from '@tendriller/kit/page-build';

/**
 * The call room: the standard pinned page build plus hot-swappable facets and slots, each bundled
 * alone so editing one changes only its own SHA-256 and swaps live, and the facets.json catalog.
 */
export const pageBuild = defineStandardBuild({ label: 'Call page', modules: ['facets', 'slots'], copy: ['facets.json'] });
