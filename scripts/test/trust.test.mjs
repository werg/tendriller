import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgreement, buildMatch, checkProofSummary, describeReads, explainCosts, formatBytes, namesText, progressText, resultFact, resultMoment, runCheckProof, runVerify, trustBadge, TRUST_STATES, TRUST_TONES, verifySummary, windowWork } from '../../docs/tutorial/shared/helpers/trust.mjs';

const ADA = 'a'.repeat(64), BO = 'b'.repeat(64), CY = 'c'.repeat(64);
const names = { [ADA]: 'Ada', [BO]: 'Bo', [CY]: 'Cy' };
const name = key => names[key] ?? key.slice(0, 8);
const att = (counts = {}) => ({ executed: 0, claimed: 0, proven: 0, verified: 0, overturned: 0, claimers: [], ...counts });
const badge = (evidence, extra) => trustBadge(evidence, { name, ...extra });
/** One fact's attestation as `demand.factAttestation` gives it (counts from its steps, and its basis). */
const fact = (basis, counts = {}, extra = {}) => ({ ...att(counts), pending: 0, ...counts, basis, factId: 'f'.repeat(64), domain: 'os', ...extra });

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

test("one fact's badge follows its own basis, not the rest of its topic", () => {
  const cases = [
    [{ signer: 'Ada', signerKey: ADA, attestation: fact('claimed', { claimed: 1, claimers: [ADA, BO] }) }, 'signed', 'Signed by Ada and Bo · not checked', true],
    [{ signer: 'Ada', attestation: fact('verified', { verified: 2 }) }, 'checked', 'Signed by Ada · checked in your browser', true],
    [{ signer: 'Ada', attestation: fact('proven', { proven: 1 }, { proofRef: 'cas:sha256-' + '7'.repeat(64) }) }, 'proved', 'Signed by Ada · proved (zk)', false],
    [{ signer: 'Ada', attestation: fact('executed', { executed: 1 }) }, 'ran-here', 'Signed by Ada · ran in your browser', true],
    [{ signer: 'Ada', attestation: fact('pending', { pending: 1 }) }, 'pending', 'Waiting for a signed result', true],
    [{ signer: 'Ada', attestation: fact('overturned', { overturned: 1, verified: 1, claimers: [BO] }) }, 'overturned', 'Overturned · your browser got a different result', true],
    [{ signer: 'Ada', attestation: fact('executed') }, 'signed', 'Signed by Ada', false],
    // Upstream's own shape (steps, no counts) reads by its basis too
    [{ signer: 'Ada', attestation: { factId: 'f', basis: 'verified', claimers: [], steps: [{ drvHash: 'd', basis: 'verified', claimers: [] }] } }, 'checked', 'Signed by Ada · checked in your browser', true],
  ];
  for (const [evidence, state, text, canVerify] of cases) {
    const b = badge(evidence);
    assert.deepEqual([b.state, b.text, b.canVerify], [state, text, canVerify], JSON.stringify(evidence));
  }
  assert.match(badge({ signer: 'Ada', attestation: fact('proven', { proven: 1 }, { proofRef: 'cas:sha256-' + '7'.repeat(64) }) }).detail, /receipt 777777777777…/u);
  assert.equal(badge({ signer: 'Ada', attestation: fact('proven', { proven: 1 }) }).canCheckProof, true, 'a proved fact offers "Check the proof again"');
  // The nearest cases: a verified step beside a trusted one is the fact's basis `claimed`, not checked
  assert.equal(badge({ signer: 'Ada', attestation: fact('claimed', { verified: 3, claimed: 1 }) }).state, 'signed');
  assert.equal(badge({ signer: 'Ada', attestation: fact('claimed', { proven: 3, claimed: 1 }) }).state, 'signed');
  assert.equal(badge({ signer: 'Ada', attestation: fact('bogus', { verified: 1 }) }).state, 'checked', 'an unknown basis is no basis: the counts decide');
  assert.equal(badge({ signer: 'Ada', attestation: fact('bogus', { claimed: 1, verified: 1 }) }).state, 'signed');
});

test('"Check the proof again" says whether the proof still holds, and never claims it held when one failed or none was checked', async () => {
  const held = await runCheckProof(async () => ({ checked: 2, failed: 0 }));
  assert.deepEqual([held.outcome, held.checked], ['held', 2]);
  assert.equal(checkProofSummary(held), 'The proof checks again: your browser checked all 2 once more and they hold.');
  assert.equal(checkProofSummary(await runCheckProof(async () => ({ checked: 1, failed: 0 }))), 'The proof checks again: your browser checked it once more and it holds.');
  const failed = await runCheckProof(async () => ({ checked: 2, failed: 1 }));
  assert.equal(failed.outcome, 'failed');
  assert.equal(checkProofSummary(failed), 'A proof behind this no longer checks. Your browser dropped it and works the result out another way.');
  assert.equal((await runCheckProof(async () => ({ checked: 0, failed: 0 }))).outcome, 'nothing');
  assert.equal((await runCheckProof(async () => ({ checked: 0, failed: 0, unavailable: true }))).outcome, 'unavailable');
  const broken = await runCheckProof(async () => { throw new Error('PROOF_FETCH'); });
  assert.equal(checkProofSummary(broken), 'The proof check could not finish: PROOF_FETCH. Nothing changed.');
  assert.equal((await runCheckProof(async () => ({ checked: '3', failed: 0 }))).outcome, 'nothing', 'malformed counts are no check');
});

/** A session whose counters move as a check runs, read by a timer the test drives. */
function fakeRun(/** @type {any} */ { answer, fail = false, evidence = [], start = {} } = {}) {
  let costs = { fetches: 10, bytes: 1000, executedSteps: 4, verifiedSteps: 0, overturnedSteps: 0, instantiations: 1, nodes: 3, ...start };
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
  const sim = fakeRun(/** @type {any} */ ({ answer: { session: { verified: 3, overturned: 0 }, apps: [] } }));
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
  assert.equal(done.fuel, null, 'no fuel counted, none claimed');
  assert.equal(verifySummary(done, { signer: 'Ada' }), 'Matches what Ada signed: your browser ran 3 steps again (fetched 512.0 KB) and got the same result.');
});

test("Verify shows the fuel the check used: the counters' while it runs, the session's answer when done", async () => {
  const sim = fakeRun(/** @type {any} */ ({ answer: { verified: 1, overturned: 0, fuel: 48_200 }, start: { fuel: 0 } }));
  await new Promise(r => setTimeout(r, 0));
  await sim.step({ fuel: 30_000, bytes: 3048, verifiedSteps: 1 }, 300);
  assert.equal(progressText(sim.progress.at(-1)), 'Fetched 2.0 KB · ran 1 step · 30,000 fuel · 0.3 s');
  sim.finish();
  const done = await sim.run;
  assert.deepEqual([done.outcome, done.fuel, done.spent.fuel], ['matched', 48_200, 30_000]);
  assert.equal(verifySummary(done, { signer: 'Ada' }), 'Matches what Ada signed: your browser ran 1 step again (used 48,200 fuel, fetched 2.0 KB) and got the same result.');
  const counted = fakeRun(/** @type {any} */ ({ answer: { verified: 1, overturned: 0 }, start: { fuel: 0 } }));
  await new Promise(r => setTimeout(r, 0));
  await counted.step({ fuel: 700 }, 100);
  counted.finish();
  assert.equal((await counted.run).fuel, 700, "without the session's figure, the counters' difference");
});

test('an overturned check says what differed and who signed it; a failed or unavailable one claims nothing', async () => {
  const evidence = [{ kind: 'dispute', topic: 'procs' }, { kind: 'overturn', topic: 'procs', claimedOutputRoot: 'cas:sha256-' + '1'.repeat(64), executedOutputRoot: 'cas:sha256-' + '2'.repeat(64), claimers: [BO] }];
  const bad = fakeRun(/** @type {any} */ ({ answer: { verified: 2, overturned: 1 }, evidence }));
  bad.finish();
  const overturned = await bad.run;
  assert.equal(overturned.outcome, 'overturned');
  assert.deepEqual(overturned.differences, [{ claimed: 'cas:sha256-' + '1'.repeat(64), computed: 'cas:sha256-' + '2'.repeat(64), claimers: [BO], topic: 'procs' }]);
  assert.equal(verifySummary(overturned, { name }), 'Overturned: 1 step of 2 gave a different result than Bo signed (signed output 11111111…, yours 22222222…) (fetched 0 B). Your browser now shows its own result.');

  const failing = fakeRun({ fail: true });
  failing.finish();
  const failed = await failing.run;
  assert.deepEqual([failed.outcome, failed.verified, failed.error], ['failed', 0, 'MISSING_CONTENT']);
  assert.equal(verifySummary(failed), 'The check could not finish: MISSING_CONTENT. Nothing changed.');

  const standIn = fakeRun(/** @type {any} */ ({ answer: { session: { verified: 0, overturned: 0, unavailable: true }, apps: [] } }));
  standIn.finish();
  assert.equal((await standIn.run).outcome, 'unavailable', 'a session that cannot re-run says so, never "nothing to check"');
  const none = fakeRun(/** @type {any} */ ({ answer: { session: { verified: 0, overturned: 0 }, apps: [] } }));
  none.finish();
  assert.equal((await none.run).outcome, 'nothing');
  const appOnly = fakeRun(/** @type {any} */ ({ answer: { session: { verified: 0, overturned: 0, unavailable: true }, apps: [{ verified: 1, overturned: 0 }] } }));
  appOnly.finish();
  assert.equal((await appOnly.run).outcome, 'matched', "an app's own replay counts when the session has no Verify");
});

test('a Verify that got no answer is unavailable, never "nothing to check"', async () => {
  for (const answer of [undefined, null, { session: null, apps: [] }, { session: undefined, apps: [{ verified: 0 }] }]) {
    const run = fakeRun(/** @type {any} */ ({ answer }));
    run.finish();
    assert.equal((await run.run).outcome, 'unavailable', 'no answer is no evidence that nothing needed checking: ' + JSON.stringify(answer));
  }
  const none = fakeRun(/** @type {any} */ ({ answer: { verified: 0, overturned: 0 } }));
  none.finish();
  assert.equal((await none.run).outcome, 'nothing', 'a session that answered with nothing to run again says so');
});

test('the costs panel adds downloads and names steps by how they were known', () => {
  const { figures, sentence } = explainCosts({ bytes: 1_000_000, checkpointBytes: 258_291, fetches: 7, nodes: 40, instantiations: 2,
    executedSteps: 0, trustedSteps: 14, provenSteps: 0, verifiedSteps: 1, overturnedSteps: 0, pendingSteps: 3 });
  assert.equal(figures.downloaded, 1_258_291);
  assert.deepEqual([figures.programs, figures.trusted, figures.checked, figures.waiting], [2, 14, 1, 3]);
  assert.equal(sentence, 'You downloaded 1.2 MB; you trusted 14 signed steps and checked 1.');
  assert.equal(explainCosts({ bytes: 512, trustedSteps: 1, verifiedSteps: 0, provenSteps: 2, executedSteps: 3, overturnedSteps: 1 }).sentence,
    'You downloaded 512 B; you trusted 1 signed step, checked 0, took 2 proofs and ran 3 steps yourself. 1 signed step turned out wrong when checked.');
  assert.equal(explainCosts({ bytes: 512, trustedSteps: 2, verifiedSteps: 1, fuel: 1_250_000 }).sentence,
    'You downloaded 512 B; you trusted 2 signed steps and checked 1. Running and checking steps here used 1,250,000 fuel.');
  assert.equal(explainCosts({ bytes: 2048, fetches: 1 }).sentence, 'You downloaded 2.0 KB; steps are not counted here yet.', 'a stand-in session counts no steps: it says so');
  assert.equal(explainCosts(null).sentence, 'Downloads are not counted here yet; steps are not counted here yet.');
  assert.equal(explainCosts({ bytes: null, checkpointBytes: 100 }).figures.downloaded, 100);
  assert.deepEqual([formatBytes(0), formatBytes(1023), formatBytes(1536), formatBytes(5 * 1024 ** 3), formatBytes(-1)], ['0 B', '1023 B', '1.5 KB', '5.00 GB', '?']);
  assert.equal(windowWork(att({ executed: 3, claimed: 5, claimers: [ADA], verified: 1 }), { name }), '3 ran here · 5 trusted (Ada) · 1 checked');
  assert.equal(windowWork(att(), { name }), 'Nothing ran or was trusted');
  assert.equal(windowWork(null), 'Not counted yet');
});

test('what a run read lists each path it looked up, a missing one as not there', () => {
  const reads = { '/mnt/shared/hello.c': { kind: 'file', contentRef: 'cas:sha256-' + '1'.repeat(64), size: 1536 }, '/mnt/shared': { kind: 'dir', contentRef: null, size: 0 },
    '/mnt/shared/hello.h': null, '/mnt/shared/cur': { kind: 'symlink', contentRef: null, size: 0, target: 'hello.c' } };
  const { summary, rows } = describeReads(reads);
  assert.equal(summary, 'It read 3 paths from the drive and looked for 1 that was not there.');
  assert.deepEqual(rows.map(r => [r.path, r.found, r.text]), [
    ['/mnt/shared', true, 'folder'], ['/mnt/shared/cur', true, 'link to hello.c'], ['/mnt/shared/hello.c', true, 'file, 1.5 KB'], ['/mnt/shared/hello.h', false, 'not there']]);
  assert.deepEqual(describeReads(null, { readsOver: 70 }), { summary: 'It read 70 drive paths, more than the OS keeps a list of.', rows: [] });
  assert.equal(describeReads(undefined).summary, 'This run kept no list of what it read.');
  assert.equal(describeReads({}).summary, 'It read nothing from the drive.');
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
  assert.deepEqual(buildMatch(/** @type {any} */ ({ sha256: mine, claimed: other, path: 'hello', claimers: [ADA, BO], matches: true }), { name }),
    { state: 'differs', tone: 'danger', text: `Your build of hello differs from Ada and Bo's for the same inputs (yours ${mine.slice(0, 12)}…, claimed ${other.slice(0, 12)}…). Your browser recorded the difference.` },
    'a caller saying it matches does not make it match');
  assert.equal(buildMatch({ sha256: mine, claimed: null }, { name }).state, 'alone');
  assert.equal(buildMatch(/** @type {any} */ ({ sha256: mine, claimed: 'not-a-hash', matches: true }), { name }).state, 'alone', 'a malformed claim is no claim');
  assert.equal(buildMatch({ sha256: 'short' }), null);
});

test("a result's moment and evidence name its fact, never its write's id, and a result without a fact links nowhere", () => {
  const factId = 'f'.repeat(64), opId = 'a'.repeat(64);
  assert.deepEqual(resultMoment({ opId, factId, path: '/shared/notes.txt' }, { window: 'w1' }), { at: factId, window: 'w1', file: '/shared/notes.txt' });
  assert.deepEqual(resultMoment({ opId, factId }), { at: factId });
  assert.equal(resultFact({ opId, factId }), factId);
  assert.equal(resultMoment({ opId }), null, 'a direct save names only its write: no moment link');
  assert.equal(resultFact({ opId }), null);
  assert.equal(resultMoment({ factId: 'F'.repeat(64) }), null, 'a malformed id is no fact');
  assert.equal(resultMoment(null), null);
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
  'a build matches only by equal hashes': (_make, mod) => mod.buildMatch({ sha256: '9'.repeat(64), claimed: '8'.repeat(64), matches: true })?.state === 'differs',
  'malformed counts are no evidence': make => make({ signer: 'Ada', attestation: { verified: 1.5 } }).state === 'signed',
  'a fact is checked only with basis verified': make => make({ signer: 'Ada', attestation: fact('claimed', { claimed: 1, verified: 2 }) }).state !== 'checked'
    && make({ signer: 'Ada', attestation: fact('executed', { executed: 1 }) }).state !== 'checked',
  'a fact is proved only with basis proven': make => make({ signer: 'Ada', attestation: fact('executed', { executed: 1 }) }).state !== 'proved'
    && make({ signer: 'Ada', attestation: fact('claimed', { claimed: 1, proven: 1 }) }).state !== 'proved',
  "an overturned fact's basis always shows": make => make({ signer: 'Ada', attestation: { basis: 'overturned', steps: [] } }).state === 'overturned',
  "a moment names the fact, never the write": (_make, mod) => mod.resultMoment({ opId: 'a'.repeat(64) }) === null
    && mod.resultMoment({ opId: 'a'.repeat(64), factId: 'f'.repeat(64) })?.at === 'f'.repeat(64),
  'a proof re-check holds only when none failed': async (_make, mod) => (await mod.runCheckProof(async () => ({ checked: 2, failed: 1 }))).outcome === 'failed'
    && (await mod.runCheckProof(async () => ({ checked: 0, failed: 0 }))).outcome !== 'held',
};
const MUTANTS = [
  ['  if (a.claimed > 0) {', '  if (false) {', 'claimed answers keep a result unchecked'],
  ['  if (a.claimed > 0) {', '  if (a.claimed > 0 && a.proven === 0) {', 'a proof beside a trusted claim is not proved'],
  ['  if (a.verified > 0) {', '  if (a.verified > 0 || a.executed > 0) {', 'checked needs an answer run again here'],
  ['  if (a.proven > 0 && a.verified === 0 && a.executed === 0) {', '  if (a.verified + a.proven > 0 && a.executed === 0) {', 'proved needs a proof'],
  ["  if (a && (a.overturned > 0 || a.basis === 'overturned')) {", "  if (a && (a.overturned > 0 || a.basis === 'overturned') && a.proven === 0) {", 'an overturn always shows'],
  ["  if (a && (a.overturned > 0 || a.basis === 'overturned')) {", '  if (a && a.overturned > 0) {', "an overturned fact's basis always shows"],
  ["  if (a.basis === 'verified' && a.claimed === 0 && a.pending === 0) {", "  if (a.basis === 'verified' || a.verified > 0) {", 'a fact is checked only with basis verified'],
  ["  if (a.basis === 'proven' && a.claimed === 0 && a.pending === 0) {", "  if (a.basis === 'proven' || a.basis === 'executed') {", 'a fact is proved only with basis proven'],
  ["  if (a.basis === 'proven' && a.claimed === 0 && a.pending === 0) {", "  if (a.basis === 'proven' || a.proven > 0) {", 'a fact is proved only with basis proven'],
  ["  const outcome = failed > 0 ? 'failed' : checked > 0 ? 'held'", "  const outcome = checked > 0 ? 'held' : failed > 0 ? 'failed'", 'a proof re-check holds only when none failed'],
  ['  if (preview) {', '  if (preview && !a) {', "a preview is only its author's assertion"],
  ['  if (theirs === mine) {', '  if (theirs === mine || theirs !== null) {', 'a build matches only by equal hashes'],
  ['  const id = record?.factId;', '  const id = record?.factId ?? record?.opId;', 'a moment names the fact, never the write'],
  ['  const id = record?.factId;', '  const id = record?.opId;', 'a moment names the fact, never the write'],
  ['const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);', 'const count = value => (value > 0 ? value : 0);', 'malformed counts are no evidence'],
];

test('every trust guard holds, and each guard mutation is caught by its designated assertion', async () => {
  const failing = async mod => {
    const out = [];
    for (const [label, holds] of Object.entries(GUARDS)) if (!(await holds(evidence => mod.trustBadge(evidence, { name }), mod))) out.push(label);
    return out;
  };
  assert.deepEqual(await failing({ trustBadge, buildMatch, runCheckProof, resultMoment }), [], 'the module as shipped keeps every guard');
  const source = await (await import('node:fs/promises')).readFile(SOURCE, 'utf8');
  for (const [from, to, designated] of MUTANTS) {
    assert.equal(source.split(from).length - 1, 1, `the mutation site occurs once: ${from}`);
    const mutant = await import('data:text/javascript,' + encodeURIComponent(source.replace(from, to)));
    const caught = await failing(mutant);
    assert.ok(caught.includes(designated), `"${designated}" catches: ${to.trim()} (caught: ${caught.join(', ') || 'nothing'})`);
  }
});
