// The page's one ICE policy (`session/ice-policy.ts`): the host's `peers/ice` answer, cached
// until its credentials lapse, shared by every dial; a failed fetch gives no TURN and says why.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIcePolicy, ICE_REFRESH_MARGIN_MS, ICE_RETRY_MS, type IcePolicyStatus } from '../../session/ice-policy.ts';
import { logPeerExtensions } from '../../session/log-peers.ts';
import { fake } from './helpers/fake.ts';

interface TurnServer {
  urls: string[];
  username: string;
  credential: string;
}

interface TestClock {
  now: () => number;
  advance: (ms: number) => void;
}

const STUN = { urls: 'stun:stun.cloudflare.com:3478' };
const turn = (n: number): TurnServer => ({ urls: ['turn:turn.cloudflare.com:3478?transport=udp'], username: `u${n}`, credential: `c${n}` });

function clock(start = 1_000_000): TestClock {
  let at = start;
  return { now: () => at, advance: (ms: number) => { at += ms; } };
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
  let fail = false;
  let calls = 0;
  const changes: Readonly<IcePolicyStatus>[] = [];
  const policy = createIcePolicy({ now: time.now, fetchIce: async () => {
    calls++;
    if (fail) throw Object.assign(Error('the host answered 503'), { status: 503 });
    return { iceServers: [STUN, turn(calls)], turnEnabled: true, sfuAvailable: true, expiresAtMs: time.now() + 3_600_000 };
  } });
  policy.onChange(status => changes.push(status));

  // Before any answer: no ICE servers at all (host candidates only), and a reason in words
  fail = true;
  assert.deepEqual(await policy.ice(), { iceServers: [] });
  let status = policy.status();
  assert.equal(status.turn, false);
  assert.ok(status.error);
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
  assert.ok(status.error);
  assert.equal(status.error.code, 'ICE_POLICY_UNAVAILABLE');
  assert.deepEqual(changes.map(change => change.error?.code ?? null), ['ICE_POLICY_UNAVAILABLE', null, 'ICE_POLICY_UNAVAILABLE']);
});

test('a held link lasts until its last hold is released; a failed hold leaves nothing held', async () => {
  const signals: Array<AbortSignal | undefined> = [];
  const sessions: Array<string | undefined> = [];
  let refuse = false;

  const app = {
    peers: {
      connect: async (_peer: string, { signal, session }: { signal?: AbortSignal; session?: string } = {}) => {
        if (refuse) throw Object.assign(Error('LOG_RTC_NOT_A_MEMBER'), { code: 'LOG_RTC_NOT_A_MEMBER' });
        signals.push(signal);
        sessions.push(session);
        return {};
      },
    },
  };
  const extensions = logPeerExtensions(fake(app), { ice: createIcePolicy({ fetchIce: async () => ({ iceServers: [], expiresAtMs: Date.now() + 3_600_000 }) }) });
  const peer = 'ab'.repeat(32);
  const session = 'cd'.repeat(16);
  await extensions.methods['peers.connect'](peer, session);
  await extensions.methods['peers.connect'](peer, session);
  assert.equal(signals[0], signals[1], 'one hold signal per peer session');
  assert.deepEqual(sessions, [session, session], 'the mesh is asked for that session of the peer');
  assert.ok(signals[0]);
  extensions.methods['peers.release'](peer, session);
  assert.equal(signals[0].aborted, false, 'one hold remains');
  extensions.methods['peers.release'](peer, session);
  assert.equal(signals[0].aborted, true, 'the mesh lets the link go');
  refuse = true;
  await assert.rejects(extensions.methods['peers.connect'](peer, session), { code: 'LOG_RTC_NOT_A_MEMBER' });
  await assert.rejects(extensions.methods['peers.connect']('not a key', session), { code: 'LOG_RTC_PEER_INVALID' });
  // A link always names a session: a hold without one is refused before the mesh is asked
  await assert.rejects(extensions.methods['peers.connect'](peer, undefined as unknown as string), { code: 'LOG_RTC_SESSION_INVALID' });
  assert.equal(sessions.length, 2);
  extensions.close();
});
