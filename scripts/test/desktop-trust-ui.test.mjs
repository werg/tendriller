// The Desktop's trust surfaces (trust-ui.mjs) claim no more than what backs them: a result's badge
// reads that result's own fact, never the counts of the topic it lies in, and the words say only
// what the evidence says.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fake } from './helpers/fake.mjs';

const F = 'f'.repeat(64), E = 'e'.repeat(64);
// Counts that, taken for a whole topic, would read "checked in your browser"
const topicCounts = { executed: 3, claimed: 0, proven: 0, verified: 2, overturned: 0, pending: 0, claimers: [] };

test("a result's badge reads its own fact, never its topic's counts: a run that names no fact is signed, not checked", async () => {
  const { createDesktopTrust } = await import('../../docs/tutorial/templates/desktop/trust-ui.mjs');
  const asked = [];
  const demand = {
    attestation: async target => { asked.push(target); return topicCounts; },
    factAttestation: async id => (id === F ? { ...topicCounts, executed: 0, verified: 1, basis: /** @type {const} */ ('verified'), factId: F } : null),
  };
  const trust = createDesktopTrust({ session: () => null, demand: fake(demand), doc: fake({}) });
  const plain = await trust.runBadge({ signer: 'Ada' });
  assert.deepEqual([plain.state, plain.text], ['signed', 'Signed by Ada · not checked'],
    "a run that names no fact is not marked by its topic's other steps");
  assert.deepEqual(asked, [], 'no topic counts are read for one result');
  const checked = await trust.runBadge({ signer: 'Ada', factId: F });
  assert.deepEqual([checked.state, checked.text], ['checked', 'Signed by Ada · checked in your browser'], "a run's own checked fact reads checked");
  const unfolded = await trust.runBadge({ signer: 'Ada', factId: E });
  assert.equal(unfolded.state, 'signed', 'a fact this session did not fold is signed, not checked');
  const broken = createDesktopTrust({ session: () => null, doc: fake({}), demand: fake({ ...demand, factAttestation: () => { throw new Error('gone'); } }) });
  assert.equal((await broken.runBadge({ signer: 'Ada', factId: F })).state, 'signed', 'a failed read is no evidence');
  assert.equal((await trust.runBadge({ signer: 'Ada', mine: true })).state, 'ran-here', 'this tab ran its own run');
  assert.deepEqual(asked, []);
});

test("a cell's badge names the run's signer from its key and says whether the output is what the run printed", async () => {
  const { createDesktopTrust } = await import('../../docs/tutorial/templates/desktop/trust-ui.mjs');
  const ADA = 'a'.repeat(64);
  const demand = { factAttestation: async id => (id === F ? { executed: 0, claimed: 0, proven: 0, verified: 1, overturned: 0, pending: 0, claimers: [], basis: /** @type {const} */ ('verified'), factId: F } : null) };
  const trust = createDesktopTrust({ session: () => null, demand: fake(demand), doc: fake({}) });
  const matches = await trust.runBadge({ signerKey: ADA, output: 'matches' });
  assert.match(matches.text, /^Signed by Nimble Tiger aa · output matches their run$/u, "the signer is named from the run's key");
  assert.equal(matches.state, 'signed');
  const differs = await trust.runBadge({ signerKey: ADA, factId: F, output: 'differs' });
  assert.deepEqual([differs.state, differs.tone], ['differs', 'danger'], 'a forged output is flagged, whatever the run itself checked');
  assert.match(differs.text, /^Output differs from Nimble Tiger aa's run$/u);
  assert.equal(differs.canVerify, false, 'running the run again would not vouch for this output');
  const checked = await trust.runBadge({ signerKey: ADA, factId: F, output: 'matches' });
  assert.match(checked.text, /checked in your browser · output matches$/u);
  const earlier = await trust.runBadge({ signer: 'Ada', output: 'earlier' });
  assert.equal(earlier.text, 'Signed by Ada · output of an earlier version');
  assert.equal((await trust.runBadge({ mine: true, output: 'matches' })).text, 'Ran in your browser', 'a run this tab made needs no comparison words');
  assert.equal((await trust.runBadge({ signer: 'Ada' })).text, 'Signed by Ada · not checked', 'no comparison leaves the badge as it was');
});

test('the trust words say only what is known: a direct drive entry may be an old command, and not everything ran here', async () => {
  const { COACH_TEXT, madeByText } = await import('../../docs/tutorial/templates/desktop/trust-ui.mjs');
  assert.doesNotMatch(madeByText({ source: 'direct' }), /not a shell command/u, 'a direct entry may be a command older than the kept runs');
  assert.match(madeByText({ source: 'direct' }), /or a command older than the runs the OS keeps/u);
  assert.match(madeByText({ source: 'unknown' }), /^unknown/u);
  assert.doesNotMatch(COACH_TEXT, /everything here ran|proof/iu, 'the coach mark does not say everything ran in this browser');
  assert.match(COACH_TEXT, /ran, trusted and checked/u);
});
