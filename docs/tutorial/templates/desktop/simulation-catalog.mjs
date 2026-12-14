// Shared real-time simulations on the leaderless rollback runtime
// (`@tendriller/kit/helpers/simulation-runtime`). Every replica runs the engine; each seat
// publishes its own inputs `delay` ticks ahead and commits them a `segment` of ticks at a time.
// `fields` are the input vector [name, min, max, type?]; `keys` bind held keys to a field (opposite
// directions cancel, sampled once per tick, never on DOM key repeat); `pointer` apps paint with
// the mouse. `predict` says how a missing remote input is guessed: `repeat` the last one (held
// controls) or `neutral` (one-shot actions).
export const simulations = [
  {
    id: 'freedoom',
    title: 'Freedoom · Co-op',
    runtime: 'fixed',
    engine: 'doom-engine',
    source: 'doom-source',
    parts: 5,
    licenses: 'freedoom-licenses',
    seats: 2,
    hz: 35,
    delay: 2,
    segment: 35,
    lag: 2,
    every: 7,
    ringMiB: 128,
    window: 14,
    predict: 'repeat',
    snapshotSeconds: 20,
    maxSeconds: 1800,
    dataKey: 'wad',
    hud: [
      ['health', 'Health'],
      ['armor', 'Armor'],
      ['ammo', 'Ammo'],
    ],
    help: 'W S move · A D strafe · ← → turn · Space use · F action',
    fields: [
      ['forward', -25, 25],
      ['side', -24, 24],
      ['turn', -820, 820],
      ['use', 0, 1, 'boolean'],
      ['fire', 0, 1, 'boolean'],
    ],
    keys: [
      ['forward', 25, ['KeyS'], ['KeyW']],
      ['side', 24, ['KeyA'], ['KeyD']],
      ['turn', 820, ['ArrowRight'], ['ArrowLeft']],
      ['use', 1, [], ['Space']],
      ['fire', 1, [], ['KeyF']],
    ],
  },
  {
    id: 'life',
    title: 'Life · Together',
    runtime: 'fixed',
    engine: 'life-engine',
    parts: 0,
    seats: 4,
    hz: 12,
    delay: 1,
    segment: 24,
    lag: 2,
    every: 1,
    window: 24,
    predict: 'neutral',
    snapshotSeconds: 10,
    maxSeconds: 1800,
    dataKey: 'board',
    pointer: 'life',
    hud: [
      ['generation', 'Generation'],
      ['alive', 'Alive'],
    ],
    help: 'Drag to draw · right-drag to erase · pick a tool to stamp',
    // op: 0 none, 1 draw, 2 erase, 3 glider, 4 pulsar, 5 pause, 6 resume, 7 step, 8 clear, 9 soup, 10 speed
    fields: [
      ['op', 0, 10],
      ['x', 0, 95],
      ['y', 0, 63],
      ['a', 0, 95],
      ['b', 0, 63],
    ],
  },
];
