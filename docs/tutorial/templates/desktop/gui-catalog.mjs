import { simulations } from './simulation-catalog.mjs';
import { puzzles } from './puzzle-catalog.mjs';

// The Puzzles app is a picker. Each game stays its own app with its own
// lazily loaded asset, checkpoints and history. Its Fifteen is the bundled
// demo build, addressed as `fifteen` by the replay link.
export const puzzleGames = puzzles.map(({ id, title, description }) => id === 'puzzle-fifteen'
  ? { id: 'fifteen', title, description, runtime: 'puzzle', bundleCost: 'heavy-external', preview: true, prestart: true }
  : { id, title, description, runtime: 'puzzle', bundleCost: 'heavy-external' });

// Bundled document apps. A drawer launcher with `data-app="<id>"` appears
// once its id has an entry here.
export const catalog = [
  ...simulations,
  { id: 'excalidraw', title: 'Excalidraw', bundleCost: 'heavy-external' },
  { id: 'nethack', title: 'NetHack', bundleCost: 'heavy-external' },
  // White and Black are seats: only a side's holder moves it (turn-seats.mjs)
  { id: 'chess', title: 'Chess', seats: 2, bundleCost: 'heavy-external' },
  // Runs cells in the window's kernel process (notebook-host.mjs)
  { id: 'notebook', title: 'Notebook', kernel: true, bundleCost: 'inline' },
  ...puzzleGames,
];
