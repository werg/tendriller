import { simulations } from './simulation-catalog.mjs';
import { puzzles } from './puzzle-catalog.mjs';
import { EXTERNAL_DESKTOP_ASSETS } from './desktop-assets.mjs';

/**
 * Apps whose external bundle is at or below this threshold (512 KiB) load directly when their
 * window becomes visible without requiring a manual "Open App" click; only genuinely multi-MB
 * engines (Freedoom, NetHack, Excalidraw, Chess) keep the opt-in download gate.
 */
export const AUTO_OPEN_MAX_BYTES = 512 * 1024;

function assetBytesFor(/** @type {string} */ id, /** @type {string | null} */ explicitFile = null) {
  const names = explicitFile
    ? [explicitFile]
    : [`${id}.json`, ...Object.keys(EXTERNAL_DESKTOP_ASSETS).filter(name => name.startsWith(`${id}-`) && /^\d+\.json$/u.test(name.slice(id.length + 1)))];
  let total = 0;
  for (const name of names) {
    const meta = /** @type {Readonly<Record<string, { size?: number }>>} */ (EXTERNAL_DESKTOP_ASSETS)[name];
    if (Number.isFinite(meta?.size)) total += /** @type {number} */ (meta.size);
  }
  return total || null;
}

/** @param {string} id @param {{ explicitFile?: string | null, fallback?: string }} [options] */
function bundleCostFor(id, { explicitFile = null, fallback = 'heavy-external' } = {}) {
  const bytes = assetBytesFor(id, explicitFile);
  if (bytes === null) return { bundleCost: fallback, assetBytes: null };
  return { bundleCost: bytes <= AUTO_OPEN_MAX_BYTES ? 'light' : 'heavy-external', assetBytes: bytes };
}

// The Puzzles app is a picker. Each game stays its own app with its own
// lazily loaded asset, checkpoints and history. Its Fifteen is the bundled
// demo build, addressed as `fifteen` by the replay link.
export const puzzleGames = puzzles.map(({ id, title, description, file }) => {
  const cost = bundleCostFor(id, { explicitFile: file, fallback: 'light' });
  return id === 'puzzle-fifteen'
    ? { id: 'fifteen', title, description, runtime: 'puzzle', ...cost, preview: true, prestart: true }
    : { id, title, description, runtime: 'puzzle', ...cost };
});

/**
 * One bundled app. A simulation also carries its engine, seats, lobby and input model
 * (simulation-catalog.mjs); a document app only an id, a title and what its bundle costs.
 * @typedef {{ id: string, title: string, intro?: string, runtime?: string, engine?: string, source?: string, parts?: number, licenses?: string, inputModel?: string, seats?: number, kernel?: boolean, bundleCost?: string, assetBytes?: number | null, profile?: string, [key: string]: any }} CatalogApp
 */

/**
 * What a fixed simulation's build is the sha256 of: its catalog entry and the digests of its two
 * packs. The browser (app-assets.mjs) and the window manager (domain.mjs) both use it.
 */
export const simulationBuildText = (/** @type {CatalogApp} */ spec, /** @type {unknown} */ digest, /** @type {unknown} */ engineDigest) =>
  JSON.stringify([spec, digest, engineDigest]);

// Bundled document apps. A drawer launcher with `data-app="<id>"` appears
// once its id has an entry here.
/** @type {CatalogApp[]} */
export const catalog = [
  ...simulations.map(sim => (sim.bundleCost === 'inline' ? sim : { ...sim, ...bundleCostFor(sim.id, { fallback: sim.bundleCost ?? 'heavy-external' }) })),
  { id: 'excalidraw', title: 'Excalidraw', ...bundleCostFor('excalidraw') },
  { id: 'nethack', title: 'NetHack', ...bundleCostFor('nethack') },
  // White and Black are seats: only a side's holder moves it (turn-seats.mjs)
  { id: 'chess', title: 'Chess', seats: 2, ...bundleCostFor('chess') },
  // Runs cells in the window's kernel process (notebook-host.mjs)
  { id: 'notebook', title: 'Notebook', kernel: true, bundleCost: 'inline', assetBytes: null },
  ...puzzleGames,
];
