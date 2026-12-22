// Shared real-time simulations on the leaderless rollback runtime
// (`@tendriller/kit/helpers/simulation-runtime`). Every replica runs the engine; each seat
// publishes its own inputs `delay` ticks ahead and commits them a `segment` of ticks at a time.
// `fields` are the input vector [name, min, max, type?]; `keys` bind held keys to a field
// ([field, scale, negative keys, positive keys, labels…]; opposite directions cancel, sampled
// once per tick, never on DOM key repeat); `pointer` apps paint with
// the mouse. `lobby` holds a new match until every seated player is ready (or one starts anyway).
// `touch` lays out on-screen controls for phones: a stick driving two fields (x, then y with up
// positive) and buttons, each [field, sign, label, title]. `predict` says how a missing remote
// input is guessed: `repeat` the last one (held controls) or `neutral` (one-shot actions).
// `maxSeconds` ends a match after that much match time (inputs past it are refused,
// `wm:sim_over`); an open-ended sandbox leaves it out. Either way the window's state stays bounded:
// sealed segments go to tapes (at most TAPE_MAX of them in simulation-runtime).
export const simulations = [
  {
    id: 'freedoom',
    // Uses Freedoom Phase 2 assets on the Doom engine; never call it id Software's Doom
    title: 'Doom Clone',
    intro: 'Play a Doom clone directly in WebAssembly — solo or up to 4 players peer to peer, with no server.',
    runtime: 'fixed',
    engine: 'doom-engine',
    source: 'doom-source',
    parts: 5,
    licenses: 'freedoom-licenses',
    inputModel: 'seats',
    bundleCost: 'heavy-external',
    seats: 4,
    lobby: true,
    // The engine lists the sounds each tick starts; the page plays them from the WAD (doom-sound.mjs)
    sound: true,
    hz: 35,
    delay: 2,
    segment: 525,
    lag: 2,
    every: 7,
    ringMiB: 128,
    window: 14,
    predict: 'repeat',
    snapshotSeconds: 300,
    maxSeconds: 1800,
    dataKey: 'wad',
    hud: [
      ['health', 'Health'],
      ['armor', 'Armor'],
      ['ammo', 'Ammo'],
    ],
    help: 'W S move · A D strafe · ← → turn · Space use · F action',
    touch: {
      stick: ['side', 'forward'],
      buttons: [['turn', 1, '◀', 'Turn left'], ['turn', -1, '▶', 'Turn right'], ['use', 1, 'Use', 'Use (open doors)'],
        ['fire', 1, 'Fire', 'Fire']],
    },
    fields: /** @type {import('./sim-lobby.mjs').InputFields} */ ([
      ['forward', -25, 25],
      ['side', -24, 24],
      ['turn', -820, 820],
      ['use', 0, 1, 'boolean'],
      ['fire', 0, 1, 'boolean'],
    ]),
    keys: [
      ['forward', 25, ['KeyS'], ['KeyW'], 'Move back', 'Move forward'],
      ['side', 24, ['KeyA'], ['KeyD'], 'Strafe left', 'Strafe right'],
      ['turn', 820, ['ArrowRight'], ['ArrowLeft'], 'Turn right', 'Turn left'],
      ['use', 1, [], ['Space'], null, 'Use (open doors)'],
      ['fire', 1, [], ['KeyF'], null, 'Fire'],
    ],
  },
  {
    id: 'life',
    title: 'Game of Life',
    runtime: 'fixed',
    engine: 'life-engine',
    inputModel: 'open-canvas',
    bundleCost: 'inline',
    parts: 0,
    seats: 4,
    hz: 12,
    delay: 1,
    segment: 240,
    lag: 1,
    every: 1,
    window: 24,
    predict: 'neutral',
    snapshotSeconds: 240,
    // No `maxSeconds`: a sandbox has no match end, and pausing or stepping skips to a segment's end
    dataKey: 'board',
    pointer: 'life',
    hud: [
      ['generation', 'Generation'],
      ['alive', 'Alive'],
    ],
    help: 'Drag to draw · right-drag to erase · pick a stamp, then click to place it (R turns it)',
    // op: 0 none, 1 draw, 2 erase, 3 glider, 4 pulsar, 5 pause, 6 resume, 7 step, 8 clear, 9 soup, 10 speed, 11 gun
    fields: /** @type {import('./sim-lobby.mjs').InputFields} */ ([
      ['op', 0, 11],
      ['x', 0, 95],
      ['y', 0, 63],
      ['a', 0, 95],
      ['b', 0, 63],
    ]),
  },
];
