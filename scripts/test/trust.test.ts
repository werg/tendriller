import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgreement, buildMatch, checkProofSummary, namesText, runCheckProof, runVerify, trustBadge, verifySummary } from '../../docs/tutorial/shared/helpers/trust.ts';
import type { OverturnEvidence } from '../../docs/tutorial/shared/helpers/trust.ts';

const ADA = 'a'.repeat(64), BO = 'b'.repeat(64), CY = 'c'.repeat(64);
const names: Record<string, string> = { [ADA]: 'Ada', [BO]: 'Bo', [CY]: 'Cy' };
const name = (key: string): string => names[key] ?? key.slice(0, 8);
const att = (counts: Record<string, unknown> = {}) => ({ executed: 0, claimed: 0, proven: 0, verified: 0, overturned: 0, claimers: [] as string[], ...counts });
const badge = (evidence: unknown, extra?: Record<string, unknown>) => trustBadge(evidence as Parameters<typeof trustBadge>[0], { name, ...extra });
/** One fact's attestation as `demand.factAttestation` gives it (counts from its steps, and its basis). */
const fact = (basis: string, counts: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  ({ ...att(counts), pending: 0, ...counts, basis, factId: 'f'.repeat(64), domain: 'os', ...extra });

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
  const cases: [unknown, string, string, boolean][] = [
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
  assert.equal(badge({ signer: 'Ada', attestation: { basis: 'overturned', steps: [] } }).state, 'overturned', 'an overturned basis shows without counts');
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
  assert.equal((await runCheckProof(async () => ({ checked: '3' as unknown as number, failed: 0 }))).outcome, 'nothing', 'malformed counts are no check');
});

/** A session whose counters move as a check runs, read by a timer the test drives. */
function fakeRun({ answer, fail = false, evidence = [], start = {} }: { answer?: unknown; fail?: boolean; evidence?: readonly (OverturnEvidence | null | undefined)[]; start?: Record<string, number> } = {}) {
  let costs = { fetches: 10, bytes: 1000, executedSteps: 4, verifiedSteps: 0, overturnedSteps: 0, instantiations: 1, nodes: 3, ...start };
  let tick: (() => void) | null = null, clock = 0;
  const progress: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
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
    async step(change: Record<string, number>, ms: number) { costs = { ...costs, ...change }; clock += ms; tick?.(); await new Promise(r => setTimeout(r, 0)); },
    finish: () => release(),
  };
}

test('an overturned check says what differed and who signed it; a failed or unavailable one claims nothing', async () => {
  const evidence = [{ kind: 'dispute', topic: 'procs' }, { kind: 'overturn', topic: 'procs', claimedOutputRoot: 'cas:sha256-' + '1'.repeat(64), executedOutputRoot: 'cas:sha256-' + '2'.repeat(64), claimers: [BO] }];
  const bad = fakeRun({ answer: { verified: 2, overturned: 1 }, evidence });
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

test('a Verify that got no answer is unavailable, never "nothing to check"', async () => {
  for (const answer of [undefined, null, { session: null, apps: [] }, { session: undefined, apps: [{ verified: 0 }] }]) {
    const run = fakeRun({ answer });
    run.finish();
    assert.equal((await run.run).outcome, 'unavailable', 'no answer is no evidence that nothing needed checking: ' + JSON.stringify(answer));
  }
  const none = fakeRun({ answer: { verified: 0, overturned: 0 } });
  none.finish();
  assert.equal((await none.run).outcome, 'nothing', 'a session that answered with nothing to run again says so');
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
  assert.deepEqual(buildMatch({ sha256: mine, claimed: 'cas:sha256-' + mine }, { name })?.state, 'matches', 'a content ref names the same bytes');
  assert.equal(buildMatch({ sha256: mine, claimed: mine }, { name })?.text, `Your build matches the build others claimed bit for bit (SHA-256 ${mine.slice(0, 12)}…).`);
  assert.deepEqual(buildMatch({ sha256: mine, claimed: other, path: 'hello', claimers: [ADA, BO], matches: true } as Parameters<typeof buildMatch>[0], { name }),
    { state: 'differs', tone: 'danger', text: `Your build of hello differs from Ada and Bo's for the same inputs (yours ${mine.slice(0, 12)}…, claimed ${other.slice(0, 12)}…). Your browser recorded the difference.` },
    'a caller saying it matches does not make it match');
  assert.equal(buildMatch({ sha256: mine, claimed: null }, { name })?.state, 'alone');
  assert.equal(buildMatch({ sha256: mine, claimed: 'not-a-hash', matches: true } as Parameters<typeof buildMatch>[0], { name })?.state, 'alone', 'a malformed claim is no claim');
  assert.equal(buildMatch({ sha256: 'short' }), null);
});
