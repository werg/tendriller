// The games that run live: ordinary processes of the OS (`@chronolog/wasm-os-apps` packages their
// programs), each in a process tree of its own. Everybody who plays or watches runs the process on
// their own device; inputs go over direct links, unsigned, and the log gets a stretch of them at a
// time, which the process runs again there (Chronolog docs/LIVE_TOPICS.md). live-view.ts is the
// window, live-runs.ts what the page's Worker does for it.

/** One number of a player's input, with its bounds. */
export type InputField = readonly [name: string, min: number, max: number];
export type KeyBinding = readonly [field: string, scale: number, negative: readonly string[], positive: readonly string[], negativeLabel?: string | null, positiveLabel?: string | null];
export interface TouchLayout {
  /** The two fields the stick drives: across, and along with up positive. */
  readonly stick: readonly [string, string];
  readonly buttons: readonly (readonly [field: string, sign: number, label: string, title: string])[];
  readonly dead?: number;
}

/** How a run goes, the same for everybody in it (`openLiveTopic`). */
export interface LivePace {
  /** Ticks in a second. */
  readonly hz: number;
  /** Ticks between a key press and the tick it counts for. */
  readonly delay: number;
  /** Ticks of one stretch in the log. */
  readonly segment: number;
  /** A state is kept each so many ticks, to go back to when somebody's input comes late. */
  readonly every: number;
  /** How far a player runs ahead of the slowest one. */
  readonly window: number;
  /** What a late input is taken to be: the last one (held keys) or none (one-shot actions). */
  readonly predict: 'repeat' | 'neutral';
}

export interface LiveGame {
  readonly id: string;
  readonly title: string;
  readonly intro: string;
  readonly seats: number;
  readonly pace: LivePace;
  /** What the process is started with. */
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /** Files of its package at /pkg/<id> that the page offers: its credits, and the source that has to go with it. */
  readonly credits: readonly string[];
  readonly source?: string;
  /** The archive its events' sounds are in (doom-sound.ts). */
  readonly sounds?: string;
  /** Nobody plays before pressing Play. Otherwise the board is open to whoever draws on it. */
  readonly lobby: boolean;
  readonly hud: readonly (readonly [field: string, label: string])[];
  readonly help: string;
  /** The input's numbers in the order the program reads them. */
  readonly fields: readonly InputField[];
  readonly keys?: readonly KeyBinding[];
  readonly touch?: TouchLayout;
}

export const LIVE_GAMES: Readonly<Record<string, LiveGame | undefined>> = Object.freeze({
  // The engine is Doom's, the game and its files are Freedoom's: people see only that name
  freedoom: {
    id: 'freedoom',
    title: 'Freedoom',
    intro: 'A classic first-person shooter in WebAssembly, solo or up to 4 players peer to peer, with no server.',
    seats: 4,
    pace: { hz: 35, delay: 2, segment: 525, every: 7, window: 14, predict: 'repeat' },
    args: ['--seats', '4'],
    env: { DOOM_WAD: '/pkg/freedoom/freedoom2.wad' },
    credits: ['CREDITS.txt', 'CREDITS-MUSIC.txt', 'COPYING.txt', 'GPL-2.0.txt', 'TOOLCHAIN-NOTICES.txt'],
    source: 'freedoom-source.tar.gz',
    sounds: 'freedoom2.wad',
    lobby: true,
    hud: [['health', 'Health'], ['armor', 'Armor'], ['ammo', 'Ammo']],
    help: 'W S move · A D strafe · ← → turn · Space use · F action',
    fields: [['forward', -25, 25], ['side', -24, 24], ['turn', -820, 820], ['weapon', 0, 9], ['fire', 0, 1], ['use', 0, 1]],
    keys: [
      ['forward', 25, ['KeyS'], ['KeyW'], 'Move back', 'Move forward'],
      ['side', 24, ['KeyA'], ['KeyD'], 'Strafe left', 'Strafe right'],
      ['turn', 820, ['ArrowRight'], ['ArrowLeft'], 'Turn right', 'Turn left'],
      ['use', 1, [], ['Space'], null, 'Use (open doors)'],
      ['fire', 1, [], ['KeyF'], null, 'Fire'],
    ],
    touch: {
      stick: ['side', 'forward'],
      buttons: [['turn', 1, '◀', 'Turn left'], ['turn', -1, '▶', 'Turn right'], ['use', 1, 'Use', 'Use (open doors)'], ['fire', 1, 'Fire', 'Fire']],
    },
  },
  life: {
    id: 'life',
    title: 'Game of Life',
    intro: 'One board for everybody: draw on it, stamp patterns, and watch it grow.',
    seats: 4,
    // A peer may run up to 2 ticks behind before its clock catches up. An input that arrives after its
    // tick was run is run again without its event, and the feed never says who did it: so 3 ticks ahead
    pace: { hz: 12, delay: 3, segment: 240, every: 1, window: 24, predict: 'neutral' },
    args: ['--seats', '4'],
    env: {},
    credits: ['LICENSE.txt', 'TOOLCHAIN-NOTICES.txt'],
    lobby: false,
    hud: [['generation', 'Generation'], ['alive', 'Alive']],
    help: 'Drag to draw · right-drag to erase · pick a stamp, then click to place it (R turns it)',
    // An op is done once for each `n` (life-board.ts)
    fields: [['op', 0, 11], ['x', 0, 95], ['y', 0, 63], ['a', 0, 95], ['b', 0, 63], ['n', 1, 999_999_999]],
  },
} satisfies Record<string, LiveGame>);

export const liveGame = (name: string | null | undefined): LiveGame | null =>
  name != null && Object.hasOwn(LIVE_GAMES, name) ? LIVE_GAMES[name] ?? null : null;

/**
 * Whether this page starts the game of a window that has no process yet. The page that opened the
 * window does (`starting`: it said so), or another one of its opener's: two that start it at once are
 * two loads and a refused write. Anyone else may ask for it. A window that nobody promised to start
 * (an agent opened it) is started by whoever sees it.
 */
export function gameStartsHere({ starting = false, openedHere, mine }: { starting?: boolean; openedHere: boolean; mine: boolean }): boolean {
  return !starting || openedHere || mine;
}

/**
 * Whether a window opens its run now. A lobby shows the last picture in the log, and what the game is made of comes when someone plays
 * or watches. Whoever has a seat here started or played it on this device: everything is there, so it stands ready before they press Play.
 */
export function runOpensNow({ lobby, playing, seated }: { lobby: boolean; playing: boolean; seated: boolean }): boolean {
  return !lobby || playing || seated;
}
/** Whether an open run waits: nobody else is there, and the one who has it open has not pressed Play or doesn't look. */
export function runWaits({ lobby, playing, others, isPrivate, looks }: { lobby: boolean; playing: boolean; others: number; isPrivate: boolean; looks: boolean }): boolean {
  return (lobby && !playing && others === 0) || (isPrivate && !looks);
}

/** Why a game didn't start or open, in words for whoever waits for it. */
export function gameFailure(error: unknown): string {
  const text = (error instanceof Error && error.message) || String(error);
  // The engine says nothing better than that it could not make an instance: only the device's memory can be why
  return /could not instantiate|out of memory|(?:allocate|grow|refused|no more)\b.*\bmemory/iu.test(text) ? "The game couldn't start: not enough memory" : text;
}

/** The most fuel a stretch of a game may use in the log: a few hundred ticks run again in one step. */
export const LIVE_FUEL = 1_000_000_000_000;

/** Start `game` as process `pid`: the commands of one write to its tree. `from` starts it at a moment of another run. */
export function startCommands(game: LiveGame, { pid, descriptorRef, permissions, from = null }: {
  pid: string;
  descriptorRef: string;
  permissions: Readonly<Record<string, unknown>>;
  from?: { readonly checkpointRoot: string; readonly tick: number } | null;
}): { command: string; arguments: Record<string, unknown> }[] {
  return [
    { command: 'spawn', arguments: {
      pid, descriptorRef, lifecycle: 'resident', entry: '_start', wasi: true, tty: { cols: 80, rows: 25 },
      args: [...game.args], argv: [game.id, ...game.args], env: { ...game.env },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: LIVE_FUEL, quantumFuel: LIVE_FUEL },
      permissions: { ...permissions }, runFirstQuantum: true,
      ...(from ? { initialCheckpointRoot: from.checkpointRoot } : {}),
    } },
    { command: 'openLive', arguments: { pid, seats: game.seats, ...(from ? { tick: from.tick } : {}) } },
  ];
}
