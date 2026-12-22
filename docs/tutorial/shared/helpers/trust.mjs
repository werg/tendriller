// How a visitor knows a result: who signed it, whether this browser ran it, checked it or took a
// proof for it, and what checking it cost. Pure: no DOM (the Desktop renders it with its design
// system, `templates/desktop/trust-ui.mjs`), so every mapping is tested in Node.
//
//   const badge = trustBadge({ signer: 'Ada', attestation: await view.attestation() });
//   badge.text   // "Signed by Ada · not checked"
//   badge.tone   // a design-system tone: 'neutral', 'ok', 'info', 'violet', 'warn', 'danger'
//
//   const run = await runVerify({ verify: () => view.verify(), costs: () => demand.costs(), onProgress });
//   verifySummary(run, { signer: 'Ada' })   // "Matches what Ada signed: your browser ran 3 steps again …"
//
// The evidence is Chronolog's attestation state for the result's target (`session.attestation`,
// through the kit adapter `demand-session.mjs`): how many answers behind it ran here (`executed`),
// were taken from signed claims (`claimed`, by `claimers`), from a checked zk proof (`proven`),
// were claimed and then run here and matched (`verified`), or did not match (`overturned`).
// Display never waits for it: a result shows at once as signed, and its badge improves when the
// evidence does.
//
// A result that is one fact (a terminal command's run) reads its own fact's attestation instead
// (`demand.factAttestation(factId)`: Chronolog's `app.attestation({ factId })` as counts, with the
// fact's `basis`, the weakest way any step behind it was known, its `claimers` and any `proofRef`).
// Its badge follows the basis alone, so a trusted answer elsewhere in the topic never marks it.
//
// Guards (each has a mutation in scripts/test/trust.test.mjs's witnesses):
// - "checked" needs at least one answer run again here that matched, and no answer still taken
//   on trust alone.
// - "proved" needs at least one answer taken from a proof, and none taken on trust alone.
// - any overturned answer makes the result "overturned", whatever else holds.
// - a fact reads "checked" only with basis `verified`, "proved" only with basis `proven`.
// - a proof re-check "holds" only when it checked a proof and none failed.
// - a result's fact (its evidence, Verify, "Jump to that moment") is its \`factId\`, never its \`opId\`:
//   an OS run's \`opId\` is its write's intent id, which no history moment names.

/** The badge states, strongest warning first. */
export const TRUST_STATES = Object.freeze(['overturned', 'checking', 'pending', 'preview', 'signed', 'ran-here', 'checked', 'proved', 'unknown']);

/** Each state's design-system tone (`badge(text, tone)`). */
export const TRUST_TONES = Object.freeze({
  overturned: 'danger', checking: 'info', pending: 'warn', preview: 'neutral', signed: 'neutral',
  'ran-here': 'ok', checked: 'ok', proved: 'violet', unknown: 'neutral',
});

const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
/** A fact's basis (Chronolog's `DerivationStep['basis']`, weakest first in the fact's own order). */
export const FACT_BASES = Object.freeze(['overturned', 'pending', 'claimed', 'proven', 'verified', 'executed']);
const shortKey = key => (typeof key === 'string' && /^[0-9a-f]{16,}$/u.test(key) ? key.slice(0, 8) + '…' : String(key ?? ''));

/** The attestation counts, every one a non-negative integer, and the claimers as a sorted list. */
export function normalizeAttestation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return Object.freeze({
    executed: count(raw.executed), claimed: count(raw.claimed), proven: count(raw.proven),
    verified: count(raw.verified), overturned: count(raw.overturned), pending: count(raw.pending),
    claimers: Object.freeze([...new Set((Array.isArray(raw.claimers) ? raw.claimers : []).filter(c => typeof c === 'string' && c))].sort()),
    // One fact's attestation names its basis; a topic's counts have none
    basis: FACT_BASES.includes(raw.basis) ? raw.basis : null,
    proofRef: typeof raw.proofRef === 'string' && raw.proofRef ? raw.proofRef : null,
  });
}

/** "Ada", "Ada and Bo", "Ada and 2 others". */
export function namesText(names) {
  const list = [...new Set(names.filter(Boolean))];
  if (list.length <= 1) return list[0] ?? '';
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list[0]} and ${list.length - 1} others`;
}

/**
 * The badge for one result.
 *
 * - `signer`: who signed the result (a display name or key), if known.
 * - `signerKey`: the signer's device key, so a claim by the signer is not named twice.
 * - `mine`: this device signed it, so it ran it (a device runs its own writes).
 * - `attestation`: the session's state for the result's target, or one fact's
 *   (`demand.factAttestation`, with a `basis`), or null when unknown.
 * - `checking`: a Verify is running now.
 * - `preview`: what is shown is the author's preview (`app.previews`, at most 16 KiB): a picture its
 *   author signed, never state. It reads "Ada's preview" whatever the result's own evidence says,
 *   until the window opens and shows the result itself.
 * - `name(key)`: a display name for a claimer's key.
 *
 * Returns `{ state, tone, text, detail, signers, canVerify, canCheckProof }`.
 */
export function trustBadge({ signer = null, signerKey = null, mine = false, attestation = null, checking = false, preview = false } = {}, { name = shortKey } = {}) {
  const a = normalizeAttestation(attestation);
  const who = signer ? String(signer) : '';
  const claimers = a ? a.claimers.filter(c => c !== signerKey).map(name).filter(n => n && n !== who) : [];
  const signers = namesText([who, ...claimers]);
  const by = signers ? `Signed by ${signers}` : 'Signed';
  const make = (state, text, detail, extra = {}) => Object.freeze({
    state, tone: TRUST_TONES[state], text, detail, signers,
    canVerify: !mine && !['checking', 'proved', 'preview'].includes(state) && (state !== 'unknown' || Boolean(who)),
    canCheckProof: state === 'proved', ...extra,
  });

  if (preview) {
    return make('preview', mine ? 'Your preview' : who ? `${who}'s preview · not checked` : 'Preview · not checked',
      `A small picture ${mine ? 'you' : who || 'its author'} signed of this window. It is not the result itself and nothing checks it: open the window to see and check the result.`);
  }
  if (a && (a.overturned > 0 || a.basis === 'overturned')) {
    return make('overturned', `Overturned · your browser got a different result`,
      `${by}. Your browser ran ${a.overturned <= 1 ? 'a step' : a.overturned + ' steps'} again and got a different result, so it shows its own.`);
  }
  if (checking) return make('checking', 'Checking in your browser…', `${by}. Your browser is running the steps again to compare.`);
  if (mine) return make('ran-here', 'Ran in your browser', 'You made this. Your browser ran it and signed the result.');
  if (!a) {
    if (!who) return make('unknown', 'Not yet checked', 'Nobody has said how this result was made yet.');
    return make('signed', `${by} · not checked`, `${by}. Your browser shows the signed result without running it. Verify runs it here.`);
  }
  if (a.basis !== null) return factBadge(a, { who, by, make });
  if (a.claimed > 0) {
    return make('signed', `${by} · not checked`,
      `${by}. Your browser trusts ${a.claimed === 1 ? 'one signed step' : a.claimed + ' signed steps'} without running ${a.claimed === 1 ? 'it' : 'them'}. Verify runs ${a.claimed === 1 ? 'it' : 'them'} here.`);
  }
  if (a.pending > 0) {
    return make('pending', 'Waiting for a signed result',
      `Nobody has signed ${a.pending === 1 ? 'a step' : a.pending + ' steps'} behind this yet. Your browser runs ${a.pending === 1 ? 'it' : 'them'} if you act on it.`);
  }
  // From here no answer is taken on trust: each ran here, matched when run again, or came with a proof.
  if (a.proven > 0 && a.verified === 0 && a.executed === 0) {
    return make('proved', who ? `${by} · proved (zk)` : 'Proved (zk)',
      `${a.proven === 1 ? 'A zero-knowledge proof' : a.proven + ' zero-knowledge proofs'} of this result ${a.proven === 1 ? 'was' : 'were'} checked in your browser, without running the steps.`);
  }
  if (a.verified > 0) {
    return make('checked', `${by} · checked in your browser`,
      `Your browser ran ${a.verified === 1 ? 'the signed step' : a.verified + ' signed steps'} again and got the same result${a.proven > 0 ? `; ${a.proven} more came with checked proofs` : ''}.`);
  }
  if (a.executed > 0) {
    return make('ran-here', who ? `${by} · ran in your browser` : 'Ran in your browser',
      `Your browser ran ${a.executed === 1 ? 'this step' : 'these ' + a.executed + ' steps'} itself instead of taking a signed result.`);
  }
  return make(who ? 'signed' : 'unknown', who ? `${by} · not checked` : 'Not yet checked',
    who ? `${by}. Your browser shows the signed result without running it.` : 'Nothing behind this result has run or been signed yet.');
}

const stepsText = (n, what = 'step') => (n === 1 ? `the ${what}` : n > 1 ? `the ${n} ${what}s` : `the ${what}s`);
const shortRef = ref => String(ref).replace(/^cas:sha256-/u, '').slice(0, 12);

/** One fact's badge, from its basis alone (`trustBadge` with a fact's attestation). */
function factBadge(a, { who, by, make }) {
  const steps = a.executed + a.claimed + a.proven + a.verified + a.pending;
  if (a.basis === 'verified' && a.claimed === 0 && a.pending === 0) {
    return make('checked', `${by} · checked in your browser`,
      `Your browser ran ${stepsText(a.verified, 'signed step')} behind this result again and got the same result.`);
  }
  if (a.basis === 'proven' && a.claimed === 0 && a.pending === 0) {
    return make('proved', who ? `${by} · proved (zk)` : 'Proved (zk)',
      `A zero-knowledge proof${a.proofRef ? ` (receipt ${shortRef(a.proofRef)}…)` : ''} of this result was checked in your browser, without running the steps. "Check the proof again" checks it once more now.`);
  }
  if (a.basis === 'executed' && steps === 0) {
    // A plain signed fact: every browser folds it itself, and no step behind it can be run again
    return make('signed', who ? by : 'Signed', `${by}. There is no step behind this result to run again: every browser takes the signed fact as it is.`, { canVerify: false });
  }
  if (a.basis === 'executed' && a.claimed === 0 && a.pending === 0) {
    return make('ran-here', who ? `${by} · ran in your browser` : 'Ran in your browser',
      `Your browser ran ${stepsText(a.executed)} behind this result itself instead of taking a signed result.`);
  }
  if (a.basis === 'pending') {
    return make('pending', 'Waiting for a signed result', 'Nobody has signed a step behind this yet. Your browser runs it if you act on it.');
  }
  return make('signed', `${by} · not checked`,
    `${by}. Your browser trusts ${a.claimed > 1 ? `${a.claimed} signed steps` : 'a signed step'} behind this result without running ${a.claimed > 1 ? 'them' : 'it'}. Verify runs ${a.claimed > 1 ? 'them' : 'it'} here.`);
}

/** Cost counters that tell how far a check got (each `after - before`, null when not counted). */
export const PROGRESS_COUNTERS = Object.freeze(['fetches', 'bytes', 'nodes', 'instantiations', 'executedSteps', 'verifiedSteps', 'overturnedSteps', 'fuel']);

const delta = (before, after) => Object.freeze(Object.fromEntries(PROGRESS_COUNTERS.map(k =>
  [k, Number.isFinite(before?.[k]) && Number.isFinite(after?.[k]) ? after[k] - before[k] : null])));

/**
 * Run a Verify and report real progress: the session's cost counters, read every `intervalMs`
 * while it runs, as differences from the start. `verify()` is the demand view's Verify
 * (`{ session: { verified, overturned }, apps }`) or the session's (`{ verified, overturned }`);
 * `evidence()` (optional) gives the overturns the session reported, read after it ends.
 *
 * Resolves to `{ outcome, verified, overturned, fuel, spent, differences, error }`, where `fuel` is
 * the fuel the check used (the session's answer, else the counters' difference, else null) and `outcome` is
 * `matched` (ran at least one step again, all matched), `overturned`, `nothing` (nothing here was
 * taken on trust), `unavailable` (this browser's session cannot run steps again yet) or `failed`.
 * @param {{ verify?: any, costs?: (...args: any[]) => any, evidence?: (...args: any[]) => any, onProgress?: (...args: any[]) => any, intervalMs?: number, now?: (...args: any[]) => any, setTimer?: (...args: any[]) => any, clearTimer?: (...args: any[]) => any }} [options]
 */
export async function runVerify({ verify, costs = async () => null, evidence = async () => [], onProgress = () => {}, intervalMs = 250,
  now = () => Date.now(), setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = id => clearInterval(id) } = {}) {
  const started = now();
  const before = await costs().catch(() => null);
  let timer = null, last = null;
  const report = async phase => {
    const current = await costs().catch(() => null);
    if (current) last = current;
    onProgress(Object.freeze({ phase, spent: delta(before, last), elapsedMs: now() - started }));
  };
  timer = setTimer(() => { void report('running'); }, intervalMs);
  onProgress(Object.freeze({ phase: 'running', spent: delta(before, before), elapsedMs: 0 }));
  let answer = null, error = null;
  try { answer = await verify(); } catch (e) { error = e; } finally { clearTimer(timer); }
  await report(error ? 'failed' : 'done');
  const spent = delta(before, last);
  if (error) return Object.freeze({ outcome: 'failed', verified: 0, overturned: 0, fuel: spent.fuel, spent, differences: Object.freeze([]), error: String(error?.message ?? error) });
  const session = answer && typeof answer === 'object' && 'session' in answer ? answer.session : answer;
  const apps = Array.isArray(answer?.apps) ? answer.apps : [];
  let verified = count(session?.verified), overturned = count(session?.overturned);
  for (const app of apps) { verified += count(app?.verified); overturned += count(app?.overturned); }
  const fuel = Number.isSafeInteger(session?.fuel) && session.fuel >= 0 ? session.fuel : spent.fuel;
  const differences = overturned > 0 ? Object.freeze((await evidence().catch(() => []) ?? []).filter(e => e?.kind === 'overturn').map(e => Object.freeze({
    claimed: e.claimedOutputRoot ?? null, computed: e.executedOutputRoot ?? null, claimers: Object.freeze([...(e.claimers ?? [])]), topic: e.topic ?? null,
  }))) : Object.freeze([]);
  // A session without Verify ran nothing: say so, never "nothing to check". Nor did one that gave no
  // answer (no target, an empty reply): no counts are no evidence that nothing needed checking.
  const answered = session !== null && typeof session === 'object' && session.unavailable !== true;
  const unavailable = !answered && apps.every(app => !count(app?.verified) && !count(app?.overturned));
  const outcome = overturned > 0 ? 'overturned' : verified > 0 ? 'matched' : unavailable ? 'unavailable' : 'nothing';
  return Object.freeze({ outcome, verified, overturned, fuel, spent, differences, error: null });
}

/** Bytes for people: "0 B", "812 B", "14.2 KB", "1.2 MB". */
export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/**
 * One line for a check in progress: "Fetched 1.2 MB · ran 2 steps · 1.4 s".
 * @param {{ spent?: { bytes?: number, executedSteps?: number, verifiedSteps?: number, fuel?: number }, elapsedMs?: number }} [progress]
 */
export function progressText({ spent = {}, elapsedMs = 0 } = {}) {
  const parts = [];
  if (Number.isFinite(spent.bytes)) parts.push(`fetched ${formatBytes(spent.bytes)}`);
  if (Number.isFinite(spent.executedSteps) || Number.isFinite(spent.verifiedSteps)) {
    parts.push(`ran ${plural(Math.max(spent.executedSteps ?? 0, spent.verifiedSteps ?? 0), 'step')}`);
  }
  if (Number.isFinite(spent.fuel)) parts.push(`${spent.fuel.toLocaleString('en')} fuel`);
  parts.push(`${(elapsedMs / 1000).toFixed(1)} s`);
  const text = parts.join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const shortRoot = ref => (typeof ref === 'string' ? ref.replace(/^cas:sha256-/u, '').slice(0, 8) : '?');

/** What a finished Verify found, in plain words. */
export function verifySummary(run, { signer = null, name = shortKey } = {}) {
  const who = signer || 'its signer';
  const paid = [];
  if (Number.isFinite(run?.fuel) && run.fuel > 0) paid.push(`used ${run.fuel.toLocaleString('en')} fuel`);
  if (Number.isFinite(run?.spent?.bytes)) paid.push(`fetched ${formatBytes(run.spent.bytes)}`);
  const cost = paid.length ? ` (${paid.join(', ')})` : '';
  switch (run?.outcome) {
    case 'matched':
      return `Matches what ${who} signed: your browser ran ${plural(run.verified, 'step')} again${cost} and got the same result.`;
    case 'overturned': {
      const diff = run.differences?.[0];
      const claimed = diff ? ` (signed output ${shortRoot(diff.claimed)}…, yours ${shortRoot(diff.computed)}…)` : '';
      const by = diff?.claimers?.length ? namesText(diff.claimers.map(name)) : who;
      return `Overturned: ${plural(run.overturned, 'step')} of ${run.verified} gave a different result than ${by} signed${claimed}${cost}. Your browser now shows its own result.`;
    }
    case 'unavailable':
      return 'Your browser cannot check this yet: its Chronolog version cannot run signed steps again. The result stays signed, not checked.';
    case 'nothing':
      return 'Nothing to check: your browser already ran every step behind this itself, or took it from a checked proof.';
    default:
      return `The check could not finish${run?.error ? `: ${run.error}` : ''}. Nothing changed.`;
  }
}

/**
 * "Check the proof again": `checkProof()` is the session's (`demand.checkProof(target)`,
 * `{ checked, failed }`, `unavailable` from a stand-in). Resolves to `{ outcome, checked, failed,
 * error }`, `outcome` being `held` (it checked at least one proof and none failed), `failed` (a
 * proof no longer checks: the session dropped it and works the result out another way),
 * `nothing` (no proof behind this here), `unavailable` or `error`.
 */
export async function runCheckProof(checkProof) {
  let answer;
  try { answer = await checkProof(); } catch (e) {
    return Object.freeze({ outcome: 'error', checked: 0, failed: 0, error: String(e?.message ?? e) });
  }
  const checked = count(answer?.checked), failed = count(answer?.failed);
  const outcome = failed > 0 ? 'failed' : checked > 0 ? 'held' : answer?.unavailable === true ? 'unavailable' : 'nothing';
  return Object.freeze({ outcome, checked, failed, error: null });
}

/** What a proof re-check found, in plain words. */
export function checkProofSummary(run) {
  switch (run?.outcome) {
    case 'held':
      return `The proof checks again: your browser checked ${run.checked === 1 ? 'it' : `all ${run.checked}`} once more and ${run.checked === 1 ? 'it holds' : 'they hold'}.`;
    case 'failed':
      return `${run.failed === 1 ? 'A proof' : `${run.failed} proofs`} behind this no longer ${run.failed === 1 ? 'checks' : 'check'}. Your browser dropped ${run.failed === 1 ? 'it' : 'them'} and works the result out another way.`;
    case 'nothing':
      return 'There is no proof behind this result in your browser to check again.';
    case 'unavailable':
      return 'Your browser cannot check proofs again yet: its Chronolog version lacks it. The result stays as it was.';
    default:
      return `The proof check could not finish${run?.error ? `: ${run.error}` : ''}. Nothing changed.`;
  }
}

/**
 * What this browser did, from a cost snapshot (`session.costs()`, or a difference from
 * `costsSince`). Returns the figures and one plain sentence:
 * "You downloaded 1.2 MB; you trusted 14 signed steps and checked 1."
 */
export function explainCosts(costs) {
  const n = key => (Number.isFinite(costs?.[key]) ? costs[key] : null);
  const downloaded = n('bytes') === null && n('checkpointBytes') === null ? null : (n('bytes') ?? 0) + (n('checkpointBytes') ?? 0);
  const figures = Object.freeze({
    downloaded, fetches: n('fetches'), nodes: n('nodes'), programs: n('instantiations'),
    ranHere: n('executedSteps'), trusted: n('trustedSteps'), proved: n('provenSteps'), checked: n('verifiedSteps'),
    overturned: n('overturnedSteps'), waiting: n('pendingSteps'), fuel: n('fuel'),
  });
  const clauses = [];
  clauses.push(downloaded === null ? 'downloads are not counted here yet' : `you downloaded ${formatBytes(downloaded)}`);
  const steps = [];
  if (figures.trusted !== null) steps.push(`trusted ${plural(figures.trusted, 'signed step')}`);
  if (figures.checked !== null) steps.push(`checked ${figures.checked}`);
  if (figures.proved) steps.push(`took ${plural(figures.proved, 'proof')}`);
  if (figures.ranHere) steps.push(`ran ${plural(figures.ranHere, 'step')} yourself`);
  if (steps.length) clauses.push('you ' + (steps.length === 1 ? steps[0] : steps.slice(0, -1).join(', ') + ' and ' + steps.at(-1)));
  else clauses.push('steps are not counted here yet');
  let sentence = clauses.join('; ');
  sentence = sentence.charAt(0).toUpperCase() + sentence.slice(1) + '.';
  if (figures.overturned) sentence += ` ${plural(figures.overturned, 'signed step')} turned out wrong when checked.`;
  if (figures.fuel) sentence += ` Running and checking steps here used ${figures.fuel.toLocaleString('en')} fuel.`;
  return Object.freeze({ figures, sentence });
}

/** One window's line in the panel, from its target's attestation: "3 ran here · 5 trusted (Ada)". */
export function windowWork(attestation, { name = shortKey } = {}) {
  const a = normalizeAttestation(attestation);
  if (!a) return 'Not counted yet';
  const parts = [];
  if (a.executed) parts.push(`${a.executed} ran here`);
  if (a.claimed) parts.push(`${a.claimed} trusted${a.claimers.length ? ` (${namesText(a.claimers.map(name))})` : ''}`);
  if (a.verified) parts.push(`${a.verified} checked`);
  if (a.proven) parts.push(`${a.proven} proved`);
  if (a.overturned) parts.push(`${a.overturned} overturned`);
  if (a.pending) parts.push(`${a.pending} waiting`);
  return parts.length ? parts.join(' · ') : 'Nothing ran or was trusted';
}

const KIND_WORDS = Object.freeze({ file: 'file', dir: 'folder', symlink: 'link' });

/**
 * What a run read, for its provenance: `reads` is the OS run's `result.reads` (each `/mnt/…` path it
 * looked up: `{ kind, contentRef, size, target? }`, or null for a path that was not there), and
 * `readsOver` how many paths it read when there were too many to keep. Returns `{ summary, rows }`,
 * rows `{ path, found, text }` sorted by path.
 */
export function describeReads(reads, { readsOver = null } = {}) {
  if (!reads || typeof reads !== 'object') {
    const summary = Number.isSafeInteger(readsOver) && readsOver > 0
      ? `It read ${plural(readsOver, 'drive path')}, more than the OS keeps a list of.`
      : 'This run kept no list of what it read.';
    return Object.freeze({ summary, rows: Object.freeze([]) });
  }
  const rows = Object.keys(reads).sort().map(path => {
    const e = reads[path];
    if (e === null || typeof e !== 'object') return Object.freeze({ path, found: false, text: 'not there' });
    const kind = KIND_WORDS[e.kind] ?? String(e.kind ?? 'entry');
    const text = e.kind === 'symlink' && typeof e.target === 'string' ? `link to ${e.target}`
      : e.kind === 'file' && Number.isFinite(e.size) ? `${kind}, ${formatBytes(e.size)}` : kind;
    return Object.freeze({ path, found: true, text });
  });
  const found = rows.filter(r => r.found).length, missing = rows.length - found;
  const summary = rows.length === 0 ? 'It read nothing from the drive.'
    : `It read ${plural(found, 'path')} from the drive${missing ? ` and looked for ${missing} that ${missing === 1 ? 'was' : 'were'} not there` : ''}.`;
  return Object.freeze({ summary, rows: Object.freeze(rows) });
}

/**
 * Build reproducibility: the build records of one recipe (same inputs), each `{ author, digest,
 * atMs }`. `mine` names this device's author. Returns `{ state, text }` with state `alone`
 * (one builder), `matches` (every digest equal) or `differs`.
 */
export function buildAgreement(records, { mine = null, name = shortKey } = {}) {
  const list = (Array.isArray(records) ? records : []).filter(r => r && typeof r.digest === 'string' && r.digest);
  if (list.length === 0) return Object.freeze({ state: 'none', text: 'No build yet' });
  const authors = [...new Set(list.map(r => r.author))];
  if (authors.length < 2) return Object.freeze({ state: 'alone', text: `Built once, by ${r0(list, mine, name)}. Nobody else has built it yet.` });
  const digests = new Set(list.map(r => r.digest));
  const others = authors.filter(a => a !== mine).map(name);
  if (digests.size === 1) {
    const text = authors.includes(mine) ? `Your build matches ${namesText(others)}'s bit for bit` : `${namesText(authors.map(name))} built it bit for bit alike`;
    return Object.freeze({ state: 'matches', text: `${text} (SHA-256 ${[...digests][0].slice(0, 12)}…).` });
  }
  const byDigest = [...digests].map(d => `${namesText([...new Set(list.filter(r => r.digest === d).map(r => r.author === mine ? 'you' : name(r.author)))])}: ${d.slice(0, 12)}…`);
  return Object.freeze({ state: 'differs', text: `The builds differ: ${byDigest.join('; ')}.` });
}
const r0 = (list, mine, name) => (list[0].author === mine ? 'you' : name(list[0].author));

const HEX64 = /^[0-9a-f]{64}$/u;
const bareHash = value => {
  const text = typeof value === 'string' ? value.replace(/^cas:sha256-/u, '') : '';
  return HEX64.test(text) ? text : null;
};

/**
 * A build this browser just made, against the build claimed for the same inputs (a Chronolog build
 * key): `{ sha256, claimed, path, claimers }`, as the terminal's compile note reports it
 * (`onBuild`), `claimers` naming who claimed it when the session says. The match is decided here
 * from the two hashes, never from a caller's flag. Returns `{ state, tone, text }`, state `alone`
 * (no claim for these inputs yet), `matches` or `differs`; null without a hash of its own.
 * @param {{ sha256?: any, claimed?: any, path?: any, claimers?: any[] }} [options]
 * @param {{ name?: any }} [options2]
 */
export function buildMatch({ sha256, claimed = null, path = null, claimers = [] } = {}, { name = shortKey } = {}) {
  const mine = bareHash(sha256);
  if (mine === null) return null;
  const theirs = bareHash(claimed);
  const what = path ? `Your build of ${path}` : 'Your build';
  const who = namesText((Array.isArray(claimers) ? claimers : []).map(name)) || 'the build others claimed';
  const whose = who === 'the build others claimed' ? who : `${who}'s`;
  if (theirs === null) {
    return Object.freeze({ state: 'alone', tone: 'neutral', text: `${what} was made in your browser (SHA-256 ${mine.slice(0, 12)}…). Nobody has claimed a build of the same inputs yet.` });
  }
  if (theirs === mine) {
    return Object.freeze({ state: 'matches', tone: 'ok', text: `${what} matches ${whose} bit for bit (SHA-256 ${mine.slice(0, 12)}…).` });
  }
  return Object.freeze({ state: 'differs', tone: 'danger',
    text: `${what} differs from ${whose} for the same inputs (yours ${mine.slice(0, 12)}…, claimed ${theirs.slice(0, 12)}…). Your browser recorded the difference.` });
}

const FACT_ID = /^[0-9a-f]{64}$/u;

/**
 * The fact a result names (an OS run, a journal line, a file's provenance): its \`factId\`, the id
 * history and evidence name, or null when it names none. Never its \`opId\` (the write's id).
 */
export function resultFact(record) {
  const id = record?.factId;
  return typeof id === 'string' && FACT_ID.test(id) ? id : null;
}

/**
 * The moment link for a result (\`formatDeepLink\`'s \`{ at, window?, file? }\`): the fact that made
 * it, the window it showed in and, for a file, its path; null when the result names no fact.
 */
export function resultMoment(record, { window = null } = {}) {
  const at = resultFact(record);
  if (at === null) return null;
  return Object.freeze({ at, ...(window ? { window } : {}), ...(record?.path ? { file: record.path } : {}) });
}
