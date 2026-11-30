// A page's build declaration. Every standard page builds with Tendriller's one pinned page build
// (`tendriller-page-build/v1`, run by `tendril page build` and `tendril source publish`): the page
// and Worker bundles, boot hints, configuration.json and index.html, byte-identical on every
// machine and re-derivable from the published source. A template (or page) declares only what
// differs: its label, extra public configuration, standalone modules and copied files.

const OPTIONS = new Set(['label', 'configuration', 'modules', 'copy']);
const RELATIVE = /^(?![./])(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]+$/u;

/**
 * Declare a template's or page's standard build; export it as `pageBuild` from build.mjs:
 *
 *   export const pageBuild = defineStandardBuild({ label: 'Call page', modules: ['facets', 'slots'], copy: ['facets.json'] });
 *
 * - `label`: names the page in build errors.
 * - `configuration(context)`: extra public configuration.json fields.
 * - `modules`: folders whose `*.mjs` / `*.js` files are each bundled alone (never split) to
 *   `<folder>/<name>.mjs`, so editing one changes only its own hash and hot-swaps live.
 * - `copy`: files copied to the output as they are (missing ones are skipped).
 */
export function defineStandardBuild({ label = 'Page', configuration, modules = [], copy = [], ...rest } = {}) {
  const unknown = Object.keys(rest).filter(key => !OPTIONS.has(key));
  if (unknown.length) throw TypeError(`defineStandardBuild has no option ${unknown.join(', ')}`);
  if (configuration !== undefined && typeof configuration !== 'function') throw TypeError('configuration must be a function of the page context');
  for (const path of [...modules, ...copy]) if (typeof path !== 'string' || !RELATIVE.test(path)) throw TypeError(`Invalid build path ${path}`);
  return Object.freeze({ format: 'tendriller-standard-build/v1', label, ...(configuration ? { configuration } : {}), modules: Object.freeze([...modules]), copy: Object.freeze([...copy]) });
}
