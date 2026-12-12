// The only application-specific input bindings. Each field is sampled once
// per simulation tick. Opposite directions cancel. Controls never use DOM
// event repeat as a clock.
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
    maxSeconds: 1800,
    dataKey: 'wad',
    hud: [
      ['health', 'Health'],
      ['armor', 'Armor'],
      ['ammo', 'Ammo'],
    ],
    help: 'W S move · A D strafe · ← → turn · Space use · F action',
    fields: [
      ['forward', 25, ['KeyS'], ['KeyW']],
      ['side', 24, ['KeyA'], ['KeyD']],
      ['turn', 820, ['ArrowRight'], ['ArrowLeft']],
      ['use', 1, [], ['Space'], 'boolean'],
      ['fire', 1, [], ['KeyF'], 'boolean'],
    ],
  },
];
