// What a page may run and fetch while someone else works on it: one row per template (and per
// Desktop app), one budget per stage of a visit. A regression fails the lazy conformance tests
// with the first counter over its budget.
//
//   background  another person works; this device has the page open and shows nothing of theirs.
//               It folds their signed facts: it runs no guest program and fetches no payload
//               beyond the fold's own content (reducer sources, the facts' bodies).
//   open        the visitor shows the view: it reads the latest state (checkpoint-first) and
//               fetches what the view renders, and still runs nothing.
//   interact    the visitor acts on the view: only now may it load programs, state and content.
//
// Counters (`lazy.counters`, shared/helpers/lazy-counters.ts), each counted from the stage before:
//   instantiations  Wasm guest programs instantiated
//   fetches, bytes  content fetched from the log service
//   nodes           CAS nodes received (from the log service or from peers)
//   executedSteps   derivations run here. Not counted yet: Chronolog's session will count them
//                   (with trustedSteps, the claims taken instead). A budget that names a counter
//                   nobody counts fails, so add it once it is counted.
//
// `unit` rows run in scripts/test/lazy-conformance.test.ts. The Desktop's OS processes have their
// own proof in Chronolog OS (tests/lazy-replicas.test.mjs).
const KiB = 1024;

export const COUNTERS = Object.freeze([
  'instantiations',
  'fetches',
  'bytes',
  'nodes',
  'executedSteps',
  'trustedSteps',
] as const);

export type CounterName = (typeof COUNTERS)[number];

export type BudgetCounts = Partial<Record<CounterName, number>>;

export type CounterSnapshot = Record<CounterName, number | null>;

export type LazyStage = 'background' | 'open' | 'interact';

export interface LazyBudgetRow {
  readonly template: string;
  readonly unit: boolean;
  readonly session: string;
  readonly background: Readonly<BudgetCounts>;
  readonly open: Readonly<BudgetCounts>;
  readonly interact: Readonly<BudgetCounts>;
}

export const LAZY_BUDGETS: readonly LazyBudgetRow[] = Object.freeze([
  {
    template: 'notes',
    unit: true,
    session: 'Ada writes three notes and attaches a 200 KiB photo to one as evidence',
    background: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    open: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    interact: { instantiations: 0, fetches: 8, bytes: 210 * KiB, nodes: 8 },
  },
  {
    template: 'session',
    unit: true,
    session: 'An agent reports status, a task, a key point and asks for an approval',
    background: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    open: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    // Deciding writes a fact; it fetches nothing.
    interact: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
  },
  {
    template: 'project-hub',
    unit: true,
    session: 'An agent names the project and publishes a gallery widget with a 150 KiB image',
    background: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    open: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    interact: { instantiations: 0, fetches: 6, bytes: 160 * KiB, nodes: 6 },
  },
]);

/**
 * A peer's picture of a window (a preview signed into the write, at most 16 KiB): a visitor whose
 * summary is hidden fetches none of it; one whose summary shows it fetches exactly its one node.
 * scripts/test/preview-budgets.test.mjs.
 */
export const PREVIEW_BUDGETS = Object.freeze({
  hidden: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
  shown: { instantiations: 0, fetches: 1, bytes: 16 * KiB, nodes: 1 },
  shownAtLeast: { fetches: 1, nodes: 1 },
} satisfies Record<string, BudgetCounts>);

/** The first counter of `used` over `budget` (`'bytes 4096 > 1024'`), or null. */
export function overBudget(used: Partial<CounterSnapshot>, budget: Readonly<BudgetCounts>): string | null {
  for (const name of COUNTERS) {
    const limit = budget[name];
    if (limit === undefined) continue;
    const value = used[name];
    if (value === null || value === undefined) return `${name} is not counted`;
    if (value > limit) return `${name} ${value} > ${limit}`;
  }
  return null;
}

/** `after - before`, counter by counter (null stays null: not counted). */
export function spent(before: Partial<CounterSnapshot>, after: Partial<CounterSnapshot>): CounterSnapshot {
  return Object.fromEntries(
    COUNTERS.map(name => {
      const value = after[name];
      return [name, value === null || value === undefined ? null : value - (before[name] ?? 0)];
    }),
  ) as CounterSnapshot;
}
