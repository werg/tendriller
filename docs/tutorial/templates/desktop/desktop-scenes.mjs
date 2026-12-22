// The Welcome window's scenes and the one launcher-by-id they go through. A scene card names an
// app by id (`data-app`); `resolveLauncher` finds what opens it now: a built-in window, a bundled
// GUI app (gui-catalog.mjs) or a program the machine registered (`wm.apps`). A card whose app is
// absent stays hidden, and lights up as soon as its app is registered under that id.
//
// Pre-seeded history (the `seed` launch option): a scene may open a bundled GUI app with steps
// already recorded, so its history bar starts at "4 / 4" instead of "1 / 1" and Rewind and Fork
// work at once. A seed is a list of the app's own GUI commands (`@tendriller/kit/helpers/gui-runtime`
// `guiCommand`, the same commands its replay journal records). The window opens, saves its first
// point, then performs each command and saves after each one, as if the person had made the moves
// (app-timeline.mjs `applySeed`). In a shared window the seeded points are shared like any other.
// To seed another app, give its commands here and launch it with `{ seed }`:
//   localApps.open('fifteen', { seed: FIFTEEN_SEED })
// Pure: no DOM.

/** The scene the primary call to action and `?demo=1` start. */
export const PRIMARY_SCENE = 'fork';

/** Fifteen with three recorded moves from the bundled starting board: the reference seed. */
export const FIFTEEN_SEED = Object.freeze([['slide', 9], ['slide', 13], ['slide', 11]].map(Object.freeze));

/** Windows the desktop itself provides, by launcher id. */
export const BUILTIN_APPS = Object.freeze(['terminal']);

export const REPORT_PATH = '/shared/demo/session.py';
/** Shown in the fork scene's terminal before the program starts. */
export const FORK_HINT = 'Python starts with total = 100 in memory. Choose Fork on the terminal window, then try total += 50; total in one copy and total = 0; total in the other.';
export const REPORT_COMMAND = 'python /mnt/shared/demo/session.py';
/** Where a private terminal runs REPORT_COMMAND: the working directory a new terminal starts in. */
export const REPORT_CWD = '/mnt/shared';

/** The fork scene's program: a live Python REPL with `total = 100` already in memory. */
export const REPORT_SCRIPT = `# Live Python session with \`total = 100\` in memory.
# Fork the terminal while it waits at >>> to run two independent copies side by side.
import code

total = 100
print("total = 100  # live in memory")
print("Click Fork on this terminal, then try: total += 50; total  vs  total = 0; total")
code.interact(banner="", exitmsg="", local={"total": total})
`;

/** The update that copies the fork scene's program onto a drive. */
export const reportScriptUpdate = () => ({ topic: 'vfs', command: 'writeFile',
  input: { command: 'writeFile', arguments: { path: REPORT_PATH, text: REPORT_SCRIPT, mediaType: 'text/x-python' } } });

/**
 * The fork scene's start on a private branch as one operation, for its warm (scene-warm.mjs): the
 * program's copy, then the terminal job that runs REPORT_COMMAND as `pid`. `jobUpdates` and
 * `argvOf` are the terminal's own (`terminalJobUpdates`, `foregroundArgv`), so the warm runs what
 * the click runs.
 */
/**
 * @param {object} start
 * @param {string} start.pid
 * @param {string} start.procTopic
 * @param {string} start.osTopic
 * @param {import('@chronolog/wasm-os/shapes').TtySize} start.tty
 * @param {typeof import('@tendriller/kit/helpers/provisional-proc').terminalJobUpdates} start.jobUpdates
 * @param {(command: string) => string[]} start.argvOf
 */
export function forkSceneUpdates({ pid, procTopic, osTopic, tty, jobUpdates, argvOf }) {
  return [reportScriptUpdate(), ...jobUpdates({ topic: osTopic, procTopic, pid, argv: argvOf(REPORT_COMMAND), cwd: REPORT_CWD, tty })];
}

/** @typedef {{ id: string, app: string, run: string }} Scene */

/**
 * Scenes by id: `app` is the launcher id that must resolve for the card to show, and `run` says
 * what starting it does (`app`: open the app; `fork`: the forking scene; `rewind`: Fifteen with
 * FIFTEEN_SEED; `terminal`: a terminal in the default scope).
 */
export const SCENES = Object.freeze(/** @type {Record<string, Readonly<Scene>>} */ (Object.fromEntries([
  { id: 'freedoom', app: 'freedoom', run: 'app' },
  { id: 'excalidraw', app: 'excalidraw', run: 'app' },
  { id: 'notebook', app: 'notebook', run: 'app' },
  { id: 'chess', app: 'chess', run: 'app' },
  { id: 'fork', app: 'terminal', run: 'fork' },
  { id: 'life', app: 'life', run: 'app' },
  { id: 'terminal', app: 'terminal', run: 'terminal' },
  { id: 'rewind', app: 'fifteen', run: 'rewind' },
].map(scene => [scene.id, Object.freeze(scene)]))));

/** What is installed to open. @typedef {{ gui?: ReadonlySet<string>, procs?: Readonly<Record<string, unknown>> | null }} LauncherContext */

/**
 * What opens launcher id `id` now: `{ type: 'builtin' | 'gui' | 'proc', id, kind? }` or null.
 * `gui` is the set of bundled GUI app ids, `procs` the machine's registered programs
 * (`snapshot.wm.apps`, each with its window `kind`).
 * @param {unknown} id
 * @param {LauncherContext} [context]
 * @returns {{ type: 'builtin' | 'gui' | 'proc', id: string, kind?: string } | null}
 */
export function resolveLauncher(id, { gui = new Set(), procs = {} } = {}) {
  if (typeof id !== 'string' || !id) return null;
  if (BUILTIN_APPS.includes(id)) return { type: 'builtin', id };
  if (gui.has(id)) return { type: 'gui', id };
  if (procs && Object.hasOwn(procs, id) && procs[id]) return { type: 'proc', id, kind: /** @type {{ kind?: string }} */ (procs[id]).kind ?? 'tui' };
  return null;
}

/** The scene `id`, if its app opens now. */
export function availableScene(/** @type {string} */ id, /** @type {LauncherContext | undefined} */ context) {
  const scene = Object.hasOwn(SCENES, id) ? SCENES[id] : null;
  return scene && resolveLauncher(scene.app, context) ? scene : null;
}
