import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgreement, buildMatch, explainCosts, formatBytes, namesText, progressText, runVerify, trustBadge, TRUST_STATES, TRUST_TONES, verifySummary, windowWork } from '../../docs/tutorial/shared/helpers/trust.mjs';

const ADA = 'a'.repeat(64), BO = 'b'.repeat(64), CY = 'c'.repeat(64);
const names = { [ADA]: 'Ada', [BO]: 'Bo', [CY]: 'Cy' };
const name = key => names[key] ?? key.slice(0, 8);
const att = (counts = {}) => ({ executed: 0, claimed: 0, proven: 0, verified: 0, overturned: 0, claimers: [], ...counts });
const badge = (evidence, extra) => trustBadge(evidence, { name, ...extra });

test('each way of knowing a result has its own plain badge', () => {
  const cases = [
    [{ signer: 'Ada', attestation: att({ claimed: 1, claimers: [ADA] }) }, 'signed', 'Signed by Ada · not checked', 'neutral'],
    [{ signer: 'Ada', attestation: att({ claimed: 2, claimers: [ADA, BO, CY] }) }, 'signed', 'Signed by Ada and 2 others · not checked', 'neutral'],
    [{ signer: 'ada', signerKey: ADA, attestation: att({ claimed: 1, claimers: [ADA] }) }, 'signed', 'Signed by ada · not checked', 'neutral'],
    [{ signer: 'ada', signerKey: ADA, attestation: att({ claimed: 1, claimers: [ADA, BO] }) }, 'signed', 'Signed by ada and Bo · not checked', 'neutral'],
    [{ signer: 'Ada', attestation: att({ verified: 1 }) }, 'checked', 'Signed by Ada · checked in your browser', 'ok'],
    [{ signer: 'Ada', attestation: att({ proven: 1 }) }, 'proved', 'Signed by Ada · proved (zk)', 'violet'],
    [{ attestation: att({ proven: 3 }) }, 'proved', 'Proved (zk)', 'violet'],
    [{ signer: 'Ada', attestation: att({ executed: 2 }) }, 'ran-here', 'Signed by Ada · ran in your browser', 'ok'],
    [{ signer: 'Ada', attestation: att({ verified: 1, overturned: 1, claimers: [ADA] }) }, 'overturned', 'Overturned · your browser got a different result', 'danger'],
    [{ signer: 'Ada', attestation: att({ pending: 1 }) }, 'pending', 'Waiting for a signed result', 'warn'],
    [{ signer: 'Ada', mine: true, attestation: att({ executed: 1 }) }, 'ran-here', 'Ran in your browser', 'ok'],
    [{ signer: 'Ada', attestation: null }, 'signed', 'Signed by Ada · not checked', 'neutral'],
    [{ attestation: null }, 'unknown', 'Not yet checked', 'neutral'],
    [{ signer: 'Ada', attestation: att() }, 'signed', 'Signed by Ada · not checked', 'neutral'],
    [{ signer: 'Ada', checking: true, attestation: att({ claimed: 1 }) }, 'checking', 'Checking in your browser…', 'info'],
    [{ signer: 'Ada', preview: true, attestation: att({ verified: 2 }) }, 'preview', "Ada's preview · not checked", 'neutral'],
    [{ signer: 'Ada', mine: true, preview: true }, 'preview', 'Your preview', 'neutral'],
  ];
  for (const [evidence, state, text, tone] of cases) {
    const b = badge(evidence);
    assert.deepEqual([b.state, b.text, b.tone], [state, text, tone], JSON.stringify(evidence));
    assert.ok(TRUST_STATES.includes(b.state));
    assert.equal(TRUST_TONES[b.state], b.tone);
    assert.equal(typeof b.detail, 'string');
  }
});

test('a badge never says checked or proved while any answer is still taken on trust, and an overturn always shows', () => {
  // The nearest cases to "checked": one claim still trusted beside a checked one.
  const mixed = badge({ signer: 'Ada', attestation: att({ verified: 4, claimed: 1, claimers: [ADA] }) });
  assert.equal(mixed.state, 'signed', 'one trusted answer keeps the result unchecked');
  assert.notEqual(badge({ signer: 'Ada', attestation: att({ proven: 2, claimed: 1, claimers: [ADA] }) }).state, 'proved', 'a proof beside a trusted claim is not proved');
  assert.equal(badge({ signer: 'Ada', attestation: att({ proven: 1, verified: 1 }) }).state, 'checked', 'a proof and a check together read as checked');
  assert.equal(badge({ signer: 'Ada', attestation: att({ claimed: 0, verified: 0, proven: 0 }) }).state, 'signed', 'no evidence is not checked');
  assert.equal(badge({ signer: 'Ada', attestation: att({ proven: 1, overturned: 1 }) }).state, 'overturned', 'an overturn wins over a proof');
  assert.equal(badge({ signer: 'Ada', mine: true, attestation: att({ overturned: 1 }) }).state, 'overturned', 'and over having signed it');
  // Malformed counts never become evidence.
  assert.equal(badge({ signer: 'Ada', attestation: { verified: -1, proven: 1.5, claimed: 'x' } }).state, 'signed');
  assert.equal(badge({ signer: 'Ada', attestation: { verified: '3' } }).state, 'signed');
});

test('Verify is offered for others\' unchecked results, not for my own, a proof, or a check running now', () => {
  assert.equal(badge({ signer: 'Ada', attestation: att({ claimed: 1 }) }).canVerify, true);
  assert.equal(badge({ signer: 'Ada', mine: true }).canVerify, false);
  assert.equal(badge({ signer: 'Ada', attestation: att({ proven: 1 }) }).canVerify, false);
  assert.equal(badge({ signer: 'Ada', attestation: att({ proven: 1 }) }).canCheckProof, true);
  assert.equal(badge({ signer: 'Ada', checking: true }).canVerify, false);
  assert.equal(namesText(['Ada']), 'Ada');
  assert.equal(namesText(['Ada', 'Bo', 'Ada']), 'Ada and Bo');
});

/** A session whose counters move as a check runs, read by a timer the test drives. */
function fakeRun({ answer, fail = false, evidence = [] } = {}) {
  let costs = { fetches: 10, bytes: 1000, executedSteps: 4, verifiedSteps: 0, overturnedSteps: 0, instantiations: 1, nodes: 3 };
  let tick = null, clock = 0;
  const progress = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = runVerify({
    verify: async () => { await gate; if (fail) throw new Error('MISSING_CONTENT'); return answer; },
    costs: async () => ({ ...costs }),
    evidence: async () => evidence,
    onProgress: p => progress.push(p),
    now: () => clock,
    setTimer: fn => { tick = fn; return 1; },
    clearTimer: () => { tick = null; },
  });
  return {
    run, progress,
    async step(change, ms) { costs = { ...costs, ...change }; clock += ms; tick?.(); await new Promise(r => setTimeout(r, 0)); },
    finish: () => release(),
  };
}

test('Verify reports real progress from the counters, then what it found', async () => {
  const sim = fakeRun({ answer: { session: { verified: 3, overturned: 0 }, apps: [] } });
  await new Promise(r => setTimeout(r, 0));
  await sim.step({ fetches: 12, bytes: 1000 + 512 * 1024, executedSteps: 5, verifiedSteps: 1 }, 400);
  const mid = sim.progress.at(-1);
  assert.equal(mid.phase, 'running');
  assert.deepEqual([mid.spent.fetches, mid.spent.bytes, mid.spent.verifiedSteps, mid.spent.fuel], [2, 512 * 1024, 1, null], 'progress is the difference from the start; uncounted fuel stays null');
  assert.equal(progressText(mid), 'Fetched 512.0 KB · ran 1 step · 0.4 s');
  await sim.step({ verifiedSteps: 3, executedSteps: 7 }, 600);
  sim.finish();
  const done = await sim.run;
  assert.equal(done.outcome, 'matched');
  assert.deepEqual([done.verified, done.overturned, done.spent.verifiedSteps, done.spent.bytes], [3, 0, 3, 512 * 1024]);
  assert.equal(sim.progress.at(-1).phase, 'done');
  assert.equal(verifySummary(done, { signer: 'Ada' }), 'Matches what Ada signed: your browser ran 3 steps again and fetched 512.0 KB and got the same result.');
});

test('an overturned check says what differed and who signed it; a failed or unavailable one claims nothing', async () => {
  const evidence = [{ kind: 'dispute', topic: 'procs' }, { kind: 'overturn', topic: 'procs', claimedOutputRoot: 'cas:sha256-' + '1'.repeat(64), executedOutputRoot: 'cas:sha256-' + '2'.repeat(64), claimers: [BO] }];
  const bad = fakeRun({ answer: { verified: 2, overturned: 1 }, evidence });
  bad.finish();
  const overturned = await bad.run;
  assert.equal(overturned.outcome, 'overturned');
  assert.deepEqual(overturned.differences, [{ claimed: 'cas:sha256-' + '1'.repeat(64), computed: 'cas:sha256-' + '2'.repeat(64), claimers: [BO], topic: 'procs' }]);
  assert.equal(verifySummary(overturned, { name }), 'Overturned: 1 step of 2 gave a different result than Bo signed (signed output 11111111…, yours 22222222…). Your browser now shows its own result.');

  const failing = fakeRun({ fail: true });
  failing.finish();
  const failed = await failing.run;
  assert.deepEqual([failed.outcome, failed.verified, failed.error], ['failed', 0, 'MISSING_CONTENT']);
  assert.equal(verifySummary(failed), 'The check could not finish: MISSING_CONTENT. Nothing changed.');

  const standIn = fakeRun({ answer: { session: { verified: 0, overturned: 0, unavailable: true }, apps: [] } });
  standIn.finish();
  assert.equal((await standIn.run).outcome, 'unavailable', 'a session that cannot re-run says so, never "nothing to check"');
  const none = fakeRun({ answer: { session: { verified: 0, overturned: 0 }, apps: [] } });
  none.finish();
  assert.equal((await none.run).outcome, 'nothing');
  const appOnly = fakeRun({ answer: { session: { verified: 0, overturned: 0, unavailable: true }, apps: [{ verified: 1, overturned: 0 }] } });
  appOnly.finish();
  assert.equal((await appOnly.run).outcome, 'matched', "an app's own replay counts when the session has no Verify");
});

test('the costs panel adds downloads and names steps by how they were known', () => {
  const { figures, sentence } = explainCosts({ bytes: 1_000_000, checkpointBytes: 258_291, fetches: 7, nodes: 40, instantiations: 2,
    executedSteps: 0, trustedSteps: 14, provenSteps: 0, verifiedSteps: 1, overturnedSteps: 0, pendingSteps: 3 });
  assert.equal(figures.downloaded, 1_258_291);
  assert.deepEqual([figures.programs, figures.trusted, figures.checked, figures.waiting], [2, 14, 1, 3]);
  assert.equal(sentence, 'You downloaded 1.2 MB; you trusted 14 signed steps and checked 1.');
  assert.equal(explainCosts({ bytes: 512, trustedSteps: 1, verifiedSteps: 0, provenSteps: 2, executedSteps: 3, overturnedSteps: 1 }).sentence,
    'You downloaded 512 B; you trusted 1 signed step, checked 0, took 2 proofs and ran 3 steps yourself. 1 signed step turned out wrong when checked.');
  assert.equal(explainCosts({ bytes: 2048, fetches: 1 }).sentence, 'You downloaded 2.0 KB; steps are not counted here yet.', 'a stand-in session counts no steps: it says so');
  assert.equal(explainCosts(null).sentence, 'Downloads are not counted here yet; steps are not counted here yet.');
  assert.equal(explainCosts({ bytes: null, checkpointBytes: 100 }).figures.downloaded, 100);
  assert.deepEqual([formatBytes(0), formatBytes(1023), formatBytes(1536), formatBytes(5 * 1024 ** 3), formatBytes(-1)], ['0 B', '1023 B', '1.5 KB', '5.00 GB', '?']);
  assert.equal(windowWork(att({ executed: 3, claimed: 5, claimers: [ADA], verified: 1 }), { name }), '3 ran here · 5 trusted (Ada) · 1 checked');
  assert.equal(windowWork(att(), { name }), 'Nothing ran or was trusted');
  assert.equal(windowWork(null), 'Not counted yet');
});

test('builds of one recipe agree bit for bit, differ, or have one builder', () => {
  const d1 = '9'.repeat(64), d2 = '8'.repeat(64);
  assert.deepEqual(buildAgreement([{ author: BO, digest: d1 }, { author: ADA, digest: d1 }], { mine: BO, name }),
    { state: 'matches', text: `Your build matches Ada's bit for bit (SHA-256 ${d1.slice(0, 12)}…).` });
  assert.equal(buildAgreement([{ author: BO, digest: d1 }, { author: ADA, digest: d2 }], { mine: BO, name }).text,
    `The builds differ: you: ${d1.slice(0, 12)}…; Ada: ${d2.slice(0, 12)}….`);
  assert.equal(buildAgreement([{ author: ADA, digest: d1 }, { author: ADA, digest: d1 }], { mine: BO, name }).state, 'alone', 'one builder twice is not a second device');
  assert.equal(buildAgreement([{ author: ADA, digest: d1 }, { author: CY, digest: d1 }], { mine: BO, name }).text, `Ada and Cy built it bit for bit alike (SHA-256 ${d1.slice(0, 12)}…).`);
  assert.equal(buildAgreement([], {}).state, 'none');
});

test("a compile matches a claimed build only when the two hashes are equal, whatever the caller's flag says", () => {
  const mine = '9'.repeat(64), other = '8'.repeat(64);
  assert.deepEqual(buildMatch({ sha256: mine, claimed: mine, path: 'hello', claimers: [ADA] }, { name }),
    { state: 'matches', tone: 'ok', text: `Your build of hello matches Ada's bit for bit (SHA-256 ${mine.slice(0, 12)}…).` });
  assert.deepEqual(buildMatch({ sha256: mine, claimed: 'cas:sha256-' + mine }, { name }).state, 'matches', 'a content ref names the same bytes');
  assert.equal(buildMatch({ sha256: mine, claimed: mine }, { name }).text, `Your build matches the build others claimed bit for bit (SHA-256 ${mine.slice(0, 12)}…).`);
  assert.deepEqual(buildMatch({ sha256: mine, claimed: other, path: 'hello', claimers: [ADA, BO], matches: true }, { name }),
    { state: 'differs', tone: 'danger', text: `Your build of hello differs from Ada and Bo's for the same inputs (yours ${mine.slice(0, 12)}…, claimed ${other.slice(0, 12)}…). Your browser recorded the difference.` },
    'a caller saying it matches does not make it match');
  assert.equal(buildMatch({ sha256: mine, claimed: null }, { name }).state, 'alone');
  assert.equal(buildMatch({ sha256: mine, claimed: 'not-a-hash', matches: true }, { name }).state, 'alone', 'a malformed claim is no claim');
  assert.equal(buildMatch({ sha256: 'short' }), null);
});

// Guard mutations: each changes one guard in trust.mjs, and its designated assertion must fail.
// They run here, on the module's own source, since this repository has no mutation runner.
const SOURCE = new URL('../../docs/tutorial/shared/helpers/trust.mjs', import.meta.url);
const GUARDS = {
  'claimed answers keep a result unchecked': make => make({ signer: 'Ada', attestation: att({ verified: 4, claimed: 1 }) }).state !== 'checked',
  'a proof beside a trusted claim is not proved': make => make({ signer: 'Ada', attestation: att({ proven: 2, claimed: 1 }) }).state !== 'proved',
  'checked needs an answer run again here': make => make({ signer: 'Ada', attestation: att({ executed: 1 }) }).state !== 'checked',
  'proved needs a proof': make => make({ signer: 'Ada', attestation: att({ verified: 1 }) }).state !== 'proved',
  'an overturn always shows': make => make({ signer: 'Ada', attestation: att({ proven: 1, overturned: 1 }) }).state === 'overturned',
  "a preview is only its author's assertion": make => make({ signer: 'Ada', preview: true, attestation: att({ verified: 1, proven: 1 }) }).state === 'preview',
  'a build matches only by equal hashes': (make, mod) => mod.buildMatch({ sha256: '9'.repeat(64), claimed: '8'.repeat(64), matches: true })?.state === 'differs',
  'malformed counts are no evidence': make => make({ signer: 'Ada', attestation: { verified: 1.5 } }).state === 'signed',
};
const MUTANTS = [
  ['  if (a.claimed > 0) {', '  if (false) {', 'claimed answers keep a result unchecked'],
  ['  if (a.claimed > 0) {', '  if (a.claimed > 0 && a.proven === 0) {', 'a proof beside a trusted claim is not proved'],
  ['  if (a.verified > 0) {', '  if (a.verified > 0 || a.executed > 0) {', 'checked needs an answer run again here'],
  ['  if (a.proven > 0 && a.verified === 0 && a.executed === 0) {', '  if (a.verified + a.proven > 0 && a.executed === 0) {', 'proved needs a proof'],
  ['  if (a && a.overturned > 0) {', '  if (a && a.overturned > 0 && a.proven === 0) {', 'an overturn always shows'],
  ['  if (preview) {', '  if (preview && !a) {', "a preview is only its author's assertion"],
  ['  if (theirs === mine) {', '  if (theirs === mine || theirs !== null) {', 'a build matches only by equal hashes'],
  ['const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);', 'const count = value => (value > 0 ? value : 0);', 'malformed counts are no evidence'],
];

test('every trust guard holds, and each guard mutation is caught by its designated assertion', async () => {
  const failing = mod => Object.entries(GUARDS).filter(([, holds]) => !holds(evidence => mod.trustBadge(evidence, { name }), mod)).map(([label]) => label);
  assert.deepEqual(failing({ trustBadge, buildMatch }), [], 'the module as shipped keeps every guard');
  const source = await (await import('node:fs/promises')).readFile(SOURCE, 'utf8');
  for (const [from, to, designated] of MUTANTS) {
    assert.equal(source.split(from).length - 1, 1, `the mutation site occurs once: ${from}`);
    const mutant = await import('data:text/javascript,' + encodeURIComponent(source.replace(from, to)));
    const caught = failing(mutant);
    assert.ok(caught.includes(designated), `"${designated}" catches: ${to.trim()} (caught: ${caught.join(', ') || 'nothing'})`);
  }
});
