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

export const REPORT_PATH = '/shared/demo/report.py';
/** Shown in the fork scene's terminal before the program starts. */
export const FORK_HINT = 'This program runs 50 checks, then waits for one answer. When it asks "Output format [csv/json]?", ' +
  'choose Fork on the waiting program. Answer csv in one copy and json in the other: both keep the same test results.';
export const REPORT_COMMAND = 'python /mnt/shared/demo/report.py';

/** The fork scene's program: 50 quick checks, a summary, then one question. */
export const REPORT_SCRIPT = `# Runs 50 quick checks, prints a summary, then asks one question.
# Fork the program while it waits, and answer csv in one copy and json in the other.
import json

def check(n):
    expected = n * (n + 1) // 2
    # Checks 17 and 42 expect the wrong total on purpose, so the report has failures to show.
    if n in (17, 42):
        expected += 1
    return sum(range(n + 1)) == expected

results = [check(n) for n in range(1, 51)]
failures = [n for n, ok in enumerate(results, start=1) if not ok]
passed = len(results) - len(failures)
print(f"Ran {len(results)} tests")
print(f"{passed} passed · {len(failures)} failed")

while True:
    answer = input("Output format [csv/json]? ").strip().lower()
    if answer in ("csv", "json"):
        break
    print("Please type csv or json.")

if answer == "json":
    print(json.dumps({"passed": passed, "failed": len(failures), "failures": failures}))
else:
    print("passed,failed,failures")
    print(f"{passed},{len(failures)},{' '.join(map(str, failures))}")
`;

/**
 * Scenes by id: `app` is the launcher id that must resolve for the card to show, and `run` says
 * what starting it does (`app`: open the app; `fork`: the forking scene; `rewind`: Fifteen with
 * FIFTEEN_SEED; `terminal`: a terminal in the default scope).
 */
export const SCENES = Object.freeze(Object.fromEntries([
  { id: 'freedoom', app: 'freedoom', run: 'app' },
  { id: 'excalidraw', app: 'excalidraw', run: 'app' },
  { id: 'notebook', app: 'notebook', run: 'app' },
  { id: 'chess', app: 'chess', run: 'app' },
  { id: 'fork', app: 'terminal', run: 'fork' },
  { id: 'life', app: 'life', run: 'app' },
  { id: 'terminal', app: 'terminal', run: 'terminal' },
  { id: 'rewind', app: 'fifteen', run: 'rewind' },
].map(scene => [scene.id, Object.freeze(scene)])));

/**
 * What opens launcher id `id` now: `{ type: 'builtin' | 'gui' | 'proc', id, kind? }` or null.
 * `gui` is the set of bundled GUI app ids, `procs` the machine's registered programs
 * (`snapshot.wm.apps`, each with its window `kind`).
 */
export function resolveLauncher(id, { gui = new Set(), procs = {} } = {}) {
  if (typeof id !== 'string' || !id) return null;
  if (BUILTIN_APPS.includes(id)) return { type: 'builtin', id };
  if (gui.has(id)) return { type: 'gui', id };
  if (procs && Object.hasOwn(procs, id) && procs[id]) return { type: 'proc', id, kind: procs[id].kind ?? 'tui' };
  return null;
}

/** The scene `id`, if its app opens now. */
export function availableScene(id, context) {
  const scene = Object.hasOwn(SCENES, id) ? SCENES[id] : null;
  return scene && resolveLauncher(scene.app, context) ? scene : null;
}
