// What a page says while it opens (docs/tutorial/shared/helpers/opening-watch.ts): whatever fails or
// stalls on the way in is said in plain words with a way to go on, and kept with the page's errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { codeOfFailure, createOpeningWatch, failureWords, type OpeningCard } from '../../docs/tutorial/shared/helpers/opening-watch.ts';

const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function watching(options: { slowMs?: number; stuckMs?: number } = {}) {
  const cards: OpeningCard[] = [], kept: string[] = [];
  let again = 0;
  const watch = createOpeningWatch({ show: card => { cards.push(card); }, report: (error, context) => { kept.push(`${context} ${error.code}: ${error.message}`); }, again: () => { again++; }, slowMs: 20, stuckMs: 50, ...options });
  return { watch, cards, kept, last: () => cards.at(-1)!, again: () => again };
}

test('every question of the way in that gets no answer is said, with what it was for and a way to go on', () => {
  for (const step of ['page', 'attest', 'selfAdmit', 'genesisOf', 'boot', 'keys', 'lockboxPresence', 'pullAfter', 'getContent']) {
    const { watch, last, kept, again } = watching();
    watch.step('access', 'Unlocking…', 'Checking access…');
    watch.service({ step, state: 'slow', waitedMs: 4_000 });
    assert.match(last().trouble!, /slow to answer \(.+\)/u, step);
    assert.deepEqual(kept, [], 'a slow answer is no error');
    watch.service({ step, state: 'failed', waitedMs: 36_000, code: 'host_timeout' });
    assert.match(last().trouble!, /did not answer.+asked for: .+goes on trying/u, step);
    assert.equal(last().action?.label, 'Try again');
    last().action!.run();
    assert.equal(again(), 1);
    assert.equal(kept.length, 1);
    assert.match(kept[0]!, new RegExp(`^opening:access host_timeout: .+\\(${step}, 36 s\\)$`, 'u'));
    watch.service({ step, state: 'answered', waitedMs: 40_000 });
    assert.equal(last().trouble, undefined, 'once it answers, nothing is wrong any more');
    watch.done();
  }
});

test('a step that stalls without a word is said, then kept once; the next step starts clean', async () => {
  const { watch, last, kept } = watching();
  watch.step('access', 'Unlocking…', 'Checking access…');
  assert.equal(last().trouble, undefined);
  await later(30);
  assert.match(last().trouble!, /longer than usual/u);
  watch.step('access', 'Unlocking…', 'Checking access again…');
  assert.match(last().trouble!, /longer than usual/u, 'other words for the same step do not start it over');
  await later(40);
  assert.match(last().trouble!, /has not finished/u);
  assert.equal(last().action?.label, 'Try again');
  assert.deepEqual(kept.map(k => k.split(':')[1]), ['access opening_stalled']);
  watch.step('release', 'Unlocking…', 'Opening the app…');
  assert.deepEqual([last().trouble, last().action], [undefined, undefined]);
  watch.done();
  await later(70);
  assert.equal(kept.length, 1, 'an open page says nothing more');
});

test('a wait for a person takes any time', async () => {
  const { watch, last, kept } = watching();
  watch.step('access:waits', 'Waiting for access…', 'One of your devices lets this browser in.', { waits: true });
  await later(80);
  assert.equal(last().trouble, undefined);
  assert.deepEqual(kept, []);
  watch.done();
});

test('what ends the way in stays, with a way to go on', () => {
  const { watch, last, kept } = watching();
  watch.step('release', 'Unlocking…', 'Opening the app…');
  watch.failed(Object.assign(new Error('nope'), { code: 'private_content_mismatch' }));
  const card = last();
  assert.deepEqual([card.heading, card.detail, card.action?.label, card.final], ['This page could not open', 'A file of this page did not arrive whole.', 'Try again', true]);
  watch.step('access', 'Unlocking…', 'Late news');
  watch.service({ step: 'keys', state: 'slow', waitedMs: 4_000 });
  assert.equal(last(), card);
  assert.deepEqual(kept, ['opening:release private_content_mismatch: A file of this page did not arrive whole.']);
});

test('no message repeats what an error said: it could hold an address, a key or a name', () => {
  const secret = 'ab'.repeat(32);
  for (const error of [
    new Error(`GET https://page.example/s/${secret}/ failed for ada@example.test`),
    Object.assign(new Error(`LOG_SERVICE_UNREACHABLE: 502 <html>${secret}</html>`)),
    Object.assign(new Error('x'), { code: `token=${secret}` }),
    Object.assign(new Error('x'), { code: secret + secret }),
    // Shaped like a key, a token or an id, as a code
    Object.assign(new Error('x'), { code: secret }), Object.assign(new Error('x'), { code: 'abcdef'.repeat(8) }),
    Object.assign(new Error('x'), { code: 'abab_Xy7-Qw9ZrT4_kLm2Pq8Vn5' }), new Error(`epoch_${secret}`),
    `Bearer ${secret}`, null, undefined, 7,
  ]) {
    const { watch, cards, kept } = watching();
    watch.step('access', 'Unlocking…', 'Checking access…');
    watch.trouble(error);
    watch.failed(error);
    const said = JSON.stringify([cards, kept]);
    assert.doesNotMatch(said, /abab|abcdef|ada@|example\.test/u);
    assert.ok(failureWords(error).length > 10);
    watch.done();
  }
  assert.equal(codeOfFailure(new Error('LOG_SERVICE_TIMEOUT: keys was silent')), 'LOG_SERVICE_TIMEOUT');
  assert.equal(codeOfFailure(new Error('Page of Ada: gone')), null);
  for (const code of ['http_503', 'host_timeout', 'QuotaExceededError', 'TypeError', 'private_content_mismatch', 'EPOCH_ROTATION_REQUIRED']) assert.equal(codeOfFailure({ code }), code);
});

test('an answer of the host ends the host’s trouble, not another one', () => {
  const { watch, last } = watching();
  watch.step('access', 'Unlocking…', 'Checking access…');
  watch.service({ step: 'keys', state: 'slow', waitedMs: 4_000 });
  watch.trouble(Object.assign(new Error('x'), { code: 'WORKER_LOAD_FAILED' }));
  assert.match(last().trouble!, /did not load/u);
  watch.service({ step: 'keys', state: 'answered', waitedMs: 5_000 });
  assert.match(last().trouble!, /did not load/u);
  watch.step('release', 'Unlocking…', 'Opening the app…');
  watch.service({ step: 'getContent', state: 'slow', waitedMs: 4_000 });
  watch.trouble(Object.assign(new Error('x'), { code: 'host_timeout' }));
  watch.service({ step: 'getContent', state: 'answered', waitedMs: 5_000 });
  assert.equal(last().trouble, undefined);
  watch.done();
});

test('a session that starts over leaves nothing of the old one’s questions behind', () => {
  const { watch, last } = watching();
  watch.step('owner', 'Opening…', 'Opening your device’s local copy…');
  watch.service({ step: 'page', state: 'failed', waitedMs: 36_000, code: 'host_timeout' });
  watch.restarted(Object.assign(new Error('x'), { code: 'host_timeout' }));
  assert.match(last().trouble!, /did not answer/u);
  // The new one had its answers at once: no word of it comes
  watch.step('access:waits', 'Waiting for access…', 'One of your devices lets this browser in.', { waits: true });
  assert.equal(last().trouble, undefined);
  watch.done();
});
