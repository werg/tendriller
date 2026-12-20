// A page's build declaration. Every standard page builds with Tendriller's one pinned page build
// (`tendriller-page-build/v5`, run by `tendril page build` and `tendril source publish`): the page
// and Worker bundles, boot hints, configuration.json and index.html, byte-identical on every
// machine and re-derivable from the published source. A template (or page) declares only what
// differs: its label, extra public configuration, standalone modules and copied files.

const OPTIONS = new Set(['label', 'configuration', 'modules', 'copy', 'publication', 'encryptedAssets', 'publicAssets', 'compactWorker']);
const RELATIVE = /^(?![./])(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]+$/u;

function normalizePublicationConfig(publication, encryptedAssets, publicAssets) {
  const raw = typeof publication === 'string'
    ? { mode: publication }
    : (publication && typeof publication === 'object' && !Array.isArray(publication) ? publication : {});
  const mode = raw.mode ?? 'auto';
  if (!['auto', 'encrypted', 'public'].includes(mode)) {
    throw TypeError(`Invalid publication mode ${mode}; expected 'auto', 'encrypted', or 'public'`);
  }
  const pubAssets = [...new Set([...(Array.isArray(raw.publicAssets) ? raw.publicAssets : []), ...publicAssets])];
  const encAssets = [...new Set([...(Array.isArray(raw.encryptedAssets) ? raw.encryptedAssets : []), ...encryptedAssets])];
  for (const path of [...pubAssets, ...encAssets]) {
    if (typeof path !== 'string' || !RELATIVE.test(path)) throw TypeError(`Invalid build path ${path}`);
  }
  const encryptedBlobs = {};
  if (raw.encryptedBlobs && typeof raw.encryptedBlobs === 'object' && !Array.isArray(raw.encryptedBlobs)) {
    for (const [key, path] of Object.entries(raw.encryptedBlobs)) {
      if (typeof path !== 'string' || !RELATIVE.test(path)) throw TypeError(`Invalid encryptedBlobs path ${path}`);
      encryptedBlobs[key] = path;
    }
  }
  const sharedDependencies = Array.isArray(raw.sharedDependencies)
    ? [...new Set(raw.sharedDependencies.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim()))]
    : [];
  const branchGroups = {};
  if (raw.branchGroups && typeof raw.branchGroups === 'object' && !Array.isArray(raw.branchGroups)) {
    for (const [b, g] of Object.entries(raw.branchGroups)) {
      if (typeof g === 'string' && g.trim()) branchGroups[b] = g.trim();
    }
  }
  return Object.freeze({
    mode,
    ...(raw.genericWorker === true ? { genericWorker: true } : {}),
    publicBranding: raw.publicBranding ?? false,
    publicDependencies: raw.publicDependencies ?? true,
    sharedDependencies: Object.freeze(sharedDependencies),
    publicAssets: Object.freeze(pubAssets),
    encryptedAssets: Object.freeze(encAssets),
    encryptedBlobs: Object.freeze(encryptedBlobs),
    ...(typeof raw.group === 'string' && raw.group.trim() ? { group: raw.group.trim() } : {}),
    ...(Object.keys(branchGroups).length ? { branchGroups: Object.freeze(branchGroups) } : {}),
  });
}

/**
 * Declare a template's or page's standard build; export it as `pageBuild` from build.mjs:
 *
 *   export const pageBuild = defineStandardBuild({
 *     label: 'Private notes',
 *     modules: ['facets', 'slots'],
 *     copy: ['facets.json'],
 *     publication: { mode: 'encrypted', publicBranding: false, publicDependencies: true },
 *     encryptedAssets: ['briefing.md'],
 *   });
 *
 * - `sharedRuntime`: share browser and worker chunks, defer heavy builtins until first use.
 * - `compactPage`: bundle dynamic page imports in the entry module to minimize requests.
 * - `label`: names the page in build errors.
 * - `configuration(context)`: extra public configuration.json fields.
 * - `modules`: folders whose `*.mjs` / `*.js` files are each bundled alone (never split) to
 *   `<folder>/<name>.mjs`, so editing one changes only its own hash and hot-swaps live.
 * - `copy`: files copied to the output (encrypted on two-layer private builds unless listed in `publicAssets`).
 * - Set publication.genericWorker to true when the generic shell can replace worker.mjs.
 *   This enables automatic encrypted workspace publication on an initialized private log.
 * - `publication`: `'encrypted' | 'public' | { mode?, genericWorker?, publicBranding?, publicDependencies?, publicAssets?, encryptedAssets?, encryptedBlobs? }`.
 * - `encryptedAssets` / `publicAssets`: explicit asset partition lists.
 */
export function defineStandardBuild({ label = 'Page', compactPage = false, compactWorker = false, sharedRuntime = false, configuration, modules = [], copy = [], publication, encryptedAssets = [], publicAssets = [], ...rest } = {}) {
  if (typeof compactPage !== 'boolean') throw TypeError('compactPage must be a boolean');
  if (typeof compactWorker !== 'boolean') throw TypeError('compactWorker must be a boolean');
  if (typeof sharedRuntime !== 'boolean') throw TypeError('sharedRuntime must be a boolean');
  if (sharedRuntime && compactPage) throw TypeError('sharedRuntime requires splitting. Remove compactPage.');
  if (sharedRuntime && compactWorker) throw TypeError('sharedRuntime requires splitting. Remove compactWorker.');
  const unknown = Object.keys(rest).filter(key => !OPTIONS.has(key));
  if (unknown.length) throw TypeError(`defineStandardBuild has no option ${unknown.join(', ')}`);
  if (configuration !== undefined && typeof configuration !== 'function') throw TypeError('configuration must be a function of the page context');
  for (const path of [...modules, ...copy]) if (typeof path !== 'string' || !RELATIVE.test(path)) throw TypeError(`Invalid build path ${path}`);
  const pubConfig = normalizePublicationConfig(publication, encryptedAssets, publicAssets);
  return Object.freeze({
    format: 'tendriller-standard-build/v1',
    label,
    ...(sharedRuntime ? { sharedRuntime } : {}),
    ...(compactPage ? { compactPage } : {}),
    ...(compactWorker ? { compactWorker } : {}),
    ...(configuration ? { configuration } : {}),
    modules: Object.freeze([...modules]),
    copy: Object.freeze([...copy]),
    publication: pubConfig,
  });
}
