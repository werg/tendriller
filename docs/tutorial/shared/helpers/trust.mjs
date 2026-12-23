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

/**
 * How a result is known (`TRUST_STATES`).
 * @typedef {'overturned' | 'checking' | 'pending' | 'preview' | 'signed' | 'ran-here' | 'checked' | 'proved' | 'unknown'} TrustState
 */
/** @typedef {'neutral' | 'ok' | 'info' | 'violet' | 'warn' | 'danger'} TrustTone */
/** @typedef {'overturned' | 'pending' | 'claimed' | 'proven' | 'verified' | 'executed'} FactBasis */
/**
 * Attestation counts as `normalizeAttestation` reads them; `basis` and `proofRef` on one fact's only.
 * @typedef {{
 *   readonly executed: number, readonly claimed: number, readonly proven: number, readonly verified: number,
 *   readonly overturned: number, readonly pending: number, readonly claimers: readonly string[],
 *   readonly basis: FactBasis | null, readonly proofRef: string | null,
 * }} Attestation
 */
/**
 * @typedef {{
 *   readonly state: TrustState, readonly tone: TrustTone, readonly text: string, readonly detail: string,
 *   readonly signers: string, readonly canVerify: boolean, readonly canCheckProof: boolean,
 * }} TrustBadge
 */
/** A display name for a key. @typedef {(key: string) => string} KeyName */

/** The badge states, strongest warning first. */
export const TRUST_STATES = Object.freeze(['overturned', 'checking', 'pending', 'preview', 'signed', 'ran-here', 'checked', 'proved', 'unknown']);

/**
 * Each state's design-system tone (`badge(text, tone)`).
 * @type {Readonly<Record<TrustState, TrustTone>>}
 */
export const TRUST_TONES = Object.freeze({
  overturned: 'danger', checking: 'info', pending: 'warn', preview: 'neutral', signed: 'neutral',
  'ran-here': 'ok', checked: 'ok', proved: 'violet', unknown: 'neutral',
});

const count = (/** @type {unknown} */ value) => (Number.isSafeInteger(value) && /** @type {number} */ (value) > 0 ? /** @type {number} */ (value) : 0);
/** A fact's basis (Chronolog's `DerivationStep['basis']`, weakest first in the fact's own order). */
export const FACT_BASES = Object.freeze(/** @type {const} */ (['overturned', 'pending', 'claimed', 'proven', 'verified', 'executed']));
const shortKey = (/** @type {unknown} */ key) => (typeof key === 'string' && /^[0-9a-f]{16,}$/u.test(key) ? key.slice(0, 8) + '…' : String(key ?? ''));

/**
 * The attestation counts, every one a non-negative integer, and the claimers as a sorted list.
 * @param {unknown} value
 * @returns {Readonly<Attestation> | null}
 */
export function normalizeAttestation(value) {
  if (!value || typeof value !== 'object') return null;
  const raw = /** @type {Readonly<Record<string, unknown>>} */ (value);
  return Object.freeze({
    executed: count(raw.executed), claimed: count(raw.claimed), proven: count(raw.proven),
    verified: count(raw.verified), overturned: count(raw.overturned), pending: count(raw.pending),
    claimers: Object.freeze([...new Set((Array.isArray(raw.claimers) ? raw.claimers : []).filter(c => typeof c === 'string' && c))].map(String).sort()),
    // One fact's attestation names its basis; a topic's counts have none
    basis: FACT_BASES.includes(/** @type {FactBasis} */ (raw.basis)) ? /** @type {FactBasis} */ (raw.basis) : null,
    proofRef: typeof raw.proofRef === 'string' && raw.proofRef ? raw.proofRef : null,
  });
}

/**
 * "Ada", "Ada and Bo", "Ada and 2 others".
 * @param {readonly unknown[]} names
 * @returns {string}
 */
export function namesText(names) {
  const list = /** @type {string[]} */ ([...new Set(names.filter(Boolean))]);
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
 *
 * @param {{ signer?: unknown, signerKey?: string | null, mine?: boolean, attestation?: unknown, checking?: boolean, preview?: boolean }} [result]
 * @param {{ name?: KeyName }} [options]
 * @returns {TrustBadge}
 */
export function trustBadge({ signer = null, signerKey = null, mine = false, attestation = null, checking = false, preview = false } = {}, { name = shortKey } = {}) {
  const a = normalizeAttestation(attestation);
  const who = signer ? String(signer) : '';
  const claimers = a ? a.claimers.filter(c => c !== signerKey).map(name).filter(n => n && n !== who) : [];
  const signers = namesText([who, ...claimers]);
  const by = signers ? `Signed by ${signers}` : 'Signed';
  const make = (/** @type {TrustState} */ state, /** @type {string} */ text, /** @type {string} */ detail, /** @type {Partial<TrustBadge>} */ extra = {}) => Object.freeze({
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

const stepsText = (/** @type {number} */ n, what = 'step') => (n === 1 ? `the ${what}` : n > 1 ? `the ${n} ${what}s` : `the ${what}s`);
const shortRef = (/** @type {unknown} */ ref) => String(ref).replace(/^cas:sha256-/u, '').slice(0, 12);

/**
 * One fact's badge, from its basis alone (`trustBadge` with a fact's attestation).
 * @param {Attestation} a
 * @param {{ who: string, by: string, make: (state: TrustState, text: string, detail: string, extra?: Partial<TrustBadge>) => TrustBadge }} badge
 */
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

/** A session's cost counters (`session.costs()`). @typedef {Readonly<Record<string, unknown>>} CostSnapshot */
/** The counters a check moved, null where not counted. @typedef {Readonly<Record<string, number | null>>} Spent */

/**
 * @param {CostSnapshot | null} before
 * @param {CostSnapshot | null} after
 * @returns {Spent}
 */
const delta = (before, after) => Object.freeze(Object.fromEntries(PROGRESS_COUNTERS.map(k =>
  [k, Number.isFinite(before?.[k]) && Number.isFinite(after?.[k]) ? /** @type {number} */ (/** @type {CostSnapshot} */ (after)[k]) - /** @type {number} */ (/** @type {CostSnapshot} */ (before)[k]) : null])));

/** @typedef {{ readonly phase: 'running' | 'done' | 'failed', readonly spent: Spent, readonly elapsedMs: number }} VerifyProgress */
/** The counts one Verify answered. @typedef {{ readonly verified?: unknown, readonly overturned?: unknown, readonly fuel?: unknown, readonly unavailable?: unknown }} VerifyCounts */
/** An overturn the session reported. @typedef {{ readonly kind?: string, readonly claimedOutputRoot?: string, readonly executedOutputRoot?: string, readonly claimers?: readonly string[], readonly topic?: string }} OverturnEvidence */
/** @typedef {{ readonly claimed: string | null, readonly computed: string | null, readonly claimers: readonly string[], readonly topic: string | null }} Difference */
/**
 * What `runVerify` resolves to.
 * @typedef {{
 *   readonly outcome: 'matched' | 'overturned' | 'nothing' | 'unavailable' | 'failed',
 *   readonly verified: number, readonly overturned: number, readonly fuel: number | null,
 *   readonly spent: Spent, readonly differences: readonly Difference[], readonly error: string | null,
 * }} VerifyRun
 */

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
 * @param {{
 *   verify: () => unknown,
 *   costs?: () => Promise<CostSnapshot | null>,
 *   evidence?: () => Promise<readonly (OverturnEvidence | null | undefined)[] | null | undefined>,
 *   onProgress?: (progress: VerifyProgress) => unknown,
 *   intervalMs?: number,
 *   now?: () => number,
 *   setTimer?: (tick: () => void, ms: number) => unknown,
 *   clearTimer?: (timer: unknown) => unknown,
 * }} options the timer is whatever `setTimer` answered.
 * @returns {Promise<VerifyRun>}
 */
export async function runVerify({ verify, costs = async () => null, evidence = async () => [], onProgress = () => {}, intervalMs = 250,
  now = () => Date.now(), setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = id => clearInterval(/** @type {ReturnType<typeof setInterval>} what the default `setTimer` answered */ (id)) } = /** @type {{ verify: () => unknown }} */ ({})) {
  const started = now();
  const before = await costs().catch(() => null);
  let timer = null;
  /** @type {CostSnapshot | null} */
  let last = null;
  const report = async (/** @type {VerifyProgress['phase']} */ phase) => {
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
  if (error) return Object.freeze({ outcome: 'failed', verified: 0, overturned: 0, fuel: spent.fuel, spent, differences: Object.freeze([]), error: String(/** @type {{ message?: unknown }} */ (error).message ?? error) });
  const session = /** @type {VerifyCounts | null | undefined} */ (answer && typeof answer === 'object' && 'session' in answer ? answer.session : answer);
  const listed = /** @type {{ apps?: unknown } | null | undefined} */ (answer)?.apps;
  const apps = Array.isArray(listed) ? /** @type {(VerifyCounts | null | undefined)[]} */ (listed) : [];
  let verified = count(session?.verified), overturned = count(session?.overturned);
  for (const app of apps) { verified += count(app?.verified); overturned += count(app?.overturned); }
  const answeredFuel = /** @type {number} */ (session?.fuel);
  const fuel = Number.isSafeInteger(answeredFuel) && answeredFuel >= 0 ? answeredFuel : spent.fuel;
  const differences = overturned > 0 ? Object.freeze((await evidence().catch(() => []) ?? []).filter(/** @returns {e is OverturnEvidence} */ e => e?.kind === 'overturn').map(e => Object.freeze({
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
export function formatBytes(/** @type {number | null | undefined} */ n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '?';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

const plural = (/** @type {number} */ n, /** @type {string} */ one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/**
 * One line for a check in progress: "Fetched 1.2 MB · ran 2 steps · 1.4 s".
 * @param {{ spent?: Partial<Spent>, elapsedMs?: number }} [progress]
 */
export function progressText({ spent = {}, elapsedMs = 0 } = {}) {
  const parts = [];
  if (Number.isFinite(spent.bytes)) parts.push(`fetched ${formatBytes(spent.bytes)}`);
  if (Number.isFinite(spent.executedSteps) || Number.isFinite(spent.verifiedSteps)) {
    parts.push(`ran ${plural(Math.max(spent.executedSteps ?? 0, spent.verifiedSteps ?? 0), 'step')}`);
  }
  if (typeof spent.fuel === 'number' && Number.isFinite(spent.fuel)) parts.push(`${spent.fuel.toLocaleString('en')} fuel`);
  parts.push(`${(elapsedMs / 1000).toFixed(1)} s`);
  const text = parts.join(' · ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const shortRoot = (/** @type {unknown} */ ref) => (typeof ref === 'string' ? ref.replace(/^cas:sha256-/u, '').slice(0, 8) : '?');

/**
 * What a finished Verify found, in plain words.
 * @param {Partial<VerifyRun> | null | undefined} run
 * @param {{ signer?: string | null, name?: KeyName }} [options]
 */
export function verifySummary(run, { signer = null, name = shortKey } = {}) {
  const who = signer || 'its signer';
  const paid = [];
  const fuel = run?.fuel;
  if (typeof fuel === 'number' && Number.isFinite(fuel) && fuel > 0) paid.push(`used ${fuel.toLocaleString('en')} fuel`);
  const bytes = run?.spent?.bytes;
  if (Number.isFinite(bytes)) paid.push(`fetched ${formatBytes(bytes)}`);
  const cost = paid.length ? ` (${paid.join(', ')})` : '';
  switch (run?.outcome) {
    case 'matched':
      return `Matches what ${who} signed: your browser ran ${plural(run.verified ?? 0, 'step')} again${cost} and got the same result.`;
    case 'overturned': {
      const diff = run.differences?.[0];
      const claimed = diff ? ` (signed output ${shortRoot(diff.claimed)}…, yours ${shortRoot(diff.computed)}…)` : '';
      const by = diff?.claimers?.length ? namesText(diff.claimers.map(name)) : who;
      return `Overturned: ${plural(run.overturned ?? 0, 'step')} of ${run.verified} gave a different result than ${by} signed${claimed}${cost}. Your browser now shows its own result.`;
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
 *
 * @typedef {{ readonly outcome: 'held' | 'failed' | 'nothing' | 'unavailable' | 'error', readonly checked: number, readonly failed: number, readonly error: string | null }} ProofCheck
 * @param {() => Promise<{ readonly checked?: unknown, readonly failed?: unknown, readonly unavailable?: unknown } | null | undefined>} checkProof
 * @returns {Promise<ProofCheck>}
 */
export async function runCheckProof(checkProof) {
  let answer;
  try { answer = await checkProof(); } catch (e) {
    return Object.freeze({ outcome: 'error', checked: 0, failed: 0, error: String(/** @type {{ message?: unknown } | null | undefined} */ (e)?.message ?? e) });
  }
  const checked = count(answer?.checked), failed = count(answer?.failed);
  const outcome = failed > 0 ? 'failed' : checked > 0 ? 'held' : answer?.unavailable === true ? 'unavailable' : 'nothing';
  return Object.freeze({ outcome, checked, failed, error: null });
}

/** What a proof re-check found, in plain words. */
export function checkProofSummary(/** @type {Partial<ProofCheck> | null | undefined} */ run) {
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
 * @param {CostSnapshot | null | undefined} costs
 */
export function explainCosts(costs) {
  const n = (/** @type {string} */ key) => (Number.isFinite(costs?.[key]) ? /** @type {number} */ (/** @type {CostSnapshot} */ (costs)[key]) : null);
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

/**
 * One window's line in the panel, from its target's attestation: "3 ran here · 5 trusted (Ada)".
 * @param {unknown} attestation
 * @param {{ name?: KeyName }} [options]
 */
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

/** @type {Readonly<Record<string, string>>} */
const KIND_WORDS = Object.freeze({ file: 'file', dir: 'folder', symlink: 'link' });

/**
 * What a run read, for its provenance: `reads` is the OS run's `result.reads` (each `/mnt/…` path it
 * looked up: `{ kind, contentRef, size, target? }`, or null for a path that was not there), and
 * `readsOver` how many paths it read when there were too many to keep, or true when they were too many to count. Returns `{ summary, rows }`,
 * rows `{ path, found, text }` sorted by path.
 * @typedef {{ readonly kind?: string, readonly size?: number, readonly target?: string }} ReadEntry
 * @param {Readonly<Record<string, ReadEntry | null>> | null | undefined} reads
 * @param {{ readsOver?: number | true | null }} [options]
 * @returns {{ readonly summary: string, readonly rows: readonly { readonly path: string, readonly found: boolean, readonly text: string }[] }}
 */
export function describeReads(reads, { readsOver = null } = {}) {
  if (!reads || typeof reads !== 'object') {
    const summary = typeof readsOver === 'number' && Number.isSafeInteger(readsOver) && readsOver > 0
      ? `It read ${plural(readsOver, 'drive path')}, more than the OS keeps a list of.`
      : readsOver === true ? 'It read more drive paths than the OS counts or keeps a list of.'
      : 'This run kept no list of what it read.';
    return Object.freeze({ summary, rows: Object.freeze([]) });
  }
  const rows = Object.keys(reads).sort().map(path => {
    const e = reads[path];
    if (e === null || typeof e !== 'object') return Object.freeze({ path, found: false, text: 'not there' });
    const kind = KIND_WORDS[e.kind ?? ''] ?? String(e.kind ?? 'entry');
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
 * @typedef {{ readonly author: string, readonly digest: string, readonly atMs?: number }} BuildRecord
 * @param {readonly (BuildRecord | null | undefined)[] | null | undefined} records
 * @param {{ mine?: string | null, name?: KeyName }} [options]
 */
export function buildAgreement(records, { mine = null, name = shortKey } = {}) {
  const list = /** @type {BuildRecord[]} */ ((Array.isArray(records) ? records : []).filter(r => r && typeof r.digest === 'string' && r.digest));
  if (list.length === 0) return Object.freeze({ state: 'none', text: 'No build yet' });
  const authors = [...new Set(list.map(r => r.author))];
  if (authors.length < 2) return Object.freeze({ state: 'alone', text: `Built once, by ${r0(list, mine, name)}. Nobody else has built it yet.` });
  const digests = new Set(list.map(r => r.digest));
  const others = authors.filter(a => a !== mine).map(name);
  if (digests.size === 1) {
    const text = authors.includes(/** @type {string} */ (mine)) ? `Your build matches ${namesText(others)}'s bit for bit` : `${namesText(authors.map(name))} built it bit for bit alike`;
    return Object.freeze({ state: 'matches', text: `${text} (SHA-256 ${[...digests][0].slice(0, 12)}…).` });
  }
  const byDigest = [...digests].map(d => `${namesText([...new Set(list.filter(r => r.digest === d).map(r => r.author === mine ? 'you' : name(r.author)))])}: ${d.slice(0, 12)}…`);
  return Object.freeze({ state: 'differs', text: `The builds differ: ${byDigest.join('; ')}.` });
}
const r0 = (/** @type {BuildRecord[]} */ list, /** @type {string | null} */ mine, /** @type {KeyName} */ name) => (list[0].author === mine ? 'you' : name(list[0].author));

const HEX64 = /^[0-9a-f]{64}$/u;
const bareHash = (/** @type {unknown} */ value) => {
  const text = typeof value === 'string' ? value.replace(/^cas:sha256-/u, '') : '';
  return HEX64.test(text) ? text : null;
};

/**
 * A build this browser just made, against the build claimed for the same inputs (a Chronolog build
 * key): `{ sha256, claimed, path, claimers }`, as the terminal's compile note reports it
 * (`onBuild`), `claimers` naming who claimed it when the session says. The match is decided here
 * from the two hashes, never from a caller's flag. Returns `{ state, tone, text }`, state `alone`
 * (no claim for these inputs yet), `matches` or `differs`; null without a hash of its own.
 * @param {{ sha256?: unknown, claimed?: unknown, path?: string | null, claimers?: readonly string[] }} [options]
 * @param {{ name?: KeyName }} [options2]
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

/** A result that may name its fact. @typedef {{ readonly factId?: unknown, readonly opId?: unknown, readonly path?: string }} ResultRecord */

/**
 * The fact a result names (an OS run, a journal line, a file's provenance): its \`factId\`, the id
 * history and evidence name, or null when it names none. Never its \`opId\` (the write's id).
 */
export function resultFact(/** @type {ResultRecord | null | undefined} */ record) {
  const id = record?.factId;
  return typeof id === 'string' && FACT_ID.test(id) ? id : null;
}

/**
 * The moment link for a result (\`formatDeepLink\`'s \`{ at, window?, file? }\`): the fact that made
 * it, the window it showed in and, for a file, its path; null when the result names no fact.
 */
export function resultMoment(/** @type {ResultRecord | null | undefined} */ record, { window = /** @type {string | null} */ (null) } = {}) {
  const at = resultFact(record);
  if (at === null) return null;
  return Object.freeze({ at, ...(window ? { window } : {}), ...(record?.path ? { file: record.path } : {}) });
}
