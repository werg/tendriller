import { LIVE_GAMES } from './live-games.ts';
import { puzzles } from './puzzle-catalog.ts';
import { EXTERNAL_DESKTOP_ASSETS } from './desktop-assets.ts';

/**
 * Apps whose external bundle is at or below this threshold (512 KiB) load directly when their
 * window becomes visible without requiring a manual "Open App" click; only genuinely multi-MB
 * engines (NetHack, Excalidraw, Chess) keep the opt-in download gate.
 */
export const AUTO_OPEN_MAX_BYTES = 512 * 1024;

function assetBytesFor(id: string, explicitFile: string | null = null): number | null {
  const names = explicitFile
    ? [explicitFile]
    : [`${id}.json`, ...Object.keys(EXTERNAL_DESKTOP_ASSETS).filter(name => name.startsWith(`${id}-`) && /^\d+\.json$/u.test(name.slice(id.length + 1)))];
  let total = 0;
  for (const name of names) {
    const meta = (EXTERNAL_DESKTOP_ASSETS as Readonly<Record<string, { size?: number }>>)[name];
    if (typeof meta?.size === 'number' && Number.isFinite(meta.size)) total += meta.size;
  }
  return total || null;
}

function bundleCostFor(id: string, { explicitFile = null, fallback = 'heavy-external' }: { explicitFile?: string | null; fallback?: string } = {}) {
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
 * One bundled app: its id, its title and what its bundle costs. A game that runs live
 * (`runtime: 'live'`, live-games.ts) has no bundle here: it is a program of the computer.
 */
export interface CatalogApp {
  id: string;
  title: string;
  runtime?: string;
  parts?: number;
  inputModel?: string;
  seats?: number;
  kernel?: boolean;
  bundleCost?: string;
  assetBytes?: number | null;
  profile?: string | { readonly digest?: string } | null;
  [key: string]: unknown;
}

// Bundled document apps. A drawer launcher with `data-app="<id>"` appears
// once its id has an entry here.
export const catalog: CatalogApp[] = [
  ...Object.values(LIVE_GAMES).flatMap(game => game ?? []).map(({ id, title, seats, lobby }) => ({ id, title, seats, runtime: 'live', inputModel: lobby ? 'seats' : 'open-canvas', bundleCost: 'inline', assetBytes: null })),
  { id: 'excalidraw', title: 'Excalidraw', ...bundleCostFor('excalidraw') },
  { id: 'nethack', title: 'NetHack', ...bundleCostFor('nethack') },
  // White and Black are seats: only a side's holder moves it (turn-seats.ts)
  { id: 'chess', title: 'Chess', seats: 2, ...bundleCostFor('chess') },
  // Runs cells in the window's kernel process (notebook-host.ts)
  { id: 'notebook', title: 'Notebook', kernel: true, bundleCost: 'inline', assetBytes: null },
  ...puzzleGames,
];
