import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HOME_SIGNIN_PROTOCOL,
  HOME_SIGNIN_SOURCE,
  answerHomeSignIn,
  homeSignInRequest,
  requestHomeSignIn,
} from '../session/home-signin.ts';

interface FakeMessageEvent {
  source: FakeWindow;
  origin: string;
  data: unknown;
}

type FakeMessageListener = (event: FakeMessageEvent) => void;

interface FakeWindow {
  closed?: boolean;
  location: { origin: string; href: string; hash?: string };
  opener?: FakeWindow | null;
  addEventListener: (type: string, fn: FakeMessageListener) => void;
  removeEventListener: (type: string, fn: FakeMessageListener) => void;
  postMessage: (data: unknown, targetOrigin: string) => void;
  open?: (url: string) => FakeWindow;
  close?: () => void;
}

function makeWindowPair(rpOrigin: string, homeOrigin: string): { rpWin: Window; homeWin: Window } {
  const rpListeners = new Set<FakeMessageListener>();
  const homeListeners = new Set<FakeMessageListener>();
  const homeWin: FakeWindow = {
    closed: false,
    location: { origin: homeOrigin, href: `${homeOrigin}/`, hash: '' },
    opener: null,
    addEventListener(type, fn) { if (type === 'message') homeListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') homeListeners.delete(fn); },
    postMessage(data, targetOrigin) {
      if (targetOrigin !== homeOrigin) throw new Error(`wrong targetOrigin ${targetOrigin}`);
      queueMicrotask(() => {
        for (const fn of [...homeListeners]) fn({ source: rpWin, origin: rpOrigin, data });
      });
    },
    close() { homeWin.closed = true; },
  };
  const rpWin: FakeWindow = {
    location: { origin: rpOrigin, href: `${rpOrigin}/` },
    addEventListener(type, fn) { if (type === 'message') rpListeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') rpListeners.delete(fn); },
    open(url) {
      const parsed = new URL(url);
      homeWin.location.href = parsed.href;
      homeWin.location.hash = parsed.hash;
      homeWin.opener = rpWin;
      return homeWin;
    },
    postMessage(data, targetOrigin) {
      if (targetOrigin !== rpOrigin) throw new Error(`wrong targetOrigin ${targetOrigin}`);
      queueMicrotask(() => {
        for (const fn of [...rpListeners]) fn({ source: homeWin, origin: homeOrigin, data });
      });
    },
  };
  return {
    rpWin: rpWin as unknown as Window,
    homeWin: homeWin as unknown as Window,
  };
}

test('Sign in with Home popup handshake exchanges ZK pseudonym assertion cleanly', async () => {
  const rpOrigin = 'https://trips.example';
  const homeOrigin = 'https://home.tendriller.dev';
  const { rpWin, homeWin } = makeWindowPair(rpOrigin, homeOrigin);

  const challenge = {
    protocol: HOME_SIGNIN_PROTOCOL,
    place: 'space:11111111-1111-4111-8111-111111111111',
    audience: 'current_member',
    nonce: 'deadbeef'.repeat(6),
    allowNamed: true,
    allowZkPseudonym: true,
  };

  const states: string[] = [];
  const req = requestHomeSignIn(rpWin, {
    homeUrl: homeOrigin,
    challenge,
    preferredFacetKind: 'zk_pseudonym',
    displayLabel: 'Oak Neighbor',
    onState: s => states.push(s),
  });

  const parsed = homeSignInRequest(homeWin.location.hash, homeWin.opener);
  assert.ok(parsed);
  assert.equal(parsed.origin, rpOrigin);
  assert.equal(parsed.place, challenge.place);

  const expectedAssertion = {
    kind: 'zk_pseudonym',
    protocol: HOME_SIGNIN_PROTOCOL,
    challengeNonce: challenge.nonce,
    displayLabel: 'Oak Neighbor',
    credential: { markHex: 'aa'.repeat(32), pseudonymUuid: '22222222-2222-8222-8222-222222222222' },
    signatureHex: 'bb'.repeat(32),
  };

  const homeDone = answerHomeSignIn(homeWin, parsed, async ({ challenge: received, preferredFacetKind, displayLabel }) => {
    assert.equal(received.nonce, challenge.nonce);
    assert.equal(preferredFacetKind, 'zk_pseudonym');
    assert.equal(displayLabel, 'Oak Neighbor');
    return expectedAssertion;
  });

  const [assertion, done] = await Promise.all([req.ready, homeDone]);
  assert.deepEqual(assertion, expectedAssertion);
  assert.deepEqual(done, { done: true });
  assert.deepEqual(states, ['opening', 'waiting-approval', 'ready']);
});

test('Sign in with Home rejects mismatched challenge nonce and insecure origins', async () => {
  const { rpWin, homeWin } = makeWindowPair('https://app.example', 'https://home.tendriller.dev');
  assert.throws(
    () => requestHomeSignIn(rpWin, { homeUrl: 'http://evil.example', challenge: { protocol: HOME_SIGNIN_PROTOCOL, nonce: 'abc' } }),
    /https:\/\//,
  );

  const challenge = { protocol: HOME_SIGNIN_PROTOCOL, place: 'space:abc', nonce: '11'.repeat(24) };
  const req = requestHomeSignIn(rpWin, { homeUrl: 'https://home.tendriller.dev', challenge });
  const parsed = homeSignInRequest(homeWin.location.hash, homeWin.opener);
  assert.ok(parsed);

  const homeDone = answerHomeSignIn(homeWin, parsed, async () => ({
    kind: 'zk_pseudonym',
    protocol: HOME_SIGNIN_PROTOCOL,
    challengeNonce: '22'.repeat(24), // wrong nonce!
  }));

  await assert.rejects(req.ready, (err: { code?: string }) => err?.code === 'HOME_ASSERTION_MISMATCH');
  await assert.rejects(homeDone, (err: { code?: string }) => err?.code === 'HOME_REJECTED');
  assert.equal(HOME_SIGNIN_SOURCE, 'tendriller-home-signin');
});
