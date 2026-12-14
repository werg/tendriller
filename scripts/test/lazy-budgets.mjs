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
// Counters (`lazy.counters`, shared/helpers/lazy-counters.mjs), each counted from the stage before:
//   instantiations  Wasm guest programs instantiated
//   fetches, bytes  content fetched from the log service
//   nodes           CAS nodes received (from the log service or from peers)
//   executedSteps   derivations run here. Not counted yet: Chronolog's session will count them
//                   (with trustedSteps, the claims taken instead). A budget that names a counter
//                   nobody counts fails, so add it once it is counted.
//
// `unit` rows run in Node (scripts/test/lazy-conformance.test.mjs); `browser` rows in the browser
// entry (scripts/test/browser/lazy-conformance.test.mjs). The Desktop's OS processes have their
// own proof in Chronolog OS (tests/lazy-replicas.test.mjs).
const KiB = 1024;

export const COUNTERS = Object.freeze(['instantiations', 'fetches', 'bytes', 'nodes', 'executedSteps', 'trustedSteps']);

export const LAZY_BUDGETS = Object.freeze([
  {
    template: 'notes', unit: true,
    session: 'Ada writes three notes and attaches a 200 KiB photo to one as evidence',
    background: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    open: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    interact: { instantiations: 0, fetches: 8, bytes: 210 * KiB, nodes: 8 },
  },
  {
    template: 'session', unit: true,
    session: 'An agent reports status, a task, a key point and asks for an approval',
    background: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    open: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    // Deciding writes a fact; it fetches nothing.
    interact: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
  },
  {
    template: 'project-hub', unit: true,
    session: 'An agent names the project and publishes a gallery widget with a 150 KiB image',
    background: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    open: { instantiations: 0, fetches: 0, bytes: 0, nodes: 0 },
    interact: { instantiations: 0, fetches: 6, bytes: 160 * KiB, nodes: 6 },
  },
  {
    // DESKTOP_LAZY=1 in scripts/test/browser/desktop-wm-e2e.test.mjs (desktop-lazy-scenario.mjs)
    template: 'desktop', app: 'notebook', browser: true,
    session: 'Ada runs a Shared Terminal command and two notebook cells while Bob shows his own window',
    // Byte budgets follow from the first measured run (the scenario logs every stage).
    background: { instantiations: 0 },
    open: { instantiations: 0 },
    // Running a cell loads the kernel's program and state (U2: today its whole memory image)
    interact: {},
  },
  // Not measured yet, with the reason. Every template needs a row (the conformance test checks).
  { template: 'commons', pending: 'a visitor can run shell commands whose claim is late (upstream U4) and folds continuation steps by running them (U10); measure once those land' },
  { template: 'home', pending: 'one account\'s own page with no second person; its tabs already load on demand' },
  { template: 'verified-poll', pending: 'a visitor reads only the public question (ballots are a members-only key group) and its one action is verifying the tally, which needs a proof the owner\'s agent makes natively (minutes); measure once the fixture can deliver a tally certificate' },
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
});

/** The first counter of `used` over `budget` (`'bytes 4096 > 1024'`), or null. */
export function overBudget(used, budget) {
  for (const name of COUNTERS) {
    if (budget[name] === undefined) continue;
    const value = used[name];
    if (value === null || value === undefined) return `${name} is not counted`;
    if (value > budget[name]) return `${name} ${value} > ${budget[name]}`;
  }
  return null;
}

/** `after - before`, counter by counter (null stays null: not counted). */
export function spent(before, after) {
  return Object.fromEntries(COUNTERS.map(name => [name, after[name] === null || after[name] === undefined ? null : after[name] - (before[name] ?? 0)]));
}
