import assert from 'node:assert/strict';
import test from 'node:test';
import {
  deriveHomePageSecret,
  deriveKeyringKeys,
  HOME_KEYRING_LABEL,
  keyringMemberRecord,
  keyringScopeOf,
} from '../../session/keyring.mjs';
import {
  attachHomeUnlockResponder,
  buildHomeBounceUrl,
  deriveHomePageSecret as kitDeriveHomePageSecret,
  generateHomeKeyringSeed,
  tryHomeUnlock,
} from '../../docs/tutorial/shared/helpers/home-unlock.mjs';

const LOG_A = 'a'.repeat(64);
const LOG_B = 'b'.repeat(64);

test('deriveHomePageSecret isolates secrets per (origin, logId) and matches between core and kit', async () => {
  const seed = generateHomeKeyringSeed();
  const sA1 = await deriveHomePageSecret(seed, 'https://notes-1a2b.tendriller.site/path', LOG_A);
  const sA1Kit = await kitDeriveHomePageSecret(seed, 'https://notes-1a2b.tendriller.site/', LOG_A);
  const sA2 = await deriveHomePageSecret(seed, 'https://other-9z8y.tendriller.site/', LOG_A);
  const sB1 = await deriveHomePageSecret(seed, 'https://notes-1a2b.tendriller.site/', LOG_B);

  assert.equal(sA1, sA1Kit, 'core and kit derive identical per-page secrets');
  assert.notEqual(sA1, seed, 'child never receives raw Home seed');
  assert.notEqual(sA1, sA2, 'different origin derives unrelated secret');
  assert.notEqual(sA1, sB1, 'different logId derives unrelated secret');

  const keys = await deriveKeyringKeys(Buffer.from(sA1, 'hex'), LOG_A);
  try {
    const member = keyringMemberRecord(keys, 'home');
    assert.equal(member.label, HOME_KEYRING_LABEL);
    assert.equal(keyringScopeOf(member), 'home');
    assert.equal(member.reader, true);
    assert.equal(member.writer, false);
    assert.equal(member.administrator, false);
  } finally {
    keys.wipe();
  }
});

test('window.open + postMessage handoff delivers only the launched page secret and ignores foreign origins', async () => {
  const seed = generateHomeKeyringSeed();
  const homeListeners = new Set();
  const childListeners = new Set();
  const childOrigin = 'https://notes-abcd.tendriller.site';
  const homeOrigin = 'https://home-1234.tendriller.site';

  const childWin = {
    location: { hash: '', pathname: '/', search: '' },
    addEventListener(_t, fn) { childListeners.add(fn); },
    removeEventListener(_t, fn) { childListeners.delete(fn); },
    postMessage(data, targetOrigin) {
      assert.equal(targetOrigin, childOrigin);
      for (const fn of childListeners) fn({ origin: homeOrigin, source: homeWin, data });
    },
  };
  const homeWin = {
    open() { return childWin; },
    addEventListener(_t, fn) { homeListeners.add(fn); },
    removeEventListener(_t, fn) { homeListeners.delete(fn); },
    postMessage(data, targetOrigin) {
      assert.equal(targetOrigin, homeOrigin);
      for (const fn of homeListeners) fn({ origin: childOrigin, source: childWin, data });
    },
  };
  childWin.opener = homeWin;

  const responder = attachHomeUnlockResponder({ getSeed: () => seed, targetWindow: homeWin });
  try {
    // Launch the child page from Home
    responder.openPage(`${childOrigin}/`, { logId: LOG_A });

    // A rogue window from an unlaunched origin gets no response
    let rogueReceived = false;
    const rogueWin = { postMessage() { rogueReceived = true; } };
    for (const fn of homeListeners) {
      await fn({
        origin: 'https://evil.tendriller.site',
        source: rogueWin,
        data: { source: 'tendriller-home-unlock', type: 'request', logId: LOG_A, nonce: '1234567890abcdef' },
      });
    }
    assert.equal(rogueReceived, false);

    // The launched child page receives its exact per-page secret via postMessage
    let receivedSecret = null;
    let receivedScope = null;
    const res = await tryHomeUnlock({
      logId: LOG_A,
      homeOrigin,
      targetWindow: childWin,
      unlock: async (secret, scope) => { receivedSecret = secret; receivedScope = scope; },
    });
    assert.deepEqual(res, { unlocked: true, via: 'opener' });
    assert.equal(receivedScope, 'home');
    assert.equal(receivedSecret, await deriveHomePageSecret(seed, childOrigin, LOG_A));
  } finally {
    responder.close();
  }
});

test('top-level #fragment bounce unlocks allowlisted pages without touching any server and strips fragment', async () => {
  const seed = generateHomeKeyringSeed();
  const childOrigin = 'https://hub-5678.tendriller.site';
  const homeUrl = 'https://home-1234.tendriller.site/';
  const storage = new Map();
  let replacedUrl = null;
  const childWin = {
    location: { hash: '', pathname: '/', search: '' },
    sessionStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: k => storage.delete(k),
    },
    history: { replaceState: (_s, _t, url) => { replacedUrl = url; } },
  };

  const bounceUrl = buildHomeBounceUrl({ homeUrl, logId: LOG_A, returnUrl: `${childOrigin}/`, targetWindow: childWin });
  assert.ok(bounceUrl.startsWith(`${homeUrl}#home-admit=`), 'request travels strictly in URL fragment');

  const responder = attachHomeUnlockResponder({
    getSeed: () => seed,
    isAllowedOrigin: origin => origin === childOrigin,
  });
  const handled = await responder.handleBounceHash(new URL(bounceUrl).hash);
  assert.equal(handled.handled, true);
  assert.ok(handled.redirectUrl?.startsWith(`${childOrigin}/#home-unlock=`), 'reply travels strictly in URL fragment');

  // Unlisted origin is denied cleanly
  const denied = await attachHomeUnlockResponder({ getSeed: () => seed, isAllowedOrigin: () => false })
    .handleBounceHash(new URL(bounceUrl).hash);
  assert.equal(denied.reason, 'origin_denied');
  assert.equal(denied.redirectUrl, undefined);

  // Child page consumes fragment, verifies nonce, calls unlock, and strips history hash
  childWin.location.hash = new URL(handled.redirectUrl).hash;
  let unlockedSecret = null;
  const result = await tryHomeUnlock({
    logId: LOG_A,
    targetWindow: childWin,
    unlock: async secret => { unlockedSecret = secret; },
  });
  assert.deepEqual(result, { unlocked: true, via: 'fragment' });
  assert.equal(unlockedSecret, await deriveHomePageSecret(seed, childOrigin, LOG_A));
  assert.equal(replacedUrl, '/', 'fragment stripped immediately from browser history');
});
