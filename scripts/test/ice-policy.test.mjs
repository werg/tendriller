// The page's one ICE policy (`session/ice-policy.mjs`): the host's `peers/ice` answer, cached
// until its credentials lapse, shared by every dial; a failed fetch gives no TURN and says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIcePolicy, parseIceAnswer, ICE_REFRESH_MARGIN_MS, ICE_RETRY_MS } from '../../session/ice-policy.mjs';
import { logPeerExtensions } from '../../session/log-peers.mjs';
import { fake } from './helpers/fake.mjs';

const STUN = { urls: 'stun:stun.cloudflare.com:3478' };
const turn = n => ({ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: `u${n}`, credential: `c${n}` });

function clock(start = 1_000_000) {
  let at = start;
  return { now: () => at, advance: ms => { at += ms; } };
}

test('one answer serves every dial until shortly before its TURN credentials lapse, then it is fetched again', async () => {
  const time = clock();
  let calls = 0;
  const policy = createIcePolicy({ now: time.now, fetchIce: async () => {
    calls++;
    return { iceServers: [STUN, turn(calls)], turnEnabled: true, sfuAvailable: true, expiresAtMs: time.now() + 3_600_000 };
  } });
  const [a, b] = await Promise.all([policy.ice(), policy.ice()]);
  assert.equal(calls, 1, 'concurrent dials share one fetch');
  assert.deepEqual(a, { iceServers: [STUN, turn(1)] });
  assert.equal(a, b);
  assert.deepEqual(policy.status(), { turn: true, sfuAvailable: true, expiresAtMs: 1_000_000 + 3_600_000, mediaQuota: null, error: null });

  time.advance(3_600_000 - ICE_REFRESH_MARGIN_MS - 1);
  await policy.ice();
  assert.equal(calls, 1, 'still fresh just before the refresh margin');
  time.advance(2);
  assert.deepEqual(await policy.ice(), { iceServers: [STUN, turn(2)] }, 'renewed credentials inside the margin');
  assert.equal(calls, 2);
});

test('a failed fetch gives dials no TURN, keeps the last STUN servers, says why and asks again after the retry delay', async () => {
  const time = clock();
  let fail = false, calls = 0;
  const changes = [];
  const policy = createIcePolicy({ now: time.now, fetchIce: async () => {
    calls++;
    if (fail) throw Object.assign(Error('the host answered 503'), { status: 503 });
    return { iceServers: [STUN, turn(calls)], turnEnabled: true, expiresAtMs: time.now() + 3_600_000 };
  } });
  policy.onChange(status => changes.push(status));

  // Before any answer: no ICE servers at all (host candidates only), and a reason in words
  fail = true;
  assert.deepEqual(await policy.ice(), { iceServers: [] });
  let status = policy.status();
  assert.equal(status.turn, false);
  assert.equal(status.error.code, 'ICE_POLICY_UNAVAILABLE');
  assert.equal(status.error.cause, '503');
  assert.match(status.error.message, /ICE policy is unavailable \(the host answered 503\): direct links use host and STUN candidates without TURN/);
  // Within the retry delay, dials do not ask the host again
  await policy.ice();
  assert.equal(calls, 1);
  time.advance(ICE_RETRY_MS);
  fail = false;
  assert.deepEqual(await policy.ice(), { iceServers: [STUN, turn(2)] });
  assert.equal(policy.status().error, null);
  assert.equal(policy.status().turn, true);

  // An answer lapses while the host is down: TURN credentials are dropped, its STUN server kept
  time.advance(3_600_000);
  fail = true;
  assert.deepEqual(await policy.ice(), { iceServers: [STUN] });
  status = policy.status();
  assert.equal(status.turn, false);
  assert.equal(status.error.code, 'ICE_POLICY_UNAVAILABLE');
  assert.deepEqual(changes.map(change => change.error?.code ?? null), ['ICE_POLICY_UNAVAILABLE', null, 'ICE_POLICY_UNAVAILABLE']);
});

test('an answer is checked field by field: only STUN and TURN servers, and a bounded list', () => {
  assert.throws(() => parseIceAnswer(null), { code: 'ICE_POLICY_INVALID' });
  assert.throws(() => parseIceAnswer({ iceServers: 'stun:x' }), { code: 'ICE_POLICY_INVALID' });
  assert.throws(() => parseIceAnswer({ iceServers: [{ urls: 'https://evil.test' }] }), { code: 'ICE_POLICY_INVALID' });
  assert.throws(() => parseIceAnswer({ iceServers: Array.from({ length: 17 }, () => STUN) }), { code: 'ICE_POLICY_INVALID' });
  assert.throws(() => parseIceAnswer({ iceServers: [STUN], turnEnabled: false }), { code: 'ICE_POLICY_INVALID' }, 'an answer must say when it lapses');
  const answer = parseIceAnswer({ iceServers: [{ ...turn(1), extra: 'dropped' }], turnEnabled: true, expiresAtMs: 600_005 });
  assert.deepEqual(answer.configuration, { iceServers: [turn(1)] });
  assert.equal(answer.turn, true);
  assert.equal(answer.sfuAvailable, false);
  assert.equal(answer.expiresAtMs, 600_005);
  // turnEnabled without credentials is not TURN
  assert.equal(parseIceAnswer({ iceServers: [STUN], turnEnabled: true, expiresAtMs: 1 }).turn, false);
});

test('an invalid answer counts as a failed fetch: no TURN and a reason', async () => {
  const policy = createIcePolicy({ fetchIce: async () => ({ iceServers: [{ urls: 'http://not-ice' }] }) });
  assert.deepEqual(await policy.ice(), { iceServers: [] });
  assert.equal(policy.status().error.cause, 'ICE_POLICY_INVALID');
});

test('the page session serves the ICE policy to its tab and pushes each change', async () => {
  let ok = true;
  const policy = createIcePolicy({ fetchIce: async () => { if (!ok) throw Error('offline'); return { iceServers: [STUN], sfuAvailable: true, expiresAtMs: Date.now() + 3_600_000 }; } });
  
  const app = { peers: { connect: async () => ({}) } };
  const extensions = (logPeerExtensions(fake(app), { ice: policy }));
  const pushed = [];
  const stop = extensions.subscribe(notice => pushed.push(notice));
  assert.deepEqual(await extensions.methods['peers.iceConfiguration'](), { iceServers: [STUN] });
  assert.equal(extensions.methods['peers.ice']().sfuAvailable, true);
  assert.deepEqual(pushed.map(n => [n.topic, n.status.sfuAvailable]), [['peers.ice', true]]);
  stop();
  extensions.close();
});

test('a held link lasts until its last hold is released; a failed hold leaves nothing held', async () => {
  const signals = [], sessions = [];
  let refuse = false;
  
  const app = { peers: { connect: async (_peer, /** @type {{ signal?: AbortSignal, session?: string }} */ { signal, session } = {}) => { if (refuse) throw Object.assign(Error('LOG_RTC_NOT_A_MEMBER'), { code: 'LOG_RTC_NOT_A_MEMBER' }); signals.push(signal); sessions.push(session); return {}; } } };
  const extensions = (logPeerExtensions(fake(app), { ice: createIcePolicy({ fetchIce: async () => ({ iceServers: [], expiresAtMs: Date.now() + 3_600_000 }) }) }));
  const peer = 'ab'.repeat(32), session = 'cd'.repeat(16);
  await extensions.methods['peers.connect'](peer, session);
  await extensions.methods['peers.connect'](peer, session);
  assert.equal(signals[0], signals[1], 'one hold signal per peer session');
  assert.deepEqual(sessions, [session, session], 'the mesh is asked for that session of the peer');
  extensions.methods['peers.release'](peer, session);
  assert.equal(signals[0].aborted, false, 'one hold remains');
  extensions.methods['peers.release'](peer, session);
  assert.equal(signals[0].aborted, true, 'the mesh lets the link go');
  refuse = true;
  await assert.rejects(extensions.methods['peers.connect'](peer, session), { code: 'LOG_RTC_NOT_A_MEMBER' });
  await assert.rejects(extensions.methods['peers.connect']('not a key', session), { code: 'LOG_RTC_PEER_INVALID' });
  // A link always names a session: a hold without one is refused before the mesh is asked
  await assert.rejects(extensions.methods['peers.connect'](peer, /** @type {any} any: deliberately no session */ (undefined)), { code: 'LOG_RTC_SESSION_INVALID' });
  assert.equal(sessions.length, 2);
  extensions.close();
});
