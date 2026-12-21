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

export const REPORT_PATH = '/shared/demo/repro.py';
/** Shown in the fork scene's terminal before the program starts. */
export const FORK_HINT = 'This script reproduces a stale-cache bug in memory across 48 requests, then pauses at "Try fix [flush/retry]?". ' +
  'Choose Fork on the paused terminal—test flush in one copy and retry in the other without losing the reproduced state.';
export const REPORT_COMMAND = 'python /mnt/shared/demo/repro.py';

/** The fork scene's program: reproduces an in-memory cache bug, then pauses before mutating state. */
export const REPORT_SCRIPT = `# Reproduces an in-memory cache bug across 48 requests, then pauses before mutating RAM.
# Fork the paused process to test \`flush\` in one copy and \`retry\` in the other without re-running.

cache = {}
ledger = {i: round(12.50 + (i % 7) * 5.0, 2) for i in range(1, 51)}
ledger[48] = 42.00

for req in range(1, 49):
    # Request #48 simulates a partial write leaving a stale $0.00 entry live in memory.
    cache[f"order-{req}"] = 0.00 if req == 48 else ledger[req]

stale = [k for k, v in cache.items() if v != ledger[int(k.split("-")[1])]]
print(f"Replayed {len(cache)} requests · {len(cache) - len(stale)} warm · {len(stale)} corrupted")
print(f"Bug reproduced at req #48 · stale cache: order-48 (\${cache['order-48']:.2f}, expected \${ledger[48]:.2f})")

while True:
    fix = input("Try fix [flush/retry]? ").strip().lower()
    if fix in ("flush", "retry"):
        break
    print("Please type flush or retry.")

if fix == "flush":
    cache.clear()
    print(f"[flush] order-48 -> \${ledger[48]:.2f} OK · cache: 0 warm (all 48 entries evicted)")
else:
    preserved = sum(1 for k, v in cache.items() if v == ledger[int(k.split("-")[1])])
    cache["order-48"] = ledger[48]
    print(f"[retry] order-48 -> \${cache['order-48']:.2f} OK · cache: {preserved} warm ({round(preserved * 100 / 48)}% hit rate preserved)")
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
